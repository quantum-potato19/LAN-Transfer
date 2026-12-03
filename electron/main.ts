process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16'
import { app, BrowserWindow, ipcMain, dialog, powerSaveBlocker } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import Bonjour from 'bonjour-service'
import * as crypto from 'crypto'
import { webServer, AdaptiveWriteSmoother } from './webServer'
import { hotspotManager } from './hotspotManager'

// Interface definitions
interface Peer {
  id: string
  name: string
  ip: string
  port: number
  lastSeen: number
  avatarIndex: number
}

interface TransferFile {
  path: string
  name: string
  size: number
}

let mainWindow: BrowserWindow | null = null
let bonjour: Bonjour | null = null
let mdnsBrowser: any = null
let staleSweepInterval: NodeJS.Timeout | null = null
let isHostHotspotActive = false
let myNickname = ''
let myAvatarIndex = 0
let saveDir = path.join(os.homedir(), 'Downloads')
const activePeers = new Map<string, Peer>()
let tcpServer: net.Server | null = null
const activeIncomingTransfers = new Map<string, {
  socket: net.Socket
  files: any[]
  senderName: string
  senderIp: string
  isPaused: boolean
  totalBytesReceived: number
  totalSize: number
  protocolVersion?: number
}>()
const activeOutgoings = new Map<string, {
  socket: net.Socket
  readStream?: fs.ReadStream
  workerSockets?: Set<net.Socket>
  workerStreams?: Set<fs.ReadStream>
  isPaused: boolean
  targetIp: string
}>()

interface ParallelReceiveSession {
  transferId: string
  fileIndex: number
  partPath: string
  destPath: string
  expectedSize: number
  receivedBytes: number
  activeWorkers: number
  completedWorkers: number
  totalWorkers: number
  controlSocket: net.Socket
  workerSockets: Set<net.Socket>
  writeStreams: Set<fs.WriteStream>
  finalized: boolean
  cancelled: boolean
  onFileComplete: () => void
  onChunkProgress: (bytesDelta: number) => void
}

const parallelReceiveSessions = new Map<string, ParallelReceiveSession>()

const PORT = 12138 // Default TCP Transfer Port
const MDNS_TYPE = 'trans-service'
const PARALLEL_THRESHOLD = 16 * 1024 * 1024 // 16MB
const PARALLEL_STREAMS = 4

let powerSaveBlockerId: number | null = null

function hasActiveTransfers(): boolean {
  return (
    activeIncomingTransfers.size > 0 ||
    activeOutgoings.size > 0 ||
    parallelReceiveSessions.size > 0 ||
    (webServer && webServer.hasActiveTransfers())
  )
}

function updatePowerSaveBlocker() {
  const hasActive = hasActiveTransfers()
  if (hasActive && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
  } else if (!hasActive && powerSaveBlockerId !== null) {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId)
    }
    powerSaveBlockerId = null
  }
}

// Helper to get local IP (with 192.168.137.x hotspot prioritization)
function getLocalIp(): string {
  const interfaces = os.networkInterfaces()
  const candidateIps: string[] = []

  for (const name of Object.keys(interfaces)) {
    const lowerName = name.toLowerCase()
    // Exclude common virtual network interfaces (do NOT exclude Local Area Connection* used by Windows Mobile Hotspot)
    if (
      lowerName.includes('virtual') ||
      lowerName.includes('wsl') ||
      lowerName.includes('vbox') ||
      lowerName.includes('vmware') ||
      lowerName.includes('loopback') ||
      (lowerName.includes('ethernet adapter') && lowerName.includes('vethernet')) ||
      lowerName.includes('vethernet') ||
      lowerName.includes('host-only') ||
      lowerName.includes('pseudo')
    ) {
      continue
    }

    for (const netInterface of interfaces[name] || []) {
      if (netInterface.family === 'IPv4' && !netInterface.internal) {
        const ip = netInterface.address
        // Skip link-local addresses (APIPA)
        if (ip.startsWith('169.254.')) {
          continue
        }
        candidateIps.push(ip)
      }
    }
  }

  if (candidateIps.length === 0) {
    return '127.0.0.1'
  }

  // 1. Client connected to Windows Mobile Hotspot (192.168.137.x, x != 1)
  const hotspotClientIp = candidateIps.find(ip => ip.startsWith('192.168.137.') && ip !== '192.168.137.1')
  if (hotspotClientIp) return hotspotClientIp

  // 2. Host running Windows Mobile Hotspot (192.168.137.1)
  if (isHostHotspotActive && candidateIps.includes('192.168.137.1')) {
    return '192.168.137.1'
  }

  // 3. Prioritize standard 192.168.*.* LAN (excluding stale 192.168.137.1 when hotspot inactive)
  const prioritized = candidateIps.find(ip => ip.startsWith('192.168.') && ip !== '192.168.137.1')
  if (prioritized) return prioritized

  // 4. Next prioritize 10.*.*.* or 172.16-31.*.* ranges
  const classAOrB = candidateIps.find(ip => {
    if (ip.startsWith('10.')) return true
    if (ip.startsWith('172.')) {
      const parts = ip.split('.')
      const secondOctet = parseInt(parts[1], 10)
      return secondOctet >= 16 && secondOctet <= 31
    }
    return false
  })
  if (classAOrB) return classAOrB

  if (candidateIps.includes('192.168.137.1')) {
    return '192.168.137.1'
  }

  return candidateIps[0]
}

let myIp = getLocalIp()

export function getAvailableFilePath(baseDir: string, relativePath: string): string {
  const cleanPath = relativePath.replace(/\\/g, '/').replace(/^(\/|[a-zA-Z]:\/)+/, '')
  const parts = cleanPath.split('/').filter(p => p && p !== '.' && p !== '..')
  const fileName = parts.pop() || `file_${Date.now()}`
  const subDirs = parts.join(path.sep)
  const targetDir = subDirs ? path.join(baseDir, subDirs) : baseDir

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true })
  }

  const ext = path.extname(fileName)
  const base = ext ? fileName.slice(0, -ext.length) : fileName
  let candidate = path.join(targetDir, fileName)
  let counter = 1

  while (fs.existsSync(candidate)) {
    candidate = path.join(targetDir, `${base} (${counter})${ext}`)
    counter++
  }
  return candidate
}

function updateLocalIp(): boolean {
  const latestIp = getLocalIp()
  if (latestIp !== myIp) {
    myIp = latestIp
    restartMdns()
    if (mainWindow) {
      mainWindow.webContents.send('local-ip-changed', myIp)
    }
    discoverHotspotPeersFast()
    return true
  }
  return false
}

function getAllFilesRecursive(dirPath: string, rootDir: string): TransferFile[] {
  const result: TransferFile[] = []
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name)
      if (entry.isDirectory()) {
        result.push(...getAllFilesRecursive(fullPath, rootDir))
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(fullPath)
          const relPath = path.relative(path.dirname(rootDir), fullPath)
          result.push({
            path: fullPath,
            name: relPath.replace(/\\/g, '/'),
            size: stat.size
          })
        } catch (e) {}
      }
    }
  } catch (e) {}
  return result
}

// Get configurations
const configPath = path.join(app.getPath('userData'), 'config.json')

function loadConfig() {
  try {
    if (fs.existsSync(configPath)) {
      const data = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
      myNickname = data.nickname || `${os.userInfo().username || 'WinUser'}_${Math.floor(100 + Math.random() * 900)}`
      myAvatarIndex = typeof data.avatarIndex === 'number' ? data.avatarIndex : Math.floor(Math.random() * 6)
      saveDir = data.saveDir || path.join(os.homedir(), 'Downloads')
    } else {
      myNickname = `${os.userInfo().username || 'WinUser'}_${Math.floor(100 + Math.random() * 900)}`
      myAvatarIndex = Math.floor(Math.random() * 6)
      saveDir = path.join(os.homedir(), 'Downloads')
      saveConfig()
    }
  } catch (e) {
    myNickname = `User_${Math.floor(1000 + Math.random() * 9000)}`
    myAvatarIndex = 0
    saveDir = path.join(os.homedir(), 'Downloads')
  }
}

function saveConfig() {
  try {
    fs.writeFileSync(configPath, JSON.stringify({ nickname: myNickname, avatarIndex: myAvatarIndex, saveDir }), 'utf-8')
  } catch (e) {
    console.error('Failed to save config:', e)
  }
}

// Window creation
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 680,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    transparent: true,
    hasShadow: false,
    icon: path.join(__dirname, '../logo.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: true,
      contextIsolation: true
    }
  })

  // Load standard Dev Server or production index.html
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

function startMdnsInstance() {
  try {
    if (mdnsBrowser) {
      try { mdnsBrowser.stop() } catch {}
      mdnsBrowser = null
    }
    if (bonjour) {
      try {
        bonjour.unpublishAll(() => {
          try { bonjour?.destroy() } catch {}
        })
      } catch {}
      bonjour = null
    }

    bonjour = new Bonjour()

    // 1. Publish own service
    bonjour.publish({
      name: `${myNickname}-${myIp.replace(/\./g, '-')}`,
      type: MDNS_TYPE,
      port: PORT,
      txt: {
        nickname: myNickname,
        avatarIndex: String(myAvatarIndex),
        ip: myIp
      }
    })

    // 2. Discover others
    mdnsBrowser = bonjour.find({ type: MDNS_TYPE })

    mdnsBrowser.on('up', (service: any) => {
      const peerIp = service.txt?.ip || service.referer?.address || '127.0.0.1'
      if (peerIp === myIp) return // Skip self

      const peerNickname = service.txt?.nickname || service.name
      const peerAvatar = parseInt(service.txt?.avatarIndex || '0', 10)
      const peerId = `${peerNickname}-${peerIp}`

      activePeers.set(peerId, {
        id: peerId,
        name: peerNickname,
        ip: peerIp,
        port: service.port,
        lastSeen: Date.now(),
        avatarIndex: peerAvatar
      })

      sendPeerList()
    })

    mdnsBrowser.on('down', (service: any) => {
      const peerIp = service.txt?.ip || service.referer?.address || '127.0.0.1'
      const peerNickname = service.txt?.nickname || service.name
      const peerId = `${peerNickname}-${peerIp}`

      activePeers.delete(peerId)
      sendPeerList()
    })
  } catch (e) {
    console.error('mDNS error:', e)
  }
}

function restartMdns() {
  startMdnsInstance()
}

async function discoverHotspotPeersFast() {
  if (!myIp.startsWith('192.168.137.')) return
  if (myIp !== '192.168.137.1') {
    for (let attempt = 0; attempt < 3; attempt++) {
      const ok = await probeTargetIp('192.168.137.1')
      if (ok) break
      await new Promise((r) => setTimeout(r, 600))
    }
  } else {
    const arpIps = await hotspotManager.getHotspotArpPeers()
    if (arpIps.length > 0) {
      await Promise.all(arpIps.map((ip) => probeTargetIp(ip)))
    }
  }
}

// Register and Broadcast via mDNS
function startDiscovery() {
  startMdnsInstance()

  // Periodically sweep stale peers (older than 15s, excluding mobile web peers handled by SSE events)
  if (staleSweepInterval) clearInterval(staleSweepInterval)
  staleSweepInterval = setInterval(() => {
    let changed = false
    const now = Date.now()
    for (const [id, peer] of activePeers.entries()) {
      if (!(peer as any).isMobile && now - peer.lastSeen > 15000) {
        activePeers.delete(id)
        changed = true
      }
    }
    if (changed) sendPeerList()
  }, 5000)

  // Trigger active TCP Subnet Scanning!
  startSubnetScan()
}

let scanInterval: NodeJS.Timeout | null = null
let isSubnetScanning = false

function startSubnetScan() {
  if (scanInterval) clearInterval(scanInterval)
  scanLocalNetwork()
  scanInterval = setInterval(scanLocalNetwork, 20000)
}

async function scanLocalNetwork() {
  if (isSubnetScanning || hasActiveTransfers()) return
  updateLocalIp()
  if (!myIp || myIp === '127.0.0.1') return
  isSubnetScanning = true

  try {
    if (myIp.startsWith('192.168.137.')) {
      await discoverHotspotPeersFast()
    }
    if (hasActiveTransfers()) return

    const subnet = myIp.substring(0, myIp.lastIndexOf('.'))
    const targets: string[] = []
    for (let i = 1; i <= 254; i++) {
      const ip = `${subnet}.${i}`
      if (ip !== myIp) targets.push(ip)
    }

    const CONCURRENCY = 8
    let index = 0

    const probeWorker = async () => {
      while (index < targets.length) {
        if (hasActiveTransfers()) break
        const ip = targets[index++]
        await probeTargetIp(ip)
      }
    }

    const workers = Array.from({ length: CONCURRENCY }, () => probeWorker())
    await Promise.all(workers)
  } finally {
    isSubnetScanning = false
  }
}

function probeTargetIp(ip: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    socket.setTimeout(800)
    let finished = false
    let found = false

    const cleanup = () => {
      if (finished) return
      finished = true
      socket.destroy()
      resolve(found)
    }

    socket.connect(PORT, ip, () => {
      const pingPayload = JSON.stringify({
        type: 'ping',
        senderName: myNickname,
        avatarIndex: myAvatarIndex,
        ip: myIp
      })
      const sizeBuf = Buffer.alloc(4)
      sizeBuf.writeInt32BE(Buffer.byteLength(pingPayload))
      socket.write(Buffer.concat([sizeBuf, Buffer.from(pingPayload, 'utf-8')]))
    })

    socket.on('data', (data) => {
      try {
        const info = JSON.parse(data.toString('utf-8'))
        if (info.status === 'pong') {
          found = true
          const peerId = `${info.nickname}-${ip}`
          activePeers.set(peerId, {
            id: peerId,
            name: info.nickname,
            ip: ip,
            port: PORT,
            lastSeen: Date.now(),
            avatarIndex: info.avatarIndex
          })
          sendPeerList()
        }
      } catch (e) {
        // ignore
      }
      cleanup()
    })

    socket.on('error', cleanup)
    socket.on('timeout', cleanup)
  })
}

function sendPeerList() {
  const peerList = Array.from(activePeers.values())
  if (mainWindow) {
    mainWindow.webContents.send('device-list-update', peerList)
  }
  webServer.broadcastPeers(peerList)
}

// Start TCP Server for File Reception
function startTcpServer() {
  tcpServer = net.createServer({ highWaterMark: 2 * 1024 * 1024 }, (socket) => {
    socket.setNoDelay(true)
    let transferId = ''
    let isAccepted = false
    let fileStream: fs.WriteStream | null = null
    let bytesReceivedForCurrentFile = 0
    let currentFileIndex = 0
    let filesMetadata: any[] = []
    let totalBytesReceived = 0
    let totalSize = 0
    let isSpeedTest = false
    let isParallelWorker = false
    let isWaitingParallelFile = false
    let workerSession: ParallelReceiveSession | null = null
    let workerWriteStream: fs.WriteStream | null = null
    let workerBytesNeeded = 0
    let workerBytesReceived = 0
    const workerSmoother = new AdaptiveWriteSmoother()
    let currentFileExpectedSize = 0
    let lastIpcTime = 0
    let controlBuffer = Buffer.alloc(0)
    let isSocketEnded = false
    let currentDestPath = ''
    let currentPartPath = ''
    const smoother = new AdaptiveWriteSmoother()

    function cleanupParallelSessionsForTransfer(tId: string) {
      if (!tId) return
      for (const [key, sess] of parallelReceiveSessions.entries()) {
        if (sess.transferId === tId) {
          sess.cancelled = true
          parallelReceiveSessions.delete(key)
          for (const ws of sess.writeStreams) {
            try { ws.destroy() } catch {}
          }
          for (const wSock of sess.workerSockets) {
            try { wSock.destroy() } catch {}
          }
          try {
            if (sess.partPath && fs.existsSync(sess.partPath)) {
              fs.unlinkSync(sess.partPath)
            }
          } catch {}
        }
      }
    }

    function cleanupIncompleteFile() {
      if (fileStream) {
        try { fileStream.destroy() } catch (e) {}
        fileStream = null
      }
      if (currentPartPath && fs.existsSync(currentPartPath)) {
        try { fs.unlinkSync(currentPartPath) } catch (e) {}
        currentPartPath = ''
        currentDestPath = ''
      }
      if (!isParallelWorker && transferId) {
        cleanupParallelSessionsForTransfer(transferId)
      }
    }

    function handleWorkerData(chunk: Buffer) {
      if (isSocketEnded || !workerSession || !workerWriteStream || workerSession.cancelled) return
      const remainingNeeded = workerBytesNeeded - workerBytesReceived
      const bytesToWrite = Math.min(chunk.length, remainingNeeded)

      if (bytesToWrite > 0) {
        const canWrite = workerWriteStream.write(chunk.subarray(0, bytesToWrite))
        workerBytesReceived += bytesToWrite
        workerSession.onChunkProgress(bytesToWrite)

        const isBacklogged = workerSmoother.shouldThrottle(workerWriteStream, canWrite)
        if (isBacklogged && !workerSmoother.getIsThrottling()) {
          workerSmoother.setIsThrottling(true)
          socket.pause()
          const pauseStart = Date.now()
          const pendingBytes = workerWriteStream.writableLength
          const resumeIfAllowed = () => {
            workerSmoother.setIsThrottling(false)
            const incomingEntry = activeIncomingTransfers.get(workerSession!.transferId)
            if (!isSocketEnded && !(incomingEntry && incomingEntry.isPaused)) socket.resume()
          }
          workerWriteStream.once('drain', () => {
            const drainDuration = Date.now() - pauseStart
            const smoothDelay = workerSmoother.recordDrain(drainDuration, pendingBytes)
            if (smoothDelay > 0) {
              setTimeout(resumeIfAllowed, smoothDelay)
            } else {
              resumeIfAllowed()
            }
          })
        }
      }

      if (workerBytesReceived >= workerBytesNeeded) {
        const wsToClose = workerWriteStream
        const sess = workerSession
        workerWriteStream = null
        workerSmoother.reset()
        socket.pause()
        wsToClose.end(async () => {
          sess.writeStreams.delete(wsToClose)
          sess.activeWorkers = Math.max(0, sess.activeWorkers - 1)
          sess.completedWorkers++
          sess.workerSockets.delete(socket)

          if (!isSocketEnded && !sess.cancelled) {
            try {
              socket.write(JSON.stringify({ status: 'chunk-done' }) + '\n')
            } catch {}
          }
          isSocketEnded = true
          socket.destroy()

          if (
            !sess.finalized &&
            !sess.cancelled &&
            sess.receivedBytes >= sess.expectedSize &&
            sess.completedWorkers >= sess.totalWorkers &&
            sess.activeWorkers === 0
          ) {
            sess.finalized = true
            parallelReceiveSessions.delete(`${sess.transferId}:${sess.fileIndex}`)
            try {
              if (sess.partPath && fs.existsSync(sess.partPath)) {
                await fs.promises.rename(sess.partPath, sess.destPath)
              }
            } catch (err) {
              console.error('Failed to rename parallel .part file:', err)
            }
            sess.onFileComplete()
          }
        })
      }
    }

    function drainControlBuffer() {
      let processed = true
      while (processed && !fileStream && !isWaitingParallelFile && controlBuffer.length >= 4 && !isSocketEnded) {
        processed = false
        const payloadLength = controlBuffer.readInt32BE(0)

        if (payloadLength <= 0 || payloadLength > 1024 * 1024) {
          console.error('Invalid payload length:', payloadLength)
          isSocketEnded = true
          socket.destroy()
          return
        }

        if (controlBuffer.length < 4 + payloadLength) {
          break // Incomplete header, wait for next chunk
        }

        const payloadStr = controlBuffer.subarray(4, 4 + payloadLength).toString('utf-8')
        controlBuffer = controlBuffer.subarray(4 + payloadLength)
        processed = true

        if (!isAccepted) {
          let metadata: any
          try {
            metadata = JSON.parse(payloadStr)
          } catch (e) {
            console.error('Failed to parse metadata handshake:', e)
            socket.write(JSON.stringify({ status: 'error', message: 'Invalid handshake' }) + '\n')
            isSocketEnded = true
            socket.destroy()
            return
          }

          if (metadata.type === 'ping') {
            const pongPayload = JSON.stringify({
              status: 'pong',
              nickname: myNickname,
              avatarIndex: myAvatarIndex
            }) + '\n'
            socket.write(pongPayload)
            isSocketEnded = true
            socket.destroy()

            const peerIp = metadata.ip
            if (peerIp && peerIp !== myIp) {
              const peerId = `${metadata.senderName}-${peerIp}`
              activePeers.set(peerId, {
                id: peerId,
                name: metadata.senderName,
                ip: peerIp,
                port: PORT,
                lastSeen: Date.now(),
                avatarIndex: metadata.avatarIndex
              })
              sendPeerList()
            }
            return
          }

          if (metadata.type === 'hotspot-invite') {
            const senderIp = socket.remoteAddress?.replace('::ffff:', '') || metadata.hostIp || ''
            if (hasActiveTransfers()) {
              socket.write(JSON.stringify({ status: 'busy' }) + '\n')
              isSocketEnded = true
              socket.destroy()
              return
            }
            socket.write(JSON.stringify({ status: 'invite-received' }) + '\n')
            isSocketEnded = true
            socket.destroy()
            if (mainWindow) {
              mainWindow.webContents.send('hotspot-invite-received', {
                inviteId: metadata.inviteId || `invite-${Date.now()}`,
                senderName: metadata.senderName || '对端设备',
                senderIp,
                ssid: metadata.ssid || '',
                password: metadata.password || '',
                hostIp: metadata.hostIp || '192.168.137.1',
                band: metadata.band || 'FiveGigahertz',
                token: metadata.token || ''
              })
            }
            return
          }

          if (metadata.type === 'parallel-chunk') {
            const sessionKey = `${metadata.transferId}:${metadata.fileIndex}`
            const sess = parallelReceiveSessions.get(sessionKey)
            if (!sess || sess.finalized || sess.cancelled) {
              socket.write(JSON.stringify({ status: 'error', message: 'Parallel session unavailable' }) + '\n')
              isSocketEnded = true
              socket.destroy()
              return
            }
            isParallelWorker = true
            isAccepted = true
            workerSession = sess
            workerBytesNeeded = Number(metadata.length) || 0
            workerBytesReceived = 0
            sess.activeWorkers++
            sess.workerSockets.add(socket)
            workerWriteStream = fs.createWriteStream(sess.partPath, {
              flags: 'r+',
              start: Number(metadata.offset) || 0,
              highWaterMark: 2 * 1024 * 1024,
              autoClose: true
            })
            sess.writeStreams.add(workerWriteStream)
            workerWriteStream.on('error', (err) => {
              console.error('Parallel worker write error:', err)
              sess.cancelled = true
              isSocketEnded = true
              socket.destroy()
              try { sess.controlSocket.destroy() } catch {}
            })

            socket.write(JSON.stringify({ status: 'ready' }) + '\n')
            if (controlBuffer.length > 0) {
              const remaining = controlBuffer
              controlBuffer = Buffer.alloc(0)
              handleWorkerData(remaining)
            }
            return
          }

          if (metadata.type === 'control') {
            const ctrlId = metadata.id
            const action = metadata.action
            const incoming = activeIncomingTransfers.get(ctrlId)
            if (incoming) {
              if (action === 'pause') {
                incoming.isPaused = true
                incoming.socket.pause()
                for (const sess of parallelReceiveSessions.values()) {
                  if (sess.transferId === ctrlId) {
                    for (const ws of sess.workerSockets) ws.pause()
                  }
                }
                if (mainWindow) {
                  mainWindow.webContents.send('transfer-progress', {
                    id: ctrlId,
                    direction: 'incoming',
                    isPaused: true,
                    progress: incoming.totalSize > 0 ? incoming.totalBytesReceived / incoming.totalSize : 0,
                    bytesTransferred: incoming.totalBytesReceived,
                    totalSize: incoming.totalSize
                  })
                }
              } else if (action === 'resume') {
                incoming.isPaused = false
                incoming.socket.resume()
                for (const sess of parallelReceiveSessions.values()) {
                  if (sess.transferId === ctrlId) {
                    for (const ws of sess.workerSockets) ws.resume()
                  }
                }
                if (mainWindow) {
                  mainWindow.webContents.send('transfer-progress', {
                    id: ctrlId,
                    direction: 'incoming',
                    isPaused: false,
                    progress: incoming.totalSize > 0 ? incoming.totalBytesReceived / incoming.totalSize : 0,
                    bytesTransferred: incoming.totalBytesReceived,
                    totalSize: incoming.totalSize
                  })
                }
              } else if (action === 'cancel') {
                if (mainWindow) {
                  mainWindow.webContents.send('transfer-progress', {
                    id: ctrlId,
                    direction: 'incoming',
                    status: 'cancelled',
                    senderName: incoming.senderName,
                    totalSize: incoming.totalSize
                  })
                }
                cleanupParallelSessionsForTransfer(ctrlId)
                incoming.socket.destroy()
                activeIncomingTransfers.delete(ctrlId)
                updatePowerSaveBlocker()
              }
            } else {
              const outgoing = activeOutgoings.get(ctrlId)
              if (outgoing && action === 'cancel') {
                if (mainWindow) {
                  mainWindow.webContents.send('transfer-progress', {
                    id: ctrlId,
                    direction: 'outgoing',
                    status: 'cancelled',
                    totalSize: outgoing.socket.bytesWritten
                  })
                }
                if (outgoing.readStream) outgoing.readStream.destroy()
                if (outgoing.workerStreams) {
                  for (const rs of outgoing.workerStreams) rs.destroy()
                }
                if (outgoing.workerSockets) {
                  for (const ws of outgoing.workerSockets) ws.destroy()
                }
                outgoing.socket.destroy()
                activeOutgoings.delete(ctrlId)
                updatePowerSaveBlocker()
              }
            }
            isSocketEnded = true
            socket.destroy()
            return
          }

          transferId = metadata.id
          totalSize = metadata.totalSize
          const senderName = metadata.senderName
          const senderIp = socket.remoteAddress?.replace('::ffff:', '') || ''

          if (metadata.type === 'speed-test') {
            isSpeedTest = true
            isAccepted = true
            activeIncomingTransfers.set(transferId, {
              socket,
              files: [],
              senderName,
              senderIp,
              isPaused: false,
              totalBytesReceived: 0,
              totalSize
            })
            socket.write(JSON.stringify({ status: 'accepted' }) + '\n')
            return
          }

          filesMetadata = metadata.files || []
          activeIncomingTransfers.set(transferId, {
            socket,
            files: filesMetadata,
            senderName,
            senderIp,
            isPaused: false,
            totalBytesReceived: 0,
            totalSize,
            protocolVersion: metadata.protocolVersion || 1
          })
          updatePowerSaveBlocker()

          if (mainWindow) {
            mainWindow.webContents.send('incoming-transfer', {
              id: transferId,
              senderName,
              files: filesMetadata,
              totalSize
            })
          }
          isAccepted = true
        } else {
          // In accepted state: parsing incoming file header
          let fileHeader: any
          try {
            fileHeader = JSON.parse(payloadStr)
          } catch (e) {
            console.error('Failed to parse file header:', e)
            isSocketEnded = true
            socket.destroy()
            return
          }

          const relativePath = fileHeader.relPath || `file_${currentFileIndex}`
          currentFileExpectedSize = fileHeader.size ?? 0
          bytesReceivedForCurrentFile = 0

          currentDestPath = getAvailableFilePath(saveDir, relativePath)
          currentPartPath = currentDestPath + '.part'

          if (fileHeader.parallel === true && currentFileExpectedSize > 0) {
            isWaitingParallelFile = true
            const ackIndex = currentFileIndex
            const expectedWorkers = Math.max(1, Number(fileHeader.workers) || PARALLEL_STREAMS)
            const partPath = currentPartPath
            const destPath = currentDestPath
            const expectedSize = currentFileExpectedSize

            ;(async () => {
              try {
                const fh = await fs.promises.open(partPath, 'w+')
                try {
                  await fh.truncate(expectedSize)
                } finally {
                  await fh.close()
                }
              } catch (err) {
                console.error('Failed to pre-allocate parallel .part file:', err)
                isSocketEnded = true
                socket.destroy()
                return
              }

              if (isSocketEnded) return

              const sessionKey = `${transferId}:${ackIndex}`
              const session: ParallelReceiveSession = {
                transferId,
                fileIndex: ackIndex,
                partPath,
                destPath,
                expectedSize,
                receivedBytes: 0,
                activeWorkers: 0,
                completedWorkers: 0,
                totalWorkers: expectedWorkers,
                controlSocket: socket,
                workerSockets: new Set(),
                writeStreams: new Set(),
                finalized: false,
                cancelled: false,
                onChunkProgress: (bytesDelta: number) => {
                  session.receivedBytes += bytesDelta
                  totalBytesReceived += bytesDelta
                  const incoming = activeIncomingTransfers.get(transferId)
                  if (incoming) {
                    incoming.totalBytesReceived = totalBytesReceived
                  }
                  const now = Date.now()
                  if (now - lastIpcTime > 150 || totalBytesReceived >= totalSize) {
                    lastIpcTime = now
                    if (mainWindow) {
                      mainWindow.webContents.send('transfer-progress', {
                        id: transferId,
                        direction: 'incoming',
                        progress: totalSize > 0 ? totalBytesReceived / totalSize : 1,
                        speed: 0,
                        bytesTransferred: totalBytesReceived,
                        totalSize
                      })
                    }
                  }
                },
                onFileComplete: () => {
                  if (isSocketEnded) return
                  currentDestPath = ''
                  currentPartPath = ''
                  currentFileIndex++
                  isWaitingParallelFile = false
                  socket.write(JSON.stringify({ type: 'file-ack', fileIndex: ackIndex, success: true }) + '\n')
                  if (currentFileIndex >= filesMetadata.length) {
                    socket.write(JSON.stringify({ status: 'complete' }) + '\n')
                    isSocketEnded = true
                    socket.destroy()
                    activeIncomingTransfers.delete(transferId)
                    updatePowerSaveBlocker()
                  } else if (controlBuffer.length > 0) {
                    drainControlBuffer()
                  }
                }
              }

              parallelReceiveSessions.set(sessionKey, session)
              socket.write(JSON.stringify({ type: 'parallel-file-ready', fileIndex: ackIndex }) + '\n')
            })()
            return
          }

          fileStream = fs.createWriteStream(currentPartPath, { highWaterMark: 8 * 1024 * 1024 })

          if (currentFileExpectedSize === 0) {
            const emptyStream = fileStream
            const emptyDest = currentDestPath
            const emptyPart = currentPartPath
            const ackIdx = currentFileIndex
            fileStream = null
            currentDestPath = ''
            currentPartPath = ''
            currentFileIndex++
            socket.pause()
            emptyStream.end(async () => {
              if (isSocketEnded) return
              try {
                if (emptyPart && fs.existsSync(emptyPart)) {
                  await fs.promises.rename(emptyPart, emptyDest)
                }
              } catch (err) {
                console.error('Failed to rename 0-byte .part file:', err)
              }
              socket.write(JSON.stringify({ type: 'file-ack', fileIndex: ackIdx, success: true }) + '\n')
              if (currentFileIndex >= filesMetadata.length) {
                socket.write(JSON.stringify({ status: 'complete' }) + '\n')
                isSocketEnded = true
                socket.destroy()
                activeIncomingTransfers.delete(transferId)
                updatePowerSaveBlocker()
              } else {
                socket.resume()
                if (controlBuffer.length > 0) drainControlBuffer()
              }
            })
            return
          }
        }
      }
    }

    function processChunk(chunk: Buffer) {
      if (isSocketEnded) return
      let offset = 0

      while (offset < chunk.length && !isSocketEnded) {
        if (fileStream) {
          const bytesNeeded = currentFileExpectedSize - bytesReceivedForCurrentFile
          const bytesAvailable = chunk.length - offset
          const bytesToWrite = Math.min(bytesAvailable, bytesNeeded)

          if (bytesToWrite > 0) {
            const canWrite = fileStream.write(chunk.subarray(offset, offset + bytesToWrite))
            bytesReceivedForCurrentFile += bytesToWrite
            totalBytesReceived += bytesToWrite
            offset += bytesToWrite

            const incoming = activeIncomingTransfers.get(transferId)
            if (incoming) {
              incoming.totalBytesReceived = totalBytesReceived
            }

            const now = Date.now()
            if (now - lastIpcTime > 150 || totalBytesReceived === totalSize) {
              lastIpcTime = now
              if (mainWindow) {
                mainWindow.webContents.send('transfer-progress', {
                  id: transferId,
                  direction: 'incoming',
                  progress: totalSize > 0 ? totalBytesReceived / totalSize : 1,
                  speed: 0,
                  bytesTransferred: totalBytesReceived,
                  totalSize
                })
              }
            }

            const isBacklogged = smoother.shouldThrottle(fileStream, canWrite)
            if (isBacklogged && !smoother.getIsThrottling()) {
              smoother.setIsThrottling(true)
              socket.pause()
              const pauseStart = Date.now()
              const pendingBytes = fileStream.writableLength
              const resumeIfAllowed = () => {
                smoother.setIsThrottling(false)
                const incomingEntry = activeIncomingTransfers.get(transferId)
                if (!isSocketEnded && !(incomingEntry && incomingEntry.isPaused)) socket.resume()
              }
              fileStream.once('drain', () => {
                const drainDuration = Date.now() - pauseStart
                const smoothDelay = smoother.recordDrain(drainDuration, pendingBytes)
                if (smoothDelay > 0) {
                  setTimeout(resumeIfAllowed, smoothDelay)
                } else {
                  resumeIfAllowed()
                }
              })
            }
          }

          if (bytesReceivedForCurrentFile >= currentFileExpectedSize) {
            const streamToClose = fileStream
            fileStream = null
            const finalDest = currentDestPath
            const partFile = currentPartPath
            currentDestPath = ''
            currentPartPath = ''
            smoother.reset()
            const ackIndex = currentFileIndex
            currentFileIndex++

            // Pause socket while waiting for fileStream to completely commit to disk
            socket.pause()
            streamToClose.end(async () => {
              if (isSocketEnded) return
              try {
                if (partFile && fs.existsSync(partFile)) {
                  await fs.promises.rename(partFile, finalDest)
                }
              } catch (err) {
                console.error('Failed to rename .part file to final destination:', err)
              }
              socket.write(JSON.stringify({ type: 'file-ack', fileIndex: ackIndex, success: true }) + '\n')
              if (currentFileIndex >= filesMetadata.length) {
                // All files in this task have completed
                socket.write(JSON.stringify({ status: 'complete' }) + '\n')
                isSocketEnded = true
                socket.destroy()
                activeIncomingTransfers.delete(transferId)
                updatePowerSaveBlocker()
              } else {
                socket.resume()
                if (offset < chunk.length) {
                  processChunk(chunk.subarray(offset))
                } else if (controlBuffer.length > 0) {
                  drainControlBuffer()
                }
              }
            })
            return
          }
        } else {
          // Accumulate into controlBuffer to parse headers
          controlBuffer = Buffer.concat([controlBuffer, chunk.subarray(offset)])
          offset = chunk.length // All remaining bytes of current chunk consumed into controlBuffer
          drainControlBuffer()
        }
      }
    }

    socket.on('data', (chunk) => {
      if (isSpeedTest) {
        totalBytesReceived += chunk.length
        if (totalBytesReceived >= totalSize) {
          socket.write(JSON.stringify({ status: 'complete' }) + '\n')
          isSocketEnded = true
          socket.destroy()
        }
        return
      }

      if (isParallelWorker) {
        handleWorkerData(chunk)
        return
      }

      processChunk(chunk)
    })

    socket.on('error', (err) => {
      console.error('Receiver Socket error:', err)
      if (isParallelWorker) {
        if (workerWriteStream) {
          try { workerWriteStream.destroy() } catch {}
          workerSession?.writeStreams.delete(workerWriteStream)
        }
        if (workerSession && !workerSession.finalized && !isSocketEnded) {
          workerSession.cancelled = true
          workerSession.workerSockets.delete(socket)
          workerSession.activeWorkers = Math.max(0, workerSession.activeWorkers - 1)
          try { workerSession.controlSocket.destroy() } catch {}
        }
        isSocketEnded = true
        return
      }
      isSocketEnded = true
      cleanupIncompleteFile()
      if (transferId) activeIncomingTransfers.delete(transferId)
      updatePowerSaveBlocker()
    })

    socket.on('close', () => {
      if (isParallelWorker) {
        if (workerWriteStream) {
          try { workerWriteStream.destroy() } catch {}
          workerSession?.writeStreams.delete(workerWriteStream)
        }
        if (workerSession && !workerSession.finalized && !isSocketEnded) {
          workerSession.cancelled = true
          workerSession.workerSockets.delete(socket)
          workerSession.activeWorkers = Math.max(0, workerSession.activeWorkers - 1)
          try { workerSession.controlSocket.destroy() } catch {}
        }
        isSocketEnded = true
        return
      }
      isSocketEnded = true
      cleanupIncompleteFile()
      if (transferId) activeIncomingTransfers.delete(transferId)
      updatePowerSaveBlocker()
    })
  })

  tcpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`TCP File Transfer Server listening on port ${PORT}`)
  })
}

function initWebServer() {
  webServer.setCallbacks(
    () => ({ nickname: myNickname, ip: myIp, avatarIndex: myAvatarIndex }),
    () => Array.from(activePeers.values()),
    () => saveDir
  )

  webServer.on('mobile-peer-register', (data: { ip: string }) => {
    const peerId = `mobile-${data.ip}`
    if (!activePeers.has(peerId)) {
      activePeers.set(peerId, {
        id: peerId,
        name: `手机设备 (${data.ip.split('.').slice(-2).join('.')})`,
        ip: data.ip,
        port: 12139,
        lastSeen: Date.now(),
        avatarIndex: 0,
        isMobile: true
      } as any)
      sendPeerList()
    }
  })

  webServer.on('mobile-peer-heartbeat', (data: { ip: string }) => {
    const peerId = `mobile-${data.ip}`
    const existing = activePeers.get(peerId)
    if (existing) {
      existing.lastSeen = Date.now()
    } else {
      activePeers.set(peerId, {
        id: peerId,
        name: `手机设备 (${data.ip.split('.').slice(-2).join('.')})`,
        ip: data.ip,
        port: 12139,
        lastSeen: Date.now(),
        avatarIndex: 0,
        isMobile: true
      } as any)
      sendPeerList()
    }
  })

  webServer.on('mobile-peer-update', (data: { ip: string; nickname: string }) => {
    const peerId = `mobile-${data.ip}`
    const existing = activePeers.get(peerId)
    if (existing) {
      existing.name = data.nickname
      existing.lastSeen = Date.now()
    } else {
      activePeers.set(peerId, {
        id: peerId,
        name: data.nickname,
        ip: data.ip,
        port: 12139,
        lastSeen: Date.now(),
        avatarIndex: 0,
        isMobile: true
      } as any)
    }
    sendPeerList()
  })

  webServer.on('mobile-peer-unregister', (data: { ip: string }) => {
    const peerId = `mobile-${data.ip}`
    activePeers.delete(peerId)
    sendPeerList()
  })

  webServer.on('mobile-upload-start', (data) => {
    updatePowerSaveBlocker()
    if (mainWindow) {
      mainWindow.webContents.send('incoming-transfer', {
        id: data.id,
        senderName: data.senderName,
        files: [{ name: data.fileName, size: data.totalSize }],
        totalSize: data.totalSize
      })
    }
  })

  webServer.on('mobile-upload-progress', (data) => {
    if (mainWindow) {
      mainWindow.webContents.send('transfer-progress', {
        id: data.id,
        direction: 'incoming',
        progress: data.progress,
        bytesTransferred: data.bytesTransferred,
        totalSize: data.totalSize
      })
    }
  })

  webServer.on('mobile-upload-complete', (data) => {
    updatePowerSaveBlocker()
    if (mainWindow) {
      mainWindow.webContents.send('transfer-progress', {
        id: data.id,
        direction: 'incoming',
        progress: 1,
        bytesTransferred: data.totalSize,
        totalSize: data.totalSize
      })
    }
  })

  webServer.on('mobile-upload-error', () => {
    updatePowerSaveBlocker()
  })

  webServer.start(12139).catch(err => console.error('Failed to start webServer:', err))
}

// App lifecycle & Single Instance Lock
const gotTheLock = app.requestSingleInstanceLock()
if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
  try {
    os.setPriority(os.constants.priority.PRIORITY_HIGH)
  } catch (e) {
    // Ignore priority errors on unsupported OS permissions
  }
  loadConfig()
  createWindow()
  startDiscovery()
  startTcpServer()
  initWebServer()

  hotspotManager.getHotspotStatus().then((status) => {
    if (status.isRunning) {
      isHostHotspotActive = true
      updateLocalIp()
    }
  }).catch(() => {})

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (bonjour) {
    bonjour.unpublishAll(() => {
      bonjour?.destroy()
    })
  }
  if (process.platform !== 'darwin') app.quit()
})
}

// IPC Handlers
ipcMain.handle('select-files', async () => {
  if (!mainWindow) return []
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    title: '选择要发送的文件'
  })
  if (result.canceled) return []
  
  return result.filePaths.map(filePath => {
    return {
      path: filePath,
      name: path.basename(filePath),
      size: fs.statSync(filePath).size
    }
  })
})

ipcMain.handle('select-directory-to-send', async () => {
  if (!mainWindow) return []
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: '选择要发送的文件夹'
  })
  if (result.canceled || result.filePaths.length === 0) return []
  const dirPath = result.filePaths[0]
  return getAllFilesRecursive(dirPath, dirPath)
})

ipcMain.handle('get-my-nickname', () => myNickname)
ipcMain.handle('get-my-ip', () => {
  updateLocalIp()
  return myIp
})
ipcMain.handle('get-my-avatar-index', () => myAvatarIndex)
ipcMain.handle('set-my-avatar-index', (_event, idx) => {
  myAvatarIndex = Number(idx)
  saveConfig()
  if (bonjour) {
    bonjour.unpublishAll(() => {
      bonjour?.publish({
        name: `${myNickname}-${myIp.replace(/\./g, '-')}`,
        type: MDNS_TYPE,
        port: PORT,
        txt: {
          nickname: myNickname,
          avatarIndex: String(myAvatarIndex),
          ip: myIp
        }
      })
    })
  }
  return myAvatarIndex
})

ipcMain.handle('set-my-nickname', (_event, nickname) => {
  myNickname = nickname.trim()
  saveConfig()
  
  // Re-publish mDNS
  if (bonjour) {
    bonjour.unpublishAll(() => {
      bonjour?.publish({
        name: `${myNickname}-${myIp.replace(/\./g, '-')}`,
        type: MDNS_TYPE,
        port: PORT,
        txt: {
          nickname: myNickname,
          avatarIndex: String(myAvatarIndex),
          ip: myIp
        }
      })
    })
  }
  return myNickname
})

ipcMain.handle('accept-transfer', async (_event, { id, accept }) => {
  const incoming = activeIncomingTransfers.get(id)
  if (!incoming) return false

  if (accept) {
    // Notify peer sender to start transmission (negotiate v2 parallel streams if supported)
    const acceptPayload = incoming.protocolVersion === 2
      ? { status: 'accepted', protocolVersion: 2, maxStreams: PARALLEL_STREAMS }
      : { status: 'accepted' }
    incoming.socket.write(JSON.stringify(acceptPayload) + '\n')
  } else {
    incoming.socket.write(JSON.stringify({ status: 'declined' }) + '\n')
    incoming.socket.destroy()
    activeIncomingTransfers.delete(id)
    updatePowerSaveBlocker()
  }
  return true
})

ipcMain.handle('start-speed-test', async (_event, { targetIp }: { targetIp: string }) => {
  const cleanIp = (targetIp || '').replace('::ffff:', '').trim()
  // 1. Check if target is a mobile web client
  const isMobilePeer = Array.from(activePeers.values()).some(p => p.ip === cleanIp && ((p as any).isMobile || p.port === 12139)) || webServer.hasClient(cleanIp)
  if (isMobilePeer) {
    return webServer.startMobileSpeedTest(cleanIp, (prog) => {
      if (mainWindow) {
        mainWindow.webContents.send('transfer-progress', prog)
      }
    })
  }

  // 2. PC-to-PC Multi-Socket Concurrent Speed Test (4 parallel streams for max WiFi 6 saturation)
  return new Promise((resolve) => {
    const NUM_STREAMS = 4
    const totalSize = 120 * 1024 * 1024 // 120MB
    const subSize = Math.floor(totalSize / NUM_STREAMS)
    const transferId = `speedtest-${Date.now()}`
    let totalBytesSent = 0
    let streamsCompleted = 0
    let lastIpcTime = 0
    let startTime = 0
    let hasFailed = false

    const sockets: net.Socket[] = []

    for (let i = 0; i < NUM_STREAMS; i++) {
      const socket = new net.Socket()
      sockets.push(socket)
      let streamBytesSent = 0

      socket.connect(PORT, cleanIp, () => {
        socket.setNoDelay(true)
        const handshake = JSON.stringify({
          type: 'speed-test',
          id: `${transferId}-${i}`,
          senderName: myNickname,
          totalSize: subSize
        })
        const sizeBuf = Buffer.alloc(4)
        sizeBuf.writeInt32BE(Buffer.byteLength(handshake))
        socket.write(Buffer.concat([sizeBuf, Buffer.from(handshake, 'utf-8')]))
      })

      socket.on('data', (data) => {
        let response
        try {
          response = JSON.parse(data.toString('utf-8'))
        } catch {
          return
        }

        if (response.status === 'accepted') {
          if (!startTime) startTime = Date.now()
          const testChunk = Buffer.alloc(512 * 1024) // 512KB for smooth TCP pipeline

          const pump = () => {
            if (streamBytesSent >= subSize || hasFailed) return
            const payload = testChunk.subarray(0, Math.min(testChunk.length, subSize - streamBytesSent))
            const canWrite = socket.write(payload)
            streamBytesSent += payload.length
            totalBytesSent += payload.length

            const now = Date.now()
            if (now - lastIpcTime > 120 || totalBytesSent >= totalSize) {
              lastIpcTime = now
              const elapsed = (now - startTime) / 1000 || 0.05
              const currentMbps = ((totalBytesSent * 8) / 1024 / 1024) / elapsed
              if (mainWindow) {
                mainWindow.webContents.send('transfer-progress', {
                  id: transferId,
                  direction: 'outgoing',
                  isSpeedTest: true,
                  progress: Math.min(1, totalBytesSent / totalSize),
                  currentMbps: currentMbps,
                  bytesTransferred: totalBytesSent,
                  totalSize
                })
              }
            }

            if (canWrite) {
              process.nextTick(pump)
            } else {
              socket.once('drain', pump)
            }
          }
          pump()
        } else if (response.status === 'complete') {
          streamsCompleted++
          socket.destroy()
          if (streamsCompleted >= NUM_STREAMS && !hasFailed) {
            const duration = (Date.now() - startTime) / 1000 || 0.05
            const avgMbps = ((totalBytesSent * 8) / 1024 / 1024) / duration
            resolve({ success: true, speedMbps: avgMbps })
          }
        }
      })

      socket.on('error', (err) => {
        if (!hasFailed) {
          hasFailed = true
          sockets.forEach(s => s.destroy())
          // Fallback: If port 12138 is refused, check if target is a mobile client on webServer
          if ((err.message.includes('ECONNREFUSED') || (err as any).code === 'ECONNREFUSED') && (webServer.hasClient(cleanIp) || webServer.getIsRunning())) {
            webServer.startMobileSpeedTest(cleanIp, (prog) => {
              if (mainWindow) {
                mainWindow.webContents.send('transfer-progress', prog)
              }
            }).then(resolve)
            return
          }
          let errorMsg = err.message
          if (err.message.includes('ECONNREFUSED')) {
            errorMsg = `连接被拒绝 (${cleanIp}:12138)。若目标为手机，请先扫码打开快传网页后再测速`
          }
          resolve({ success: false, error: errorMsg })
        }
      })
    }
  })
})

// Send files P2P logic
ipcMain.handle('send-files', async (_event, { targetIp, files, transferId }: { targetIp: string; files: TransferFile[]; transferId: string }) => {
  return new Promise((resolve) => {
    // Check if target is a mobile web peer
    const isMobilePeer = Array.from(activePeers.values()).some(p => p.ip === targetIp && (p as any).isMobile)
    if (isMobilePeer) {
      let totalSize = files.reduce((acc, f) => acc + f.size, 0)
      for (const f of files) {
        const fileId = `web-${Date.now()}-${Math.floor(Math.random() * 1000)}`
        webServer.addPendingDownload({
          id: fileId,
          name: f.name,
          size: f.size,
          path: f.path,
          senderName: myNickname,
          targetIp: targetIp,
          time: Date.now()
        })
      }
      if (mainWindow) {
        mainWindow.webContents.send('transfer-progress', {
          id: transferId,
          direction: 'outgoing',
          progress: 1,
          bytesTransferred: totalSize,
          totalSize
        })
      }
      return resolve({ success: true })
    }

    const socket = new net.Socket({
      readableHighWaterMark: 2 * 1024 * 1024,
      writableHighWaterMark: 4 * 1024 * 1024
    } as net.SocketConstructorOpts)
    let totalSize = files.reduce((acc, f) => acc + f.size, 0)
    let totalBytesSent = 0
    let lastProgressIpcTime = 0

    const workerSockets = new Set<net.Socket>()
    const workerStreams = new Set<fs.ReadStream>()
    activeOutgoings.set(transferId, { socket, workerSockets, workerStreams, isPaused: false, targetIp })
    updatePowerSaveBlocker()

    let resolved = false
    const parallelReadyResolvers = new Map<number, { resolve: () => void; reject: (err: Error) => void }>()
    const fileAckResolvers = new Map<number, { resolve: () => void; reject: (err: Error) => void }>()
    let responseLineBuffer = ''

    const rejectAllPending = (err: Error) => {
      for (const [, p] of parallelReadyResolvers.entries()) p.reject(err)
      parallelReadyResolvers.clear()
      for (const [, p] of fileAckResolvers.entries()) p.reject(err)
      fileAckResolvers.clear()
    }

    const resolveWithCleanup = (val: any) => {
      if (resolved) return
      resolved = true
      rejectAllPending(new Error('Transfer ended'))
      for (const rs of workerStreams) {
        try { rs.destroy() } catch {}
      }
      workerStreams.clear()
      for (const ws of workerSockets) {
        try { ws.destroy() } catch {}
      }
      workerSockets.clear()
      activeOutgoings.delete(transferId)
      updatePowerSaveBlocker()
      resolve(val)
    }

    const emitOutgoingProgress = (force = false) => {
      const now = Date.now()
      if (force || now - lastProgressIpcTime > 150 || totalBytesSent >= totalSize) {
        lastProgressIpcTime = now
        if (mainWindow) {
          mainWindow.webContents.send('transfer-progress', {
            id: transferId,
            direction: 'outgoing',
            progress: totalSize > 0 ? Math.min(1, totalBytesSent / totalSize) : 1,
            speed: 0,
            bytesTransferred: Math.min(totalBytesSent, totalSize),
            totalSize
          })
        }
      }
    }

    socket.connect(PORT, targetIp, () => {
      socket.setNoDelay(true)
      socket.setKeepAlive(true, 1000)
      // 1. Send Handshake metadata JSON (advertise v2 parallel support)
      const handshake = JSON.stringify({
        id: transferId,
        senderName: myNickname,
        totalSize,
        protocolVersion: 2,
        files: files.map(f => ({ name: f.name, size: f.size }))
      })

      const sizeBuf = Buffer.alloc(4)
      sizeBuf.writeInt32BE(Buffer.byteLength(handshake))
      socket.write(Buffer.concat([sizeBuf, Buffer.from(handshake, 'utf-8')]))
    })

    socket.on('data', async (data) => {
      responseLineBuffer += data.toString('utf-8')
      const lines = responseLineBuffer.split('\n')
      responseLineBuffer = lines.pop() || ''

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line) continue

        let response: any
        try {
          response = JSON.parse(line)
        } catch (e) {
          console.error('Failed to parse sender response line:', line, e)
          continue
        }

        if (response.status === 'accepted') {
          const useParallelV2 = response.protocolVersion === 2
          const maxStreams = Math.min(PARALLEL_STREAMS, Number(response.maxStreams) || PARALLEL_STREAMS)
          // Start streaming files sequentially (large files fan out across parallel worker sockets)
          for (let i = 0; i < files.length; i++) {
            const file = files[i]
            try {
              if (useParallelV2 && file.size >= PARALLEL_THRESHOLD) {
                await sendParallelFile(socket, file, i, maxStreams)
              } else {
                await sendSingleFile(socket, file, i)
              }
            } catch (e) {
              console.error('File stream error:', e)
              socket.destroy()
              resolveWithCleanup({ success: false, error: 'Transmission interrupted' })
              return
            }
          }
        } else if (response.type === 'parallel-file-ready') {
          const idx = Number(response.fileIndex)
          const waiter = parallelReadyResolvers.get(idx)
          if (waiter) {
            parallelReadyResolvers.delete(idx)
            waiter.resolve()
          }
        } else if (response.type === 'file-ack') {
          const idx = Number(response.fileIndex)
          const waiter = fileAckResolvers.get(idx)
          if (waiter) {
            fileAckResolvers.delete(idx)
            waiter.resolve()
          }
        } else if (response.status === 'declined') {
          socket.destroy()
          resolveWithCleanup({ success: false, error: 'Rejected by receiver' })
        } else if (response.status === 'complete') {
          socket.destroy()
          resolveWithCleanup({ success: true })
        }
      }
    })

    function computeParallelRanges(fileSize: number, streamCount: number): { offset: number; length: number }[] {
      const ALIGN = 64 * 1024
      const rawChunk = Math.ceil(fileSize / streamCount)
      const alignedChunk = Math.max(ALIGN, Math.ceil(rawChunk / ALIGN) * ALIGN)
      const ranges: { offset: number; length: number }[] = []
      let offset = 0
      while (offset < fileSize) {
        const length = ranges.length === streamCount - 1
          ? fileSize - offset
          : Math.min(alignedChunk, fileSize - offset)
        ranges.push({ offset, length })
        offset += length
      }
      return ranges
    }

    async function sendParallelFile(
      clientSocket: net.Socket,
      file: TransferFile,
      fileIndex: number,
      maxStreams: number
    ): Promise<void> {
      const ranges = computeParallelRanges(file.size, maxStreams)

      const readyPromise = new Promise<void>((resReady, rejReady) => {
        parallelReadyResolvers.set(fileIndex, { resolve: resReady, reject: rejReady })
      })
      const ackPromise = new Promise<void>((resAck, rejAck) => {
        fileAckResolvers.set(fileIndex, { resolve: resAck, reject: rejAck })
      })

      const header = JSON.stringify({
        relPath: file.name,
        size: file.size,
        fileIndex,
        parallel: true,
        workers: ranges.length
      })
      const lenBuf = Buffer.alloc(4)
      lenBuf.writeInt32BE(Buffer.byteLength(header))
      clientSocket.write(Buffer.concat([lenBuf, Buffer.from(header, 'utf-8')]))

      await readyPromise

      const workerPromises = ranges.map((range) => {
        return new Promise<void>((resolveWorker, rejectWorker) => {
          if (resolved) return rejectWorker(new Error('Transfer cancelled'))

          const wSock = new net.Socket({
            readableHighWaterMark: 256 * 1024,
            writableHighWaterMark: 4 * 1024 * 1024
          } as net.SocketConstructorOpts)
          workerSockets.add(wSock)

          let wLineBuf = ''
          let wSettled = false
          let wStream: fs.ReadStream | null = null

          const finishWorker = (err?: Error) => {
            if (wSettled) return
            wSettled = true
            if (wStream) {
              workerStreams.delete(wStream)
              try { wStream.destroy() } catch {}
              wStream = null
            }
            workerSockets.delete(wSock)
            try { wSock.destroy() } catch {}
            if (err) rejectWorker(err)
            else resolveWorker()
          }

          wSock.connect(PORT, targetIp, () => {
            wSock.setNoDelay(true)
            wSock.setKeepAlive(true, 1000)
            const chunkHandshake = JSON.stringify({
              type: 'parallel-chunk',
              transferId,
              fileIndex,
              offset: range.offset,
              length: range.length
            })
            const sizeBuf = Buffer.alloc(4)
            sizeBuf.writeInt32BE(Buffer.byteLength(chunkHandshake))
            wSock.write(Buffer.concat([sizeBuf, Buffer.from(chunkHandshake, 'utf-8')]))
          })

          wSock.on('data', (chunkData) => {
            wLineBuf += chunkData.toString('utf-8')
            const lines = wLineBuf.split('\n')
            wLineBuf = lines.pop() || ''

            for (const raw of lines) {
              const line = raw.trim()
              if (!line) continue
              let msg: any
              try {
                msg = JSON.parse(line)
              } catch {
                continue
              }

              if (msg.status === 'ready') {
                const rs = fs.createReadStream(file.path, {
                  start: range.offset,
                  end: range.offset + range.length - 1,
                  highWaterMark: 512 * 1024
                })
                wStream = rs
                workerStreams.add(rs)

                const entry = activeOutgoings.get(transferId)
                if (entry && entry.isPaused) {
                  rs.pause()
                }

                rs.on('data', (buf: Buffer | string) => {
                  const bufData = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
                  totalBytesSent += bufData.length
                  emitOutgoingProgress(false)
                  const canWrite = wSock.write(bufData)
                  if (!canWrite) {
                    rs.pause()
                    wSock.once('drain', () => {
                      const cur = activeOutgoings.get(transferId)
                      if (!cur || !cur.isPaused) rs.resume()
                    })
                  }
                })

                rs.on('error', (err) => {
                  finishWorker(err)
                })
              } else if (msg.status === 'chunk-done') {
                finishWorker()
              } else if (msg.status === 'error') {
                finishWorker(new Error(msg.message || 'Parallel worker error'))
              }
            }
          })

          wSock.on('error', (err) => finishWorker(err))
          wSock.on('close', () => {
            if (!wSettled) finishWorker(new Error('Worker socket closed prematurely'))
          })
        })
      })

      await Promise.all(workerPromises)
      await ackPromise
      emitOutgoingProgress(true)
    }

    function sendSingleFile(clientSocket: net.Socket, file: TransferFile, fileIndex: number): Promise<void> {
      return new Promise((resolveFile, rejectFile) => {
        // Pipelined mode: a file is considered "sent" once its bytes are handed to the socket.
        // Receiver file-acks are informational only. Binding them to a resolver caused the ack of
        // file N to resolve file N+1 early, letting two read streams interleave on one socket.
        let settled = false
        const cleanupAndResolve = () => {
          if (settled) return
          settled = true
          resolveFile()
        }

        // 1. Send file header with 4-byte BE length prefix
        const header = JSON.stringify({ relPath: file.name, size: file.size, fileIndex })
        const lenBuf = Buffer.alloc(4)
        lenBuf.writeInt32BE(Buffer.byteLength(header))
        clientSocket.write(Buffer.concat([lenBuf, Buffer.from(header, 'utf-8')]))

        // Handle 0-byte file edge case
        if (file.size === 0) {
          emitOutgoingProgress(true)
          cleanupAndResolve()
          return
        }

        // 2. Stream file data; 512KB read chunk keeps 4MB socket writableHighWaterMark smoothly fed without stop-and-wait stalls
        const readStream = fs.createReadStream(file.path, { highWaterMark: 512 * 1024 })
        
        const entry = activeOutgoings.get(transferId)
        if (entry) {
          entry.readStream = readStream
          if (entry.isPaused) {
            readStream.pause()
          }
        }

        readStream.on('data', (chunk) => {
          totalBytesSent += chunk.length
          emitOutgoingProgress(false)

          // Backpressure to socket
          const canWrite = clientSocket.write(chunk)
          if (!canWrite) {
            readStream.pause()
            clientSocket.once('drain', () => {
              const current = activeOutgoings.get(transferId)
              if (!current || !current.isPaused) readStream.resume()
            })
          }
        })

        readStream.on('end', () => {
          // Continuous pipeline streaming: Immediately proceed to next file without RTT stall
          cleanupAndResolve()
        })

        readStream.on('error', (err) => {
          rejectFile(err)
        })
      })
    }

    socket.on('error', (err) => {
      console.error('Sender socket error:', err)
      const entry = activeOutgoings.get(transferId)
      if (entry && entry.readStream) entry.readStream.destroy()
      resolveWithCleanup({ success: false, error: err.message })
    })

    socket.on('close', () => {
      const entry = activeOutgoings.get(transferId)
      if (entry && entry.readStream) entry.readStream.destroy()
      resolveWithCleanup({ success: false, error: 'Connection closed' })
    })
  })
})

function sendControlMessage(targetIp: string, transferId: string, action: 'pause' | 'resume' | 'cancel') {
  const socket = new net.Socket()
  socket.setTimeout(3000)
  socket.connect(PORT, targetIp, () => {
    socket.setNoDelay(true)
    const payload = JSON.stringify({
      type: 'control',
      id: transferId,
      action
    })
    const sizeBuf = Buffer.alloc(4)
    sizeBuf.writeInt32BE(Buffer.byteLength(payload))
    socket.write(Buffer.concat([sizeBuf, Buffer.from(payload, 'utf-8')]))
  })
  socket.on('error', (err) => {
    console.error('Failed to send control message:', err)
    socket.destroy()
  })
  socket.on('timeout', () => {
    socket.destroy()
  })
  socket.on('data', () => {
    socket.destroy()
  })
}

ipcMain.handle('get-save-dir', () => saveDir)
ipcMain.handle('set-save-dir', (_event, dir) => {
  saveDir = dir
  saveConfig()
  webServer.updateSaveDir(dir)
  return saveDir
})
ipcMain.handle('select-directory', async () => {
  if (!mainWindow) return null
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: '选择接收文件夹'
  })
  if (result.canceled) return null
  return result.filePaths[0]
})

ipcMain.handle('pause-transfer', (_event, id) => {
  const outgoing = activeOutgoings.get(id)
  if (outgoing) {
    outgoing.isPaused = true
    if (outgoing.readStream) {
      outgoing.readStream.pause()
    }
    if (outgoing.workerStreams) {
      for (const rs of outgoing.workerStreams) rs.pause()
    }
    sendControlMessage(outgoing.targetIp, id, 'pause')
    return true
  }
  const incoming = activeIncomingTransfers.get(id)
  if (incoming) {
    incoming.isPaused = true
    incoming.socket.pause()
    for (const sess of parallelReceiveSessions.values()) {
      if (sess.transferId === id) {
        for (const ws of sess.workerSockets) ws.pause()
      }
    }
    return true
  }
  return false
})

ipcMain.handle('resume-transfer', (_event, id) => {
  const outgoing = activeOutgoings.get(id)
  if (outgoing) {
    outgoing.isPaused = false
    if (outgoing.readStream) {
      outgoing.readStream.resume()
    }
    if (outgoing.workerStreams) {
      for (const rs of outgoing.workerStreams) rs.resume()
    }
    sendControlMessage(outgoing.targetIp, id, 'resume')
    return true
  }
  const incoming = activeIncomingTransfers.get(id)
  if (incoming) {
    incoming.isPaused = false
    incoming.socket.resume()
    for (const sess of parallelReceiveSessions.values()) {
      if (sess.transferId === id) {
        for (const ws of sess.workerSockets) ws.resume()
      }
    }
    return true
  }
  return false
})

ipcMain.handle('cancel-transfer', (_event, id) => {
  // 1. Check if it is an active mobile web upload
  const isMobileHandled = webServer.cancelUpload(id)
  if (isMobileHandled) {
    updatePowerSaveBlocker()
    return true
  }

  const outgoing = activeOutgoings.get(id)
  if (outgoing) {
    // Stop readStream first to prevent more data from being piped
    if (outgoing.readStream) {
      outgoing.readStream.destroy()
    }
    if (outgoing.workerStreams) {
      for (const rs of outgoing.workerStreams) rs.destroy()
    }
    if (outgoing.workerSockets) {
      for (const ws of outgoing.workerSockets) ws.destroy()
    }
    outgoing.socket.destroy()
    activeOutgoings.delete(id)
    updatePowerSaveBlocker()
    // Notify the receiver asynchronously (new socket)
    sendControlMessage(outgoing.targetIp, id, 'cancel')
    return true
  }
  const incoming = activeIncomingTransfers.get(id)
  if (incoming) {
    for (const [key, sess] of parallelReceiveSessions.entries()) {
      if (sess.transferId === id) {
        sess.cancelled = true
        parallelReceiveSessions.delete(key)
        for (const ws of sess.writeStreams) {
          try { ws.destroy() } catch {}
        }
        for (const wSock of sess.workerSockets) {
          try { wSock.destroy() } catch {}
        }
        try {
          if (sess.partPath && fs.existsSync(sess.partPath)) {
            fs.unlinkSync(sess.partPath)
          }
        } catch {}
      }
    }
    incoming.socket.destroy()
    activeIncomingTransfers.delete(id)
    updatePowerSaveBlocker()
    // Notify the sender asynchronously (new socket)
    if (incoming.senderIp) {
      sendControlMessage(incoming.senderIp, id, 'cancel')
    }
    return true
  }
  return false
})

ipcMain.handle('get-web-server-status', () => {
  updateLocalIp()
  return {
    isRunning: webServer.getIsRunning(),
    port: webServer.getPort(),
    url: `http://${myIp}:${webServer.getPort()}`,
    pin: webServer.getPin()
  }
})

ipcMain.handle('toggle-web-server', async (_event, enable: boolean) => {
  updateLocalIp()
  if (enable) {
    const port = await webServer.start()
    return { isRunning: true, port, url: `http://${myIp}:${port}`, pin: webServer.getPin() }
  } else {
    webServer.stop()
    return { isRunning: false, port: webServer.getPort(), url: '', pin: '' }
  }
})

ipcMain.handle('share-file-to-web', async (_event, filePath: string) => {
  if (!fs.existsSync(filePath)) return false
  const stat = fs.statSync(filePath)
  const fileId = `web-${Date.now()}-${Math.floor(Math.random() * 1000)}`
  webServer.addPendingDownload({
    id: fileId,
    name: path.basename(filePath),
    size: stat.size,
    path: filePath,
    senderName: myNickname,
    time: Date.now()
  })
  return true
})

// Hotspot & Firewall IPC Handlers
ipcMain.handle('get-wifi-info', async () => {
  return hotspotManager.getWifiInfo()
})

ipcMain.handle('get-hotspot-status', async () => {
  const status = await hotspotManager.getHotspotStatus()
  if (status.isRunning !== isHostHotspotActive) {
    isHostHotspotActive = status.isRunning
    updateLocalIp()
  }
  return {
    ...status,
    clientState: hotspotManager.getClientState()
  }
})

ipcMain.handle('start-hotspot', async (_event, options?: { useEphemeralPassword?: boolean }) => {
  const res = await hotspotManager.startHotspot(options)
  if (res.success) {
    isHostHotspotActive = true
    updateLocalIp()
    discoverHotspotPeersFast()
    if (mainWindow) {
      mainWindow.webContents.send('hotspot-state-changed', {
        isHostHotspotActive: true,
        localIp: myIp,
        status: res.status,
        clientState: hotspotManager.getClientState()
      })
    }
  }
  return res
})

ipcMain.handle('stop-hotspot', async () => {
  const res = await hotspotManager.stopHotspot()
  if (res.success) {
    isHostHotspotActive = false
    setTimeout(() => {
      updateLocalIp()
      if (mainWindow) {
        mainWindow.webContents.send('hotspot-state-changed', {
          isHostHotspotActive: false,
          localIp: myIp,
          clientState: hotspotManager.getClientState()
        })
      }
    }, 1000)
  }
  return res
})

ipcMain.handle('invite-peer-hotspot', async (_event, { targetIp, useEphemeralPassword }: { targetIp: string; useEphemeralPassword?: boolean }) => {
  const cleanTargetIp = (targetIp || '').replace('::ffff:', '').trim()
  if (!cleanTargetIp) {
    return { success: false, error: '目标 IP 无效' }
  }

  let status = await hotspotManager.getHotspotStatus()
  let startWarning: string | undefined
  let canOpenSystemSettings = false

  if (!status.isRunning) {
    const startRes = await hotspotManager.startHotspot({ useEphemeralPassword })
    if (!startRes.success || !startRes.status) {
      return {
        success: false,
        error: startRes.error || '启动 5GHz 热点失败',
        canOpenSystemSettings: startRes.canOpenSystemSettings
      }
    }
    status = startRes.status
    startWarning = startRes.warning
    canOpenSystemSettings = Boolean(startRes.canOpenSystemSettings)
    isHostHotspotActive = true
    updateLocalIp()
    discoverHotspotPeersFast()
    if (mainWindow) {
      mainWindow.webContents.send('hotspot-state-changed', {
        isHostHotspotActive: true,
        localIp: myIp,
        status,
        clientState: hotspotManager.getClientState()
      })
    }
  } else {
    isHostHotspotActive = true
    updateLocalIp()
  }

  const inviteResult = await new Promise<{ inviteSent: boolean; inviteError?: string }>((resolveInvite) => {
    const sock = new net.Socket()
    sock.setTimeout(5000)
    let done = false
    let buf = ''

    const finish = (res: { inviteSent: boolean; inviteError?: string }) => {
      if (done) return
      done = true
      sock.destroy()
      resolveInvite(res)
    }

    sock.connect(PORT, cleanTargetIp, () => {
      sock.setNoDelay(true)
      const payload = JSON.stringify({
        type: 'hotspot-invite',
        inviteId: `invite-${Date.now()}`,
        senderName: myNickname,
        ssid: status.ssid,
        password: status.password,
        hostIp: status.hostIp || '192.168.137.1',
        band: status.band,
        token: crypto.randomBytes(8).toString('hex')
      })
      const sizeBuf = Buffer.alloc(4)
      sizeBuf.writeInt32BE(Buffer.byteLength(payload))
      sock.write(Buffer.concat([sizeBuf, Buffer.from(payload, 'utf-8')]))
    })

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf-8')
      const idx = buf.indexOf('\n')
      if (idx !== -1) {
        try {
          const resp = JSON.parse(buf.slice(0, idx).trim())
          if (resp.status === 'invite-received') {
            finish({ inviteSent: true })
          } else if (resp.status === 'busy') {
            finish({ inviteSent: false, inviteError: '对方正在传输文件中，请稍后再试' })
          } else {
            finish({ inviteSent: false, inviteError: resp.message || '对方未响应热点邀请' })
          }
        } catch {
          finish({ inviteSent: false, inviteError: '解析对方响应失败' })
        }
      }
    })

    sock.on('timeout', () => finish({ inviteSent: false, inviteError: '发送热点邀请超时，可让对方直接扫描热点二维码' }))
    sock.on('error', (err) => finish({ inviteSent: false, inviteError: err.message }))
  })

  return {
    success: true,
    status,
    warning: startWarning,
    canOpenSystemSettings,
    inviteSent: inviteResult.inviteSent,
    inviteError: inviteResult.inviteError
  }
})

ipcMain.handle('accept-hotspot-invite', async (_event, { ssid, password, hostIp }: { ssid: string; password: string; hostIp: string }) => {
  if (hasActiveTransfers()) {
    return { success: false, error: '当前有进行中的传输任务，请等待完成后再切换网络' }
  }
  const connectRes = await hotspotManager.connectToHotspot(ssid, password)
  if (connectRes.success) {
    updateLocalIp()
    await discoverHotspotPeersFast()
    const targetHost = hostIp || '192.168.137.1'
    if (targetHost) {
      await probeTargetIp(targetHost)
    }
    if (mainWindow) {
      mainWindow.webContents.send('hotspot-state-changed', {
        isHostHotspotActive,
        localIp: myIp,
        clientState: hotspotManager.getClientState()
      })
    }
  }
  return connectRes
})

ipcMain.handle('restore-previous-wifi', async () => {
  const res = await hotspotManager.restorePreviousWifi()
  setTimeout(() => {
    updateLocalIp()
    if (mainWindow) {
      mainWindow.webContents.send('hotspot-state-changed', {
        isHostHotspotActive,
        localIp: myIp,
        clientState: hotspotManager.getClientState()
      })
    }
  }, 1500)
  return res
})

ipcMain.handle('check-firewall-rule', async () => {
  return hotspotManager.checkFirewallRule()
})

ipcMain.handle('allow-hotspot-firewall', async () => {
  return hotspotManager.allowHotspotFirewall()
})

ipcMain.handle('open-hotspot-settings', async () => {
  return hotspotManager.openHotspotSettings()
})

// Window control handlers (Minimize, Maximize, Close, Force Close)
ipcMain.on('window-min', () => {
  mainWindow?.minimize()
})
ipcMain.on('window-max', () => {
  if (mainWindow?.isMaximized()) {
    mainWindow.unmaximize()
  } else {
    mainWindow?.maximize()
  }
})
ipcMain.on('window-close', () => {
  if (hasActiveTransfers()) {
    if (mainWindow) {
      mainWindow.webContents.send('confirm-app-close')
    }
  } else {
    mainWindow?.close()
  }
})
ipcMain.on('window-force-close', () => {
  mainWindow?.destroy()
})
