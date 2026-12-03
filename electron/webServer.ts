import * as http from 'http'
import * as path from 'path'
import * as fs from 'fs'
import * as os from 'os'
import { EventEmitter } from 'events'

export interface WebFileItem {
  id: string
  name: string
  size: number
  path: string
  senderName: string
  targetIp?: string
  time: number
}

interface SseClient {
  res: http.ServerResponse
  ip: string
}

export class AdaptiveWriteSmoother {
  // Measured disk flush throughput samples (bytes per ms ≈ KB/s * 1.024)
  private throughputHistory: number[] = []
  private avgBytesPerMs = Infinity
  private isThrottling = false

  // Pause the network source only when this much data is buffered in user space.
  // NOTE: write() returning false (buffer >= highWaterMark) is intentionally NOT used as a trigger,
  // otherwise the socket stops/starts every highWaterMark bytes and the TCP window collapses.
  private static readonly FAST_BUFFER = 48 * 1024 * 1024
  private static readonly SLOW_BUFFER = 16 * 1024 * 1024
  // Below ~15MB/s sustained flush speed we treat the target as a congested HDD
  private static readonly SLOW_DISK_BYTES_PER_MS = 15 * 1024

  public recordDrain(durationMs: number, flushedBytes: number): number {
    const bytesPerMs = flushedBytes / Math.max(1, durationMs)
    this.throughputHistory.push(bytesPerMs)
    if (this.throughputHistory.length > 8) {
      this.throughputHistory.shift()
    }
    this.avgBytesPerMs = this.throughputHistory.reduce((a, b) => a + b, 0) / this.throughputHistory.length

    // HDD write rate smoothing: only add a short settle delay when the disk is genuinely slow.
    if (this.avgBytesPerMs < AdaptiveWriteSmoother.SLOW_DISK_BYTES_PER_MS && durationMs >= 50) {
      return Math.min(10, Math.max(1, Math.floor(durationMs * 0.05)))
    }
    return 0
  }

  public shouldThrottle(stream: fs.WriteStream, _canWrite: boolean): boolean {
    if (this.isThrottling) return false
    const threshold = this.avgBytesPerMs < AdaptiveWriteSmoother.SLOW_DISK_BYTES_PER_MS
      ? AdaptiveWriteSmoother.SLOW_BUFFER
      : AdaptiveWriteSmoother.FAST_BUFFER
    return stream.writableLength > threshold
  }

  public getIsThrottling(): boolean {
    return this.isThrottling
  }

  public setIsThrottling(val: boolean) {
    this.isThrottling = val
  }

  public reset() {
    this.throughputHistory = []
    this.avgBytesPerMs = Infinity
    this.isThrottling = false
  }
}

interface ActiveMobileUpload {
  id: string
  req: http.IncomingMessage
  res: http.ServerResponse
  writeStream: fs.WriteStream
  destPath: string
}

interface ChunkedUploadSession {
  id: string
  fileName: string
  safeName: string
  senderName: string
  targetIp: string
  destPath: string
  partPath: string
  fileSize: number
  receivedBytes: number
  lastIpcTime: number
  isTargetingDesktop: boolean
  activeRequests: Set<http.IncomingMessage>
  activeWriteStreams: Set<fs.WriteStream>
  cancelled: boolean
}

function getAvailableFilePath(baseDir: string, relativePath: string): string {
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

class WebServerManager extends EventEmitter {
  private server: http.Server | null = null
  private port = 12139
  private isRunning = false
  private currentPin = ''
  private sseClients: Set<SseClient> = new Set()
  private activeUploads = new Map<string, ActiveMobileUpload>()
  private chunkedUploads = new Map<string, ChunkedUploadSession>()
  private pendingDownloads = new Map<string, WebFileItem>()
  private activeSpeedTestSessions = new Map<string, {
    id: string
    targetIp: string
    totalSize: number
    bytesSent: number
    startTime: number
    lastIpcTime: number
    onProgress: (prog: any) => void
    resolve: (val: { success: boolean; speedMbps?: number; error?: string }) => void
    timer: NodeJS.Timeout
  }>()
  private saveDir = path.join(os.homedir(), 'Downloads')
  private getMyInfoCallback: () => { nickname: string; ip: string; avatarIndex: number } = () => ({
    nickname: 'Desktop',
    ip: '127.0.0.1',
    avatarIndex: 0
  })
  private getPeersCallback: () => any[] = () => []

  public getPin(): string {
    return this.currentPin
  }

  public setCallbacks(
    infoCb: () => { nickname: string; ip: string; avatarIndex: number },
    peersCb: () => any[],
    getSaveDirCb: () => string
  ) {
    this.getMyInfoCallback = infoCb
    this.getPeersCallback = peersCb
    this.saveDir = getSaveDirCb()
  }

  public updateSaveDir(dir: string) {
    this.saveDir = dir
  }

  public start(port = 12139): Promise<number> {
    this.port = port
    if (!this.currentPin) {
      this.currentPin = Math.floor(1000 + Math.random() * 9000).toString()
    }
    return new Promise((resolve, reject) => {
      if (this.isRunning && this.server) {
        return resolve(this.port)
      }

      this.server = http.createServer((req, res) => {
        // Enable CORS
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS')
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, X-File-Name, X-Target-Ip, X-Sender-Name, X-File-Size, X-Share-Pin')

        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }

        const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)

        // 0. Serve HTML Web UI (Public landing)
        if (url.pathname === '/' || url.pathname === '/index.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(this.getMobileHtmlPage())
          return
        }

        // Security: PIN Authentication check for all internal API operations
        const providedPin = (req.headers['x-share-pin'] as string) || url.searchParams.get('pin') || ''
        if (this.currentPin && providedPin !== this.currentPin) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: false, error: 'Unauthorized: 请输入正确的配对码' }))
          return
        }

        // 1. SSE Events Endpoint
        if (url.pathname === '/api/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
          })
          res.write('retry: 3000\n\n')

          const rawIp = req.socket.remoteAddress || ''
          const clientIp = rawIp.replace('::ffff:', '')
          const sseItem: SseClient = { res, ip: clientIp }

          this.sseClients.add(sseItem)

          if (clientIp && clientIp !== '127.0.0.1') {
            this.emit('mobile-peer-register', { ip: clientIp })
          }

          // Heartbeat timer (3s) to prevent peer expiration in desktop discovery
          const heartbeatInterval = setInterval(() => {
            res.write(':heartbeat\n\n')
            if (clientIp && clientIp !== '127.0.0.1') {
              this.emit('mobile-peer-heartbeat', { ip: clientIp })
            }
          }, 3000)

          // Strict filter: Only downloads specifically targeting this clientIp
          const filteredDownloads = Array.from(this.pendingDownloads.values()).filter(
            f => f.targetIp === clientIp
          )

          // Send initial info, clientIp & peers
          const initialData = JSON.stringify({
            type: 'init',
            clientIp: clientIp,
            desktop: this.getMyInfoCallback(),
            peers: this.getPeersCallback(),
            downloads: filteredDownloads
          })
          res.write(`data: ${initialData}\n\n`)

          req.on('close', () => {
            clearInterval(heartbeatInterval)
            this.sseClients.delete(sseItem)
            if (clientIp && clientIp !== '127.0.0.1') {
              this.emit('mobile-peer-unregister', { ip: clientIp })
            }
          })
          return
        }

        // 2. Info & Peers API
        if (url.pathname === '/api/info') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            desktop: this.getMyInfoCallback(),
            peers: this.getPeersCallback()
          }))
          return
        }

        // 3. Update Nickname API
        if (url.pathname === '/api/nickname' && req.method === 'POST') {
          let body = ''
          req.on('data', chunk => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const data = JSON.parse(body)
              const rawIp = req.socket.remoteAddress || ''
              const clientIp = rawIp.replace('::ffff:', '')
              if (data.nickname && clientIp) {
                this.emit('mobile-peer-update', { ip: clientIp, nickname: data.nickname })
              }
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true }))
            } catch (e) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: false }))
            }
          })
          return
        }

        // Speedtest Endpoint (Exclude Disk I/O, pure RAM transmission)
        if (url.pathname === '/api/speedtest') {
          const sessionId = url.searchParams.get('session')
          const session = sessionId ? this.activeSpeedTestSessions.get(sessionId) : null

          if (req.method === 'POST') {
            let totalBytes = 0
            req.on('data', chunk => { totalBytes += chunk.length })
            req.on('end', () => {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ success: true, received: totalBytes }))
            })
            req.on('error', () => {
              res.writeHead(500)
              res.end()
            })
          } else if (req.method === 'GET' || req.method === 'HEAD') {
            const totalSize = session ? session.totalSize : 50 * 1024 * 1024
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': totalSize.toString(),
              'Cache-Control': 'no-store, no-cache, must-revalidate',
              'Access-Control-Allow-Origin': '*'
            })
            if (req.method === 'HEAD') {
              res.end()
              return
            }

            res.socket?.setNoDelay(true)
            const zeroChunk = Buffer.alloc(512 * 1024) // 512KB for smooth TCP pipeline
            let bytesSent = 0
            
            const pump = () => {
              if (bytesSent >= totalSize) {
                res.end()
                if (session) {
                  clearTimeout(session.timer)
                  this.activeSpeedTestSessions.delete(session.id)
                  const duration = (Date.now() - session.startTime) / 1000 || 0.05
                  const avgMbps = ((session.totalSize * 8) / 1024 / 1024) / duration
                  session.resolve({ success: true, speedMbps: avgMbps })
                }
                return
              }

              if (session && !session.startTime) {
                session.startTime = Date.now()
              }

              const chunkToSend = zeroChunk.subarray(0, Math.min(zeroChunk.length, totalSize - bytesSent))
              const canWrite = res.write(chunkToSend)
              bytesSent += chunkToSend.length

              if (session) {
                session.bytesSent = bytesSent
                const now = Date.now()
                if (now - session.lastIpcTime > 120 || bytesSent === totalSize) {
                  session.lastIpcTime = now
                  const elapsed = (now - session.startTime) / 1000 || 0.05
                  const currentMbps = ((bytesSent * 8) / 1024 / 1024) / elapsed
                  session.onProgress({
                    id: session.id,
                    direction: 'outgoing',
                    isSpeedTest: true,
                    progress: bytesSent / totalSize,
                    currentMbps,
                    bytesTransferred: bytesSent,
                    totalSize
                  })
                }
              }

              if (canWrite) {
                process.nextTick(pump)
              } else {
                res.once('drain', pump)
              }
            }
            pump()
          }
          return
        }

        // 4. Upload Endpoints (Mobile -> Desktop / Relay)
        if (url.pathname === '/api/upload/init' && req.method === 'POST') {
          this.handleChunkedUploadInit(req, res)
          return
        }
        if (url.pathname === '/api/upload/chunk' && req.method === 'PUT') {
          this.handleChunkedUploadChunk(req, res, url)
          return
        }
        if (url.pathname === '/api/upload/complete' && req.method === 'POST') {
          this.handleChunkedUploadComplete(res, url)
          return
        }
        if (url.pathname === '/api/upload' && req.method === 'POST') {
          this.handleUpload(req, res)
          return
        }

        // 5. Download Endpoint (Mobile Download File)
        if (url.pathname.startsWith('/api/download/')) {
          const fileId = url.pathname.replace('/api/download/', '')
          this.handleDownload(req, fileId, res)
          return
        }

        // 6. Serve HTML Web UI
        if (url.pathname === '/' || url.pathname === '/index.html') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(this.getMobileHtmlPage())
          return
        }

        res.writeHead(404, { 'Content-Type': 'text/plain' })
        res.end('Not Found')
      })

      this.server.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          console.warn(`Port ${this.port} in use, trying ${this.port + 1}...`)
          this.port++
          this.server?.listen(this.port)
        } else {
          reject(err)
        }
      })

      this.server.listen(this.port, () => {
        this.isRunning = true
        console.log(`Web Server listening on http://0.0.0.0:${this.port}`)
        resolve(this.port)
      })
    })
  }

  public stop() {
    if (this.server) {
      for (const client of this.sseClients) {
        client.res.end()
      }
      this.sseClients.clear()
      this.server.close()
      this.server = null
      this.isRunning = false
    }
  }

  public broadcastPeers(peers: any[]) {
    this.broadcastEvent({ type: 'peers-update', peers })
  }

  public broadcastEvent(data: any) {
    const payload = `data: ${JSON.stringify(data)}\n\n`
    for (const client of this.sseClients) {
      client.res.write(payload)
    }
  }

  public hasClient(ip: string): boolean {
    const clean = (ip || '').replace('::ffff:', '').trim()
    for (const client of this.sseClients) {
      if (client.ip === clean) return true
    }
    return false
  }

  public startMobileSpeedTest(
    targetIp: string,
    onProgress: (prog: any) => void
  ): Promise<{ success: boolean; speedMbps?: number; error?: string }> {
    return new Promise((resolve) => {
      const cleanTargetIp = (targetIp || '').replace('::ffff:', '').trim()
      let targetClient: SseClient | null = null
      for (const client of this.sseClients) {
        if (client.ip === cleanTargetIp) {
          targetClient = client
          break
        }
      }

      // If exact IP didn't match and there is exactly one mobile SSE client connected, use it as fallback
      if (!targetClient && this.sseClients.size === 1) {
        targetClient = Array.from(this.sseClients)[0]
      }

      if (!targetClient) {
        return resolve({
          success: false,
          error: '手机未打开快传网页，请先用手机扫码打开快传页面'
        })
      }

      const sessionId = `speedtest-${Date.now()}`
      const totalSize = 80 * 1024 * 1024 // 80MB

      const timer = setTimeout(() => {
        if (this.activeSpeedTestSessions.has(sessionId)) {
          this.activeSpeedTestSessions.delete(sessionId)
          resolve({
            success: false,
            error: '手机测速响应超时，请确认手机保持在快传页面'
          })
        }
      }, 9000)

      this.activeSpeedTestSessions.set(sessionId, {
        id: sessionId,
        targetIp,
        totalSize,
        bytesSent: 0,
        startTime: 0,
        lastIpcTime: 0,
        onProgress,
        resolve,
        timer
      })

      const msg = `data: ${JSON.stringify({
        type: 'start-speedtest',
        sessionId,
        totalSize
      })}\n\n`
      targetClient.res.write(msg)
    })
  }

  // Desktop or Mobile sends file via Web Download (Targets specific phone only)
  public addPendingDownload(file: WebFileItem) {
    this.pendingDownloads.set(file.id, file)
    const payload = `data: ${JSON.stringify({ type: 'new-download', file })}\n\n`

    for (const client of this.sseClients) {
      if (file.targetIp && client.ip === file.targetIp) {
        client.res.write(payload)
      }
    }
  }

  private handleUpload(req: http.IncomingMessage, res: http.ServerResponse) {
    const rawFileName = (req.headers['x-file-name'] as string) || `upload_${Date.now()}.bin`
    const fileName = decodeURIComponent(rawFileName)
    const senderName = decodeURIComponent((req.headers['x-sender-name'] as string) || '手机用户')
    const targetIp = (req.headers['x-target-ip'] as string) || ''
    const fileSize = parseInt((req.headers['x-file-size'] as string) || '0', 10)

    const currentSaveDir = this.saveDir || path.join(os.homedir(), 'Downloads')
    const destPath = getAvailableFilePath(currentSaveDir, fileName)
    const safeName = path.basename(destPath)
    const writeStream = fs.createWriteStream(destPath, { highWaterMark: 8 * 1024 * 1024 })
    req.socket?.setNoDelay(true)

    let received = 0
    let lastIpcTime = 0
    const transferId = `mobile-${Date.now()}-${Math.floor(Math.random() * 1000)}`
    this.activeUploads.set(transferId, {
      id: transferId,
      req,
      res,
      writeStream,
      destPath
    })

    const desktopInfo = this.getMyInfoCallback()
    const isTargetingDesktop = !targetIp || targetIp === desktopInfo.ip

    // Notify Desktop UI of incoming stream only if desktop is the recipient
    if (isTargetingDesktop) {
      this.emit('mobile-upload-start', {
        id: transferId,
        senderName,
        fileName: safeName,
        totalSize: fileSize
      })
    }

    const smoother = new AdaptiveWriteSmoother()

    req.on('data', (chunk) => {
      received += chunk.length
      const canWrite = writeStream.write(chunk)
      const isBacklogged = smoother.shouldThrottle(writeStream, canWrite)
      if (isBacklogged && !smoother.getIsThrottling()) {
        smoother.setIsThrottling(true)
        req.pause()
        const pauseStart = Date.now()
        const pendingBytes = writeStream.writableLength
        writeStream.once('drain', () => {
          const drainDuration = Date.now() - pauseStart
          const smoothDelay = smoother.recordDrain(drainDuration, pendingBytes)
          if (smoothDelay > 0) {
            setTimeout(() => {
              smoother.setIsThrottling(false)
              req.resume()
            }, smoothDelay)
          } else {
            smoother.setIsThrottling(false)
            req.resume()
          }
        })
      }

      if (isTargetingDesktop) {
        const now = Date.now()
        if (now - lastIpcTime > 150 || received === fileSize) {
          lastIpcTime = now
          this.emit('mobile-upload-progress', {
            id: transferId,
            senderName,
            fileName: safeName,
            bytesTransferred: received,
            totalSize: fileSize,
            progress: fileSize > 0 ? received / fileSize : 1
          })
        }
      }
    })

    req.on('end', () => {
      this.activeUploads.delete(transferId)
      smoother.reset()
      writeStream.end(() => {
        if (isTargetingDesktop) {
          this.emit('mobile-upload-complete', {
            id: transferId,
            senderName,
            fileName: safeName,
            path: destPath,
            totalSize: received
          })
        } else {
          // Mobile-to-Mobile transfer relay: Register for target mobile client
          const fileId = `web-${Date.now()}-${Math.floor(Math.random() * 1000)}`
          this.addPendingDownload({
            id: fileId,
            name: safeName,
            size: received,
            path: destPath,
            senderName: senderName,
            targetIp: targetIp,
            time: Date.now()
          })
        }

        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, message: 'File uploaded successfully' }))
        }
      })
    })

    req.on('error', (err) => {
      this.activeUploads.delete(transferId)
      console.error('Mobile upload error:', err)
      try { writeStream.destroy() } catch (e) {}
      try { if (fs.existsSync(destPath) && received < fileSize) fs.unlinkSync(destPath) } catch (e) {}
      this.emit('mobile-upload-error', { id: transferId, error: err.message })
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err.message }))
      }
    })

    req.on('close', () => {
      if (this.activeUploads.has(transferId)) {
        this.activeUploads.delete(transferId)
        try { writeStream.destroy() } catch (e) {}
        try { if (fs.existsSync(destPath) && received < fileSize) fs.unlinkSync(destPath) } catch (e) {}
      }
    })
  }

  private async handleChunkedUploadInit(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = ''
    req.on('data', chunk => {
      body += chunk.toString()
      if (body.length > 64 * 1024) {
        req.destroy()
      }
    })
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}')
        const fileName = String(data.fileName || `upload_${Date.now()}.bin`)
        const senderName = String(data.senderName || '手机用户')
        const targetIp = String(data.targetIp || '')
        const fileSize = Number(data.fileSize || 0)

        const currentSaveDir = this.saveDir || path.join(os.homedir(), 'Downloads')
        const destPath = getAvailableFilePath(currentSaveDir, fileName)
        const partPath = `${destPath}.part`
        const safeName = path.basename(destPath)

        // Pre-allocate file on disk and close immediately so concurrent WriteStreams can write disjoint ranges
        const fh = await fs.promises.open(partPath, 'w+')
        try {
          if (fileSize > 0) {
            await fh.truncate(fileSize)
          }
        } finally {
          await fh.close()
        }

        const transferId = `mobile-${Date.now()}-${Math.floor(Math.random() * 1000)}`
        const desktopInfo = this.getMyInfoCallback()
        const isTargetingDesktop = !targetIp || targetIp === desktopInfo.ip

        this.chunkedUploads.set(transferId, {
          id: transferId,
          fileName,
          safeName,
          senderName,
          targetIp,
          destPath,
          partPath,
          fileSize,
          receivedBytes: 0,
          lastIpcTime: 0,
          isTargetingDesktop,
          activeRequests: new Set(),
          activeWriteStreams: new Set(),
          cancelled: false
        })

        if (isTargetingDesktop) {
          this.emit('mobile-upload-start', {
            id: transferId,
            senderName,
            fileName: safeName,
            totalSize: fileSize
          })
        }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          success: true,
          uploadId: transferId,
          chunkSize: 4 * 1024 * 1024
        }))
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err?.message || 'Init failed' }))
      }
    })
  }

  private handleChunkedUploadChunk(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const uploadId = url.searchParams.get('id') || ''
    const offsetStr = url.searchParams.get('offset') || '0'
    const offset = Number(offsetStr)
    const session = this.chunkedUploads.get(uploadId)

    if (!session || session.cancelled) {
      res.writeHead(499, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, cancelled: true, error: 'Upload session not found or cancelled' }))
      req.destroy()
      return
    }

    if (!Number.isInteger(offset) || offset < 0) {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, error: 'Invalid chunk offset' }))
      return
    }

    req.socket?.setNoDelay(true)
    session.activeRequests.add(req)

    const writeStream = fs.createWriteStream(session.partPath, {
      flags: 'r+',
      start: offset,
      highWaterMark: 2 * 1024 * 1024,
      autoClose: true
    })
    session.activeWriteStreams.add(writeStream)

    let chunkBytes = 0
    let finished = false

    const cleanupReq = () => {
      session.activeRequests.delete(req)
      session.activeWriteStreams.delete(writeStream)
    }

    req.on('data', (chunk: Buffer) => {
      if (session.cancelled || finished) return
      chunkBytes += chunk.length
      session.receivedBytes += chunk.length

      if (session.isTargetingDesktop) {
        const now = Date.now()
        if (now - session.lastIpcTime > 150 || session.receivedBytes >= session.fileSize) {
          session.lastIpcTime = now
          this.emit('mobile-upload-progress', {
            id: session.id,
            senderName: session.senderName,
            fileName: session.safeName,
            bytesTransferred: Math.min(session.receivedBytes, session.fileSize),
            totalSize: session.fileSize,
            progress: session.fileSize > 0 ? Math.min(0.99, session.receivedBytes / session.fileSize) : 1
          })
        }
      }

      const canWrite = writeStream.write(chunk)
      if (!canWrite) {
        req.pause()
        writeStream.once('drain', () => {
          if (!session.cancelled && !finished) req.resume()
        })
      }
    })

    req.on('end', () => {
      if (session.cancelled) {
        cleanupReq()
        try { writeStream.destroy() } catch {}
        return
      }
      writeStream.end(() => {
        finished = true
        cleanupReq()
        if (!res.headersSent) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ success: true, written: chunkBytes }))
        }
      })
    })

    const onError = (err: Error) => {
      if (finished) return
      finished = true
      cleanupReq()
      try { writeStream.destroy() } catch {}
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err.message }))
      }
    }

    req.on('error', onError)
    writeStream.on('error', onError)
    req.on('close', () => {
      if (!finished) {
        cleanupReq()
        try { writeStream.destroy() } catch {}
      }
    })
  }

  private async handleChunkedUploadComplete(res: http.ServerResponse, url: URL) {
    const uploadId = url.searchParams.get('id') || ''
    const session = this.chunkedUploads.get(uploadId)
    if (!session || session.cancelled) {
      res.writeHead(499, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, cancelled: true }))
      return
    }

    this.chunkedUploads.delete(uploadId)

    try {
      for (const ws of session.activeWriteStreams) {
        try { ws.destroy() } catch {}
      }
      if (fs.existsSync(session.partPath)) {
        await fs.promises.rename(session.partPath, session.destPath)
      }

      if (session.isTargetingDesktop) {
        this.emit('mobile-upload-complete', {
          id: session.id,
          senderName: session.senderName,
          fileName: session.safeName,
          path: session.destPath,
          totalSize: session.fileSize
        })
      } else {
        const fileId = `web-${Date.now()}-${Math.floor(Math.random() * 1000)}`
        this.addPendingDownload({
          id: fileId,
          name: session.safeName,
          size: session.fileSize,
          path: session.destPath,
          senderName: session.senderName,
          targetIp: session.targetIp,
          time: Date.now()
        })
      }

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, message: 'Chunked upload completed' }))
    } catch (err: any) {
      try { if (fs.existsSync(session.partPath)) fs.unlinkSync(session.partPath) } catch {}
      this.emit('mobile-upload-error', { id: session.id, error: err?.message || 'Complete failed' })
      res.writeHead(500, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: false, error: err?.message || 'Complete failed' }))
    }
  }

  public cancelUpload(transferId: string): boolean {
    const chunked = this.chunkedUploads.get(transferId)
    if (chunked) {
      chunked.cancelled = true
      this.chunkedUploads.delete(transferId)
      for (const req of chunked.activeRequests) {
        try {
          req.socket?.destroy()
          req.destroy()
        } catch {}
      }
      for (const ws of chunked.activeWriteStreams) {
        try { ws.destroy() } catch {}
      }
      try {
        if (fs.existsSync(chunked.partPath)) {
          fs.unlink(chunked.partPath, () => {})
        }
      } catch {}
      this.broadcastEvent({
        type: 'transfer-cancelled',
        id: transferId
      })
      return true
    }

    const upload = this.activeUploads.get(transferId)
    if (upload) {
      this.activeUploads.delete(transferId)
      try {
        upload.writeStream.destroy()
        if (fs.existsSync(upload.destPath)) {
          fs.unlink(upload.destPath, () => {})
        }
      } catch (e) {}

      try {
        if (!upload.res.headersSent) {
          upload.res.writeHead(499, { 'Content-Type': 'application/json' })
          upload.res.end(JSON.stringify({ success: false, cancelled: true, error: 'Cancelled by recipient' }))
        } else {
          upload.res.destroy()
        }
      } catch (e) {}

      try {
        upload.req.socket?.destroy()
        upload.req.destroy()
      } catch (e) {}

      this.broadcastEvent({
        type: 'transfer-cancelled',
        id: transferId
      })
      return true
    }
    return false
  }

  private handleDownload(req: http.IncomingMessage, fileId: string, res: http.ServerResponse) {
    const fileItem = this.pendingDownloads.get(fileId)
    if (!fileItem || !fs.existsSync(fileItem.path)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('文件不存在或已被删除')
      return
    }

    const stat = fs.statSync(fileItem.path)
    const encodedName = encodeURIComponent(fileItem.name)

    res.socket?.setNoDelay(true)

    const rangeHeader = req.headers.range
    if (rangeHeader && stat.size > 0) {
      const match = /bytes=(\d+)-(\d*)/.exec(rangeHeader)
      if (match) {
        const start = parseInt(match[1], 10)
        const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1
        if (start >= stat.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
          res.end()
          return
        }
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
          'Content-Disposition': `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-transform'
        })
        const readStream = fs.createReadStream(fileItem.path, {
          start,
          end,
          highWaterMark: 2 * 1024 * 1024
        })
        readStream.pipe(res)
        return
      }
    }

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename="${encodedName}"; filename*=UTF-8''${encodedName}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-transform'
    })

    const readStream = fs.createReadStream(fileItem.path, { highWaterMark: 2 * 1024 * 1024 })
    readStream.pipe(res)
  }

  public getPort(): number {
    return this.port
  }

  public getIsRunning(): boolean {
    return this.isRunning
  }

  public hasActiveTransfers(): boolean {
    return this.activeUploads.size > 0 || this.chunkedUploads.size > 0 || this.activeSpeedTestSessions.size > 0
  }

  private getMobileHtmlPage(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>LAN Transfer - 手机快传</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    body { background-color: #0f172a; color: #f8fafc; padding: 16px; min-height: 100vh; display: flex; flex-direction: column; }
    .header { display: flex; align-items: center; justify-content: space-between; padding-bottom: 16px; border-bottom: 1px solid #1e293b; margin-bottom: 16px; }
    .logo { font-size: 20px; font-weight: 700; color: #38bdf8; display: flex; align-items: center; gap: 8px; }
    .status-badge { font-size: 12px; padding: 4px 8px; border-radius: 999px; background: rgba(56, 189, 248, 0.1); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); }
    .card { background: #1e293b; border-radius: 16px; padding: 16px; margin-bottom: 16px; border: 1px solid #334155; }
    .card-title { font-size: 15px; font-weight: 600; color: #94a3b8; margin-bottom: 12px; display: flex; align-items: center; justify-content: space-between; }
    .nickname-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; background: #1e293b; padding: 8px 12px; border-radius: 12px; border: 1px solid #334155; }
    .nickname-input { background: transparent; border: none; color: #f8fafc; font-size: 14px; flex: 1; outline: none; }
    .save-name-btn { background: #38bdf8; color: #0f172a; border: none; padding: 6px 12px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer; }
    .save-name-btn:active { scale: 0.95; }
    .device-grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
    .device-card { display: flex; align-items: center; justify-content: space-between; padding: 12px; background: #0f172a; border-radius: 10px; border: 1px solid #334155; cursor: pointer; transition: background 0.15s; }
    .device-card:active { background: rgba(56, 189, 248, 0.1); }
    .device-info { display: flex; align-items: center; gap: 10px; }
    .device-icon { font-size: 20px; }
    .device-name { font-size: 14px; font-weight: 600; color: #f1f5f9; }
    .device-ip { font-size: 12px; color: #38bdf8; font-family: monospace; }
    .send-icon-btn { background: rgba(56, 189, 248, 0.1); color: #38bdf8; border: 1px solid rgba(56, 189, 248, 0.3); padding: 4px 10px; border-radius: 6px; font-size: 12px; font-weight: 500; }
    .file-input { display: none; }
    .progress-bar { width: 100%; height: 8px; background: #334155; border-radius: 4px; overflow: hidden; margin-top: 10px; }
    .progress-fill { height: 100%; background: #38bdf8; width: 0%; transition: width 0.1s linear; }
    .item-list { display: flex; flex-direction: column; gap: 8px; }
    .item-row { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; background: #0f172a; border-radius: 8px; border: 1px solid #334155; }
    .item-info { display: flex; flex-direction: column; overflow: hidden; margin-right: 8px; }
    .item-name { font-size: 14px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #f1f5f9; }
    .item-meta { font-size: 12px; color: #64748b; margin-top: 2px; }
    .download-btn { background: #10b981; color: white; border: none; padding: 6px 12px; border-radius: 6px; font-size: 12px; font-weight: 600; text-decoration: none; display: inline-flex; align-items: center; }
    .tip { font-size: 12px; color: #64748b; text-align: center; margin-top: auto; padding-top: 16px; }
  </style>
</head>
<body>
  <div class="header">
    <div class="logo">⚡ LAN Transfer 手机版</div>
    <div id="connectionStatus" class="status-badge">连接中...</div>
  </div>

  <div class="nickname-bar">
    <span style="font-size:16px;">📱</span>
    <span style="font-size:13px; color:#94a3b8;">手机名字:</span>
    <input type="text" id="nicknameInput" class="nickname-input" value="手机用户">
    <button class="save-name-btn" onclick="saveNickname()">保存</button>
  </div>

  <div class="card">
    <div class="card-title">
      <span>📡 局域网在线设备列表</span>
      <span style="font-size:11px; font-weight:normal; color:#64748b;">点击设备发送文件</span>
    </div>
    <div id="deviceList" class="device-grid">
      <div style="font-size:13px; color:#64748b; text-align:center; padding:12px;">正在搜索局域网设备...</div>
    </div>
  </div>

  <div class="card">
    <div class="card-title">
      <span>🚀 局域网通道测速</span>
      <span style="font-size:11px; font-weight:normal; color:#64748b;">测试手机与电脑间网速</span>
    </div>
    <div style="display:flex; gap:8px;">
      <button onclick="runUploadSpeedTest()" style="flex:1; background:rgba(56,189,248,0.1); color:#38bdf8; border:1px solid rgba(56,189,248,0.3); padding:8px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer;">测试上传网速</button>
      <button onclick="runDownloadSpeedTest()" style="flex:1; background:rgba(16,185,129,0.1); color:#10b981; border:1px solid rgba(16,185,129,0.3); padding:8px; border-radius:8px; font-size:13px; font-weight:600; cursor:pointer;">测试下载网速</button>
    </div>
    <div id="speedResult" style="margin-top:12px; font-size:13px; text-align:center; color:#94a3b8; display:none; background:#0f172a; padding:8px; border-radius:8px; border:1px solid #334155;"></div>
  </div>

  <input type="file" id="fileInput" class="file-input" multiple onchange="uploadFiles(this.files)">

  <div id="uploadProgressCard" class="card" style="display:none;">
    <div class="card-title">📤 正在发送文件</div>
    <div style="display:flex; justify-content:space-between; font-size:12px; color:#94a3b8;">
      <span id="uploadFileName">上传中...</span>
      <span id="uploadPercent">0%</span>
    </div>
    <div class="progress-bar"><div id="progressFill" class="progress-fill"></div></div>
  </div>

  <div class="card">
    <div class="card-title">📥 可下载文件</div>
    <div id="downloadList" class="item-list">
      <div style="font-size:13px; color:#64748b; text-align:center; padding:12px;">暂无待下载文件</div>
    </div>
  </div>

  <div class="tip">💡 提示：点击上方的在线设备即可选择文件即时发送</div>
  <video id="wakeLockVideoFallback" loop playsinline webkit-playsinline muted style="position:fixed;width:1px;height:1px;top:-20px;left:-20px;opacity:0.001;pointer-events:none;"></video>
  <audio id="wakeLockAudioFallback" loop style="position:fixed;width:1px;height:1px;top:-20px;left:-20px;opacity:0.001;pointer-events:none;"></audio>

  <script>
    // Screen Wake Lock & Micro-Media Loop Fallback for older/low-end mobile browsers
    var wakeLockSentinel = null;
    var keepAliveAudio = null;
    var keepAliveVideo = null;
    var isMediaFallbackActive = false;

    function initKeepAliveElements() {
      if (!keepAliveVideo) {
        keepAliveVideo = document.getElementById('wakeLockVideoFallback');
      }
      try {
        if (keepAliveVideo && !keepAliveVideo.srcObject && !keepAliveVideo.src) {
          var canvas = document.createElement('canvas');
          canvas.width = 2;
          canvas.height = 2;
          var ctx = canvas.getContext('2d');
          if (ctx && typeof canvas.captureStream === 'function') {
            var toggle = false;
            setInterval(function() {
              toggle = !toggle;
              ctx.fillStyle = toggle ? '#000000' : '#020202';
              ctx.fillRect(0, 0, 2, 2);
            }, 1000);
            keepAliveVideo.srcObject = canvas.captureStream(1);
          }
        }
      } catch (e) {}

      if (!keepAliveAudio) {
        keepAliveAudio = document.getElementById('wakeLockAudioFallback');
        if (keepAliveAudio && !keepAliveAudio.src) {
          keepAliveAudio.src = 'data:audio/wav;base64,UklGRjIAAABXQVZFZm10IBIAAAABAAEAQB8AAEAfAAABAAgAAABmYWN0BAAAAAAAAABkYXRhAAAAAA==';
        }
      }
    }

    function activateMediaFallback() {
      initKeepAliveElements();
      isMediaFallbackActive = true;
      if (keepAliveVideo && keepAliveVideo.paused) {
        keepAliveVideo.play().catch(function() {});
      }
      if (keepAliveAudio && keepAliveAudio.paused) {
        keepAliveAudio.play().catch(function() {});
      }
    }

    async function ensureScreenAwake() {
      initKeepAliveElements();
      if ('wakeLock' in navigator && navigator.wakeLock) {
        try {
          if (!wakeLockSentinel) {
            wakeLockSentinel = await navigator.wakeLock.request('screen');
            wakeLockSentinel.addEventListener('release', function() {
              wakeLockSentinel = null;
            });
            return;
          }
        } catch (err) {
          activateMediaFallback();
        }
      } else {
        activateMediaFallback();
      }
    }

    ['touchstart', 'click', 'keydown'].forEach(function(evt) {
      window.addEventListener(evt, function() {
        ensureScreenAwake();
        if (isMediaFallbackActive && keepAliveAudio && keepAliveAudio.paused) {
          keepAliveAudio.play().catch(function() {});
        }
      }, { passive: true });
    });

    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'visible') {
        ensureScreenAwake();
      }
    });

    ensureScreenAwake();

    window.addEventListener('beforeunload', function(e) {
      if (activeXhr || activeUploadAborts.length > 0 || (uploadFileQueue && uploadFileQueue.length > 0)) {
        e.preventDefault();
        e.returnValue = '文件正在传输中，离开页面将中断传输！';
        return e.returnValue;
      }
    });

    const urlParams = new URLSearchParams(window.location.search);
    let currentPin = urlParams.get('pin') || sessionStorage.getItem('mobile_pin') || '';
    if (!currentPin) {
      currentPin = prompt('请输入电脑端显示的 4 位连接配对码：') || '';
    }
    if (currentPin) {
      sessionStorage.setItem('mobile_pin', currentPin);
    }

    let myNickname = localStorage.getItem('mobile_nickname') || ('手机_' + Math.floor(Math.random() * 899 + 100));
    document.getElementById('nicknameInput').value = myNickname;

    let myClientIp = '';
    let targetDeviceIp = '';
    let desktopInfo = null;
    let peersList = [];
    let downloadsMap = new Map();
    let activeXhr = null;
    let activeUploadAborts = [];
    let isUploadCancelled = false;
    let uploadFileQueue = [];

    const evtSource = new EventSource('/api/events?pin=' + encodeURIComponent(currentPin));
    const statusBadge = document.getElementById('connectionStatus');
    const deviceListEl = document.getElementById('deviceList');
    const downloadListEl = document.getElementById('downloadList');

    evtSource.onopen = () => {
      statusBadge.textContent = '🟢 在线';
      statusBadge.style.color = '#34d399';
      statusBadge.style.borderColor = 'rgba(52, 211, 153, 0.3)';
      saveNickname(true);
    };

    evtSource.onerror = () => {
      statusBadge.textContent = '🔴 离线';
      statusBadge.style.color = '#f87171';
      statusBadge.style.borderColor = 'rgba(248, 113, 113, 0.3)';
    };

    evtSource.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.type === 'init') {
          if (data.clientIp) myClientIp = data.clientIp;
          desktopInfo = data.desktop;
          peersList = data.peers || [];
          if (data.downloads) {
            data.downloads.forEach(item => downloadsMap.set(item.id, item));
          }
          renderDevices();
          renderDownloads();
        } else if (data.type === 'peers-update') {
          peersList = data.peers || [];
          renderDevices();
        } else if (data.type === 'new-download') {
          downloadsMap.set(data.file.id, data.file);
          renderDownloads();
          if (navigator.vibrate) navigator.vibrate(200);
        } else if (data.type === 'start-speedtest') {
          statusBadge.textContent = '⚡ 测速中...';
          statusBadge.style.color = '#38bdf8';
          statusBadge.style.borderColor = 'rgba(56, 189, 248, 0.4)';
          
          fetch('/api/speedtest?session=' + encodeURIComponent(data.sessionId) + '&pin=' + encodeURIComponent(currentPin), { cache: 'no-store' })
            .then(res => {
              const reader = res.body.getReader();
              function readChunk() {
                reader.read().then(({ done }) => {
                  if (!done) {
                    readChunk();
                  } else {
                    statusBadge.textContent = '🟢 在线';
                    statusBadge.style.color = '#34d399';
                    statusBadge.style.borderColor = 'rgba(52, 211, 153, 0.3)';
                  }
                }).catch(() => {
                  statusBadge.textContent = '🟢 在线';
                  statusBadge.style.color = '#34d399';
                });
              }
              readChunk();
            })
            .catch(() => {
              statusBadge.textContent = '🟢 在线';
              statusBadge.style.color = '#34d399';
            });
        } else if (data.type === 'transfer-cancelled') {
          isUploadCancelled = true;
          if (activeXhr) {
            activeXhr.abort();
            activeXhr = null;
          }
          activeUploadAborts.forEach(function(ctrl) {
            try { ctrl.abort(); } catch (err) {}
          });
          activeUploadAborts = [];
          uploadFileQueue = [];
          const progressCard = document.getElementById('uploadProgressCard');
          const fileNameEl = document.getElementById('uploadFileName');
          if (fileNameEl) fileNameEl.textContent = '❌ 对方已中止传输';
          setTimeout(() => { if (progressCard) progressCard.style.display = 'none'; }, 2000);
          alert('对方（电脑端）已中止本次文件传输');
        }
      } catch (err) { console.error(err); }
    };

    function saveNickname(silent = false) {
      const val = document.getElementById('nicknameInput').value.trim();
      if (!val) return;
      myNickname = val;
      localStorage.setItem('mobile_nickname', myNickname);

      fetch('/api/nickname?pin=' + encodeURIComponent(currentPin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Share-Pin': currentPin },
        body: JSON.stringify({ nickname: myNickname })
      }).then(() => {
        if (!silent) alert('名称已保存并同步给电脑！');
      }).catch(err => console.error(err));
    }

    function renderDevices() {
      deviceListEl.innerHTML = '';
      const allDevices = [];

      if (desktopInfo) {
        allDevices.push({
          name: desktopInfo.nickname + ' (电脑)',
          ip: desktopInfo.ip,
          type: 'desktop'
        });
      }

      peersList.forEach(p => {
        allDevices.push({
          name: p.name,
          ip: p.ip,
          type: p.isMobile ? 'mobile' : 'desktop'
        });
      });

      if (allDevices.length === 0) {
        deviceListEl.innerHTML = '<div style="font-size:13px; color:#64748b; text-align:center; padding:12px;">未在局域网中找到其他在线设备</div>';
        return;
      }

      allDevices.forEach(dev => {
        const isSelf = (myClientIp && dev.ip === myClientIp);
        const card = document.createElement('div');
        card.className = 'device-card';
        if (isSelf) {
          card.style.opacity = '0.75';
          card.style.cursor = 'default';
        } else {
          card.onclick = () => selectDeviceToSend(dev.ip);
        }

        const btnHtml = isSelf
          ? '<div style="background:#334155; color:#94a3b8; border:1px solid #475569; padding:4px 10px; border-radius:6px; font-size:12px;">本设备</div>'
          : '<div class="send-icon-btn">发送文件</div>';

        const displayName = isSelf ? (escapeHtml(dev.name) + ' (本设备)') : escapeHtml(dev.name);

        card.innerHTML = \`
          <div class="device-info">
            <div class="device-icon">\${dev.type === 'desktop' ? '💻' : '📱'}</div>
            <div>
              <div class="device-name">\${displayName}</div>
              <div class="device-ip">\${dev.ip}</div>
            </div>
          </div>
          \${btnHtml}
        \`;
        deviceListEl.appendChild(card);
      });
    }

    function selectDeviceToSend(ip) {
      targetDeviceIp = ip;
      document.getElementById('fileInput').click();
    }

    function renderDownloads() {
      if (downloadsMap.size === 0) {
        downloadListEl.innerHTML = '<div style="font-size:13px; color:#64748b; text-align:center; padding:12px;">暂无待下载文件</div>';
        return;
      }
      downloadListEl.innerHTML = '';
      downloadsMap.forEach(item => {
        const row = document.createElement('div');
        row.className = 'item-row';
        row.innerHTML = \`
          <div class="item-info">
            <div class="item-name">\${escapeHtml(item.name)}</div>
            <div class="item-meta">\${formatSize(item.size)} · 来自 \${escapeHtml(item.senderName || '电脑')}</div>
          </div>
          <a class="download-btn" href="/api/download/\${item.id}?pin=\${encodeURIComponent(currentPin)}" download="\${escapeHtml(item.name)}">下载</a>
        \`;
        downloadListEl.appendChild(row);
      });
    }

    async function uploadFileChunked(file, fileNameEl, percentEl, fillEl) {
      const initRes = await fetch('/api/upload/init?pin=' + encodeURIComponent(currentPin), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Share-Pin': currentPin
        },
        body: JSON.stringify({
          fileName: file.name,
          fileSize: file.size,
          senderName: myNickname,
          targetIp: targetDeviceIp
        })
      });
      if (initRes.status === 401) {
        sessionStorage.removeItem('mobile_pin');
        alert('配对授权码失效，请重新输入配对码');
        location.reload();
        return 'stop';
      }
      const initJson = await initRes.json();
      if (!initRes.ok || !initJson.success) {
        throw new Error(initJson.error || 'Init failed');
      }

      const uploadId = initJson.uploadId;
      const chunkSize = initJson.chunkSize || (4 * 1024 * 1024);
      const chunks = [];
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        chunks.push({ offset: offset, end: Math.min(offset + chunkSize, file.size) });
      }

      const startTime = Date.now();
      let completedBytes = 0;
      let nextIdx = 0;
      const CONCURRENCY = Math.min(4, chunks.length || 1);

      async function uploadChunkWithRetry(chunkMeta) {
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (isUploadCancelled) throw new Error('CANCELLED');
          const ctrl = new AbortController();
          activeUploadAborts.push(ctrl);
          try {
            const slice = file.slice(chunkMeta.offset, chunkMeta.end);
            const res = await fetch('/api/upload/chunk?id=' + encodeURIComponent(uploadId) + '&offset=' + chunkMeta.offset + '&pin=' + encodeURIComponent(currentPin), {
              method: 'PUT',
              headers: { 'X-Share-Pin': currentPin },
              body: slice,
              signal: ctrl.signal
            });
            if (res.status === 499) {
              throw new Error('REMOTE_CANCELLED');
            }
            if (!res.ok) {
              throw new Error('HTTP ' + res.status);
            }
            completedBytes += (chunkMeta.end - chunkMeta.offset);
            const pct = Math.min(99, Math.round((completedBytes / file.size) * 100));
            const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
            const mbps = (completedBytes / 1024 / 1024) / elapsedSec;
            percentEl.textContent = pct + '% · ' + mbps.toFixed(1) + ' MB/s';
            fillEl.style.width = pct + '%';
            return;
          } catch (err) {
            lastErr = err;
            if (isUploadCancelled || (err && (err.name === 'AbortError' || err.message === 'REMOTE_CANCELLED' || err.message === 'CANCELLED'))) {
              throw err;
            }
          } finally {
            const idx = activeUploadAborts.indexOf(ctrl);
            if (idx !== -1) activeUploadAborts.splice(idx, 1);
          }
        }
        throw lastErr || new Error('Chunk upload failed');
      }

      const workers = [];
      for (let w = 0; w < CONCURRENCY; w++) {
        workers.push((async function() {
          while (nextIdx < chunks.length && !isUploadCancelled) {
            const current = chunks[nextIdx++];
            await uploadChunkWithRetry(current);
          }
        })());
      }
      await Promise.all(workers);
      if (isUploadCancelled) return 'cancelled';

      const completeRes = await fetch('/api/upload/complete?id=' + encodeURIComponent(uploadId) + '&pin=' + encodeURIComponent(currentPin), {
        method: 'POST',
        headers: { 'X-Share-Pin': currentPin }
      });
      if (completeRes.status === 499) return 'cancelled';
      if (!completeRes.ok) throw new Error('Complete failed');
      percentEl.textContent = '100%';
      fillEl.style.width = '100%';
      return 'ok';
    }

    function uploadFiles(files) {
      if (!files || files.length === 0) return;
      ensureScreenAwake();
      isUploadCancelled = false;
      const progressCard = document.getElementById('uploadProgressCard');
      const fileNameEl = document.getElementById('uploadFileName');
      const percentEl = document.getElementById('uploadPercent');
      const fillEl = document.getElementById('progressFill');

      progressCard.style.display = 'block';

      uploadFileQueue = Array.from(files);
      async function processNext() {
        if (isUploadCancelled) return;
        if (uploadFileQueue.length === 0) {
          fileNameEl.textContent = '✅ 全部发送完成！';
          percentEl.textContent = '100%';
          fillEl.style.width = '100%';
          activeXhr = null;
          setTimeout(() => { progressCard.style.display = 'none'; }, 2500);
          return;
        }
        const file = uploadFileQueue.shift();
        fileNameEl.textContent = file.name;
        percentEl.textContent = '0%';
        fillEl.style.width = '0%';

        // Use 4-way concurrent chunked upload for files >= 8MB
        if (file.size >= 8 * 1024 * 1024) {
          try {
            const status = await uploadFileChunked(file, fileNameEl, percentEl, fillEl);
            if (status === 'ok') {
              processNext();
            } else if (status === 'cancelled') {
              uploadFileQueue = [];
              fileNameEl.textContent = '❌ 对方已中止传输';
              setTimeout(() => { progressCard.style.display = 'none'; }, 2000);
            }
          } catch (err) {
            if (isUploadCancelled || (err && err.message === 'REMOTE_CANCELLED')) {
              uploadFileQueue = [];
              fileNameEl.textContent = '❌ 对方已中止传输';
              setTimeout(() => { progressCard.style.display = 'none'; }, 2000);
              return;
            }
            alert('上传失败: ' + file.name);
            progressCard.style.display = 'none';
          }
          return;
        }

        const xhr = new XMLHttpRequest();
        activeXhr = xhr;
        xhr.open('POST', '/api/upload', true);
        xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
        xhr.setRequestHeader('X-Sender-Name', encodeURIComponent(myNickname));
        xhr.setRequestHeader('X-Target-Ip', targetDeviceIp);
        xhr.setRequestHeader('X-File-Size', file.size.toString());
        xhr.setRequestHeader('X-Share-Pin', currentPin);

        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            const percent = Math.round((e.loaded / e.total) * 100);
            percentEl.textContent = percent + '%';
            fillEl.style.width = percent + '%';
          }
        };

        xhr.onload = () => {
          if (xhr.status === 200) {
            processNext();
          } else if (xhr.status === 499) {
            uploadFileQueue = [];
            activeXhr = null;
            fileNameEl.textContent = '❌ 对方已中止传输';
            setTimeout(() => { progressCard.style.display = 'none'; }, 2000);
            alert('对方（电脑端）已中止本次文件传输');
          } else if (xhr.status === 401) {
            sessionStorage.removeItem('mobile_pin');
            alert('配对授权码失效，请重新输入配对码');
            location.reload();
          } else {
            alert('上传失败: ' + file.name);
            progressCard.style.display = 'none';
          }
        };
        xhr.onerror = () => {
          if (activeXhr !== xhr) return;
          alert('网络传输中断: ' + file.name);
          progressCard.style.display = 'none';
        };

        xhr.send(file);
      }
      processNext();
    }

    function formatSize(bytes) {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
    }

    function escapeHtml(str) {
      return str.replace(/[&<>"']/g, function(m) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m];
      });
    }

    async function runUploadSpeedTest() {
      const el = document.getElementById('speedResult');
      el.style.display = 'block';
      el.innerHTML = '⚡ 正在上传测速中...';
      const dataSize = 25 * 1024 * 1024; // 25MB
      const data = new Blob([new Uint8Array(dataSize)]);
      const startTime = Date.now();
      try {
        await fetch('/api/speedtest?pin=' + encodeURIComponent(currentPin), { 
          method: 'POST', 
          headers: { 'X-Share-Pin': currentPin },
          body: data 
        });
        const duration = (Date.now() - startTime) / 1000 || 0.1;
        const speed = (dataSize / 1024 / 1024) / duration;
        el.innerHTML = '📤 上传速度：<strong>' + speed.toFixed(1) + ' MB/s</strong> (约 ' + (speed * 8).toFixed(0) + ' Mbps)';
      } catch (e) {
        el.innerHTML = '❌ 测速失败，请检查网络';
      }
    }

    async function runDownloadSpeedTest() {
      const el = document.getElementById('speedResult');
      el.style.display = 'block';
      el.innerHTML = '⚡ 正在下载测速中...';
      const startTime = Date.now();
      let loaded = 0;
      try {
        const res = await fetch('/api/speedtest?pin=' + encodeURIComponent(currentPin), {
          headers: { 'X-Share-Pin': currentPin }
        });
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          loaded += value.length;
        }
        const duration = (Date.now() - startTime) / 1000 || 0.1;
        const speed = (loaded / 1024 / 1024) / duration;
        el.innerHTML = '📥 下载速度：<strong>' + speed.toFixed(1) + ' MB/s</strong> (约 ' + (speed * 8).toFixed(0) + ' Mbps)';
      } catch (e) {
        el.innerHTML = '❌ 测速失败，请检查网络';
      }
    }
  </script>
</body>
</html>`
  }
}

export const webServer = new WebServerManager()
