import { execFile } from 'child_process'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'
import { shell } from 'electron'

const execFileAsync = promisify(execFile)

export interface WifiInfo {
  isWlan: boolean
  profileName: string
  rxMbps: number
  txMbps: number
  signalBars: number
  channel?: number
  band: '5GHz' | '2.4GHz' | 'unknown'
  radioType?: string
  locationRestricted?: boolean
}

export interface HotspotStatus {
  operationalState: 'On' | 'Off' | 'InTransition' | 'Unknown'
  isRunning: boolean
  ssid: string
  password: string
  band: string
  band5gSupported: boolean
  clientCount: number
  maxClients: number
  hostIp: string
  hasInternetProfile: boolean
  error?: string
}

export interface HotspotStartResult {
  success: boolean
  status?: HotspotStatus
  warning?: string
  error?: string
  canOpenSystemSettings?: boolean
}

export interface HotspotConnectResult {
  success: boolean
  localIp?: string
  previousProfile?: string
  rolledBack?: boolean
  error?: string
}

export interface FirewallStatus {
  allowed: boolean
  ruleName: string
}

export interface HotspotInvitePayload {
  inviteId: string
  senderName: string
  senderIp: string
  ssid: string
  password: string
  hostIp: string
  band: string
  token: string
}

export interface HotspotClientState {
  isClientOnHotspot: boolean
  previousWifiProfile: string
  connectedHotspotSsid: string
}

const FIREWALL_RULE_NAME = 'LAN-Transfer-Hotspot'
const FIREWALL_MDNS_RULE_NAME = 'LAN-Transfer-Hotspot-mDNS'

const WINRT_AWAIT_HELPERS = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function AwaitOp($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  if (-not $netTask.Wait(25000)) {
    throw 'WinRT operation timed out (25s)'
  }
  if ($netTask.IsFaulted -and $netTask.Exception) {
    $inner = $netTask.Exception.InnerException
    if ($inner) { throw $inner.Message }
    throw $netTask.Exception.Message
  }
  $netTask.Result
}
$asTaskAction = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'
})[0]
function AwaitAction($WinRtTask) {
  $netTask = $asTaskAction.Invoke($null, @($WinRtTask))
  if (-not $netTask.Wait(25000)) {
    throw 'WinRT action timed out (25s)'
  }
  if ($netTask.IsFaulted -and $netTask.Exception) {
    $inner = $netTask.Exception.InnerException
    if ($inner) { throw $inner.Message }
    throw $netTask.Exception.Message
  }
}
`

const PS_SELECT_BEST_PROFILE = `
[Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime] | Out-Null
$virtualPattern = '(?i)(Mihomo|Clash|vEthernet|WSL|Hyper-V|VMware|VirtualBox|Tailscale|WireGuard|ZeroTier|TAP|TUN|Sing-box|Bluetooth|蓝牙)'
$noneLevel = [Windows.Networking.Connectivity.NetworkConnectivityLevel]::None
$allProfiles = [Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles()
$p = $null
foreach ($cand in $allProfiles) {
  if ($cand.IsWlanConnectionProfile -and $cand.GetNetworkConnectivityLevel() -ne $noneLevel -and ($cand.ProfileName -notmatch $virtualPattern)) {
    $p = $cand
    break
  }
}
if (-not $p) {
  $inet = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
  if ($inet -and ($inet.ProfileName -notmatch $virtualPattern)) {
    $p = $inet
  }
}
if (-not $p) {
  foreach ($cand in $allProfiles) {
    if ($cand.GetNetworkConnectivityLevel() -ne $noneLevel -and ($cand.ProfileName -notmatch $virtualPattern)) {
      $p = $cand
      break
    }
  }
}
if (-not $p) {
  $p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
}
`

function extractPowerShellError(err: any): string {
  if (err?.killed || err?.signal === 'SIGTERM') {
    return '操作超时，请确认未开启代理 TUN 接管或点击下方按钮在系统设置中手动开启热点'
  }
  const stderr: string = typeof err?.stderr === 'string' ? err.stderr : ''
  if (stderr) {
    const errorMatches = Array.from(stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g), (m) => m[1])
    let clean = errorMatches.length > 0 ? errorMatches.join(' ') : stderr
    clean = clean
      .replace(/^#<\s*CLIXML[\s\S]*?<Objs[^>]*>/i, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/_x000D__x000A_/g, ' ')
      .replace(/_x000[A-F0-9]_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (clean) {
      return clean.slice(0, 240)
    }
  }
  const msg = typeof err?.message === 'string' ? err.message : ''
  if (msg && !msg.includes('-EncodedCommand')) {
    return msg.slice(0, 240)
  }
  return 'Windows 移动热点服务调用失败，请检查无线网卡状态或打开系统设置手动开启'
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapePsSingleQuote(str: string): string {
  return str.replace(/'/g, "''")
}

function generateEphemeralPassword(length = 8): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = crypto.randomBytes(length)
  let out = ''
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length]
  }
  return out
}

function getHotspotHostIpFromInterfaces(): string | null {
  const interfaces = os.networkInterfaces()
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && iface.address === '192.168.137.1') {
        return iface.address
      }
    }
  }
  return null
}

function getHotspotClientIpFromInterfaces(): string | null {
  const interfaces = os.networkInterfaces()
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      if (
        iface.family === 'IPv4' &&
        !iface.internal &&
        /^192\.168\.137\.(?!1$)\d+$/.test(iface.address)
      ) {
        return iface.address
      }
    }
  }
  return null
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class HotspotManager {
  private previousWifiProfile = ''
  private temporaryProfileName = ''
  private connectedHotspotSsid = ''
  private isClientOnHotspot = false

  private async runPowerShellJson<T>(script: string, timeoutMs = 15000): Promise<T> {
    if (process.platform !== 'win32') {
      throw new Error('Windows Hotspot is only supported on Windows')
    }
    const wrapped = `$ErrorActionPreference = 'Stop'\n${script}`
    const encoded = Buffer.from(wrapped, 'utf16le').toString('base64')
    let stdout = ''
    try {
      const res = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        { timeout: timeoutMs, windowsHide: true }
      )
      stdout = res.stdout
    } catch (err: any) {
      throw new Error(extractPowerShellError(err))
    }
    const trimmed = stdout.trim()
    if (!trimmed) {
      throw new Error('Empty PowerShell output')
    }
    const lastLine = trimmed.split(/\r?\n/).pop()?.trim() || trimmed
    const jsonText = Buffer.from(lastLine, 'base64').toString('utf8')
    return JSON.parse(jsonText) as T
  }

  public async getWifiInfo(): Promise<WifiInfo> {
    const fallback: WifiInfo = {
      isWlan: false,
      profileName: '',
      rxMbps: 0,
      txMbps: 0,
      signalBars: 0,
      band: 'unknown'
    }

    if (process.platform !== 'win32') {
      return fallback
    }

    let profileName = ''
    let isWlan = false
    let rxMbps = 0
    let txMbps = 0
    let signalBars = 0

    try {
      const winrtData = await this.runPowerShellJson<{
        hasProfile: boolean
        profileName?: string
        isWlan?: boolean
        rxMbps?: number
        txMbps?: number
        signalBars?: number
      }>(`
        ${PS_SELECT_BEST_PROFILE}
        if ($p) {
          $bars = 0
          try { $bars = [int]$p.GetSignalBars() } catch {}
          $rx = 0
          $tx = 0
          try {
            $rx = [math]::Round($p.NetworkAdapter.InboundMaxBitsPerSecond / 1000000)
            $tx = [math]::Round($p.NetworkAdapter.OutboundMaxBitsPerSecond / 1000000)
          } catch {}
          $out = @{
            hasProfile = $true
            profileName = [string]$p.ProfileName
            isWlan = [bool]$p.IsWlanConnectionProfile
            signalBars = $bars
            rxMbps = $rx
            txMbps = $tx
          }
        } else {
          $out = @{ hasProfile = $false }
        }
        $json = $out | ConvertTo-Json -Compress
        [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
      `)
      if (winrtData.hasProfile) {
        profileName = winrtData.profileName || ''
        isWlan = Boolean(winrtData.isWlan)
        rxMbps = winrtData.rxMbps || 0
        txMbps = winrtData.txMbps || 0
        signalBars = winrtData.signalBars || 0
      }
    } catch {
      // Ignore WinRT query errors and fall through to netsh
    }

    let channel: number | undefined
    let radioType: string | undefined
    let locationRestricted = false
    let band: '5GHz' | '2.4GHz' | 'unknown' = 'unknown'

    try {
      const { stdout } = await execFileAsync('netsh', ['wlan', 'show', 'interfaces'], {
        timeout: 5000,
        windowsHide: true
      })
      const output = stdout || ''
      if (
        output.includes('error 5') ||
        output.toLowerCase().includes('location permission') ||
        output.includes('位置权限')
      ) {
        locationRestricted = true
      } else {
        const channelMatch = output.match(/(?:Channel|信道)\s*:\s*(\d+)/i)
        if (channelMatch) {
          channel = parseInt(channelMatch[1], 10)
          if (channel >= 36) {
            band = '5GHz'
          } else if (channel >= 1 && channel <= 14) {
            band = '2.4GHz'
          }
        }
        const radioMatch = output.match(/(?:Radio type|无线电类型)\s*:\s*(.+)/i)
        if (radioMatch) {
          radioType = radioMatch[1].trim()
        }
        if (!profileName) {
          const ssidMatch = output.match(/^\s*SSID\s*:\s*(.+)$/im)
          if (ssidMatch) {
            profileName = ssidMatch[1].trim()
            isWlan = true
          }
        }
      }
    } catch (err: any) {
      const msg = `${err?.stdout || ''} ${err?.stderr || ''} ${err?.message || ''}`
      if (
        msg.includes('error 5') ||
        msg.toLowerCase().includes('location permission') ||
        msg.includes('位置权限')
      ) {
        locationRestricted = true
      }
    }

    if (band === 'unknown') {
      if (rxMbps >= 400 || txMbps >= 400 || /5g/i.test(profileName)) {
        band = '5GHz'
      }
    }

    return {
      isWlan,
      profileName,
      rxMbps,
      txMbps,
      signalBars,
      channel,
      band,
      radioType,
      locationRestricted
    }
  }

  public async getHotspotStatus(): Promise<HotspotStatus> {
    const empty: HotspotStatus = {
      operationalState: 'Unknown',
      isRunning: false,
      ssid: '',
      password: '',
      band: 'Unknown',
      band5gSupported: false,
      clientCount: 0,
      maxClients: 8,
      hostIp: getHotspotHostIpFromInterfaces() || '192.168.137.1',
      hasInternetProfile: false
    }

    if (process.platform !== 'win32') {
      return { ...empty, error: 'Only supported on Windows' }
    }

    try {
      const data = await this.runPowerShellJson<{
        hasInternetProfile: boolean
        state?: string
        ssid?: string
        password?: string
        band?: string
        band5gSupported?: boolean
        clientCount?: number
        maxClients?: number
      }>(`
        ${PS_SELECT_BEST_PROFILE}
        [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        [Windows.Networking.NetworkOperators.TetheringWiFiBand,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        if (-not $p) {
          $out = @{ hasInternetProfile = $false }
        } else {
          $tm = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)
          $cfg = $tm.GetCurrentAccessPointConfiguration()
          $band5g = $false
          try {
            $band5g = [bool]$cfg.IsBandSupported([Windows.Networking.NetworkOperators.TetheringWiFiBand]::FiveGigahertz)
          } catch {}
          $out = @{
            hasInternetProfile = $true
            state = [string]$tm.TetheringOperationalState
            ssid = [string]$cfg.Ssid
            password = [string]$cfg.Passphrase
            band = [string]$cfg.Band
            band5gSupported = $band5g
            clientCount = [int]$tm.ClientCount
            maxClients = [int]$tm.MaxClientCount
          }
        }
        $json = $out | ConvertTo-Json -Compress
        [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
      `)

      if (!data.hasInternetProfile) {
        return empty
      }

      const state = (data.state || 'Unknown') as HotspotStatus['operationalState']
      const isRunning = state === 'On'
      const hostIp = getHotspotHostIpFromInterfaces() || '192.168.137.1'

      return {
        operationalState: state,
        isRunning,
        ssid: data.ssid || '',
        password: data.password || '',
        band: data.band || 'Unknown',
        band5gSupported: Boolean(data.band5gSupported),
        clientCount: data.clientCount || 0,
        maxClients: data.maxClients || 8,
        hostIp,
        hasInternetProfile: true
      }
    } catch (err: any) {
      return {
        ...empty,
        error: err?.message || 'Failed to query Windows Mobile Hotspot'
      }
    }
  }

  public async startHotspot(options?: { useEphemeralPassword?: boolean }): Promise<HotspotStartResult> {
    if (process.platform !== 'win32') {
      return { success: false, error: 'Windows Hotspot is only supported on Windows' }
    }

    const warnings: string[] = []
    const wifi = await this.getWifiInfo()
    if (wifi.isWlan && wifi.band === '2.4GHz') {
      warnings.push('当前电脑连接在 2.4GHz Wi-Fi，建议先切换至 5GHz 以获得最高速度')
    }

    const ephemeralPass = options?.useEphemeralPassword ? generateEphemeralPassword(8) : ''

    try {
      const result = await this.runPowerShellJson<{
        hasInternetProfile: boolean
        capability?: string
        startStatus?: string
        errorMessage?: string
        bandConfigError?: string
        finalBand?: string
      }>(
        `
        ${WINRT_AWAIT_HELPERS}
        ${PS_SELECT_BEST_PROFILE}
        [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        [Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        [Windows.Networking.NetworkOperators.TetheringWiFiBand,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        if (-not $p) {
          $out = @{ hasInternetProfile = $false; startStatus = 'NoInternetProfile' }
        } else {
          $cap = [string]([Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::GetTetheringCapabilityFromConnectionProfile($p))
          if ($cap -ne 'Enabled') {
            $out = @{
              hasInternetProfile = $true
              capability = $cap
              startStatus = 'DisabledByCapability'
              errorMessage = ('当前网络适配器暂不支持直接开启热点 (' + $cap + ')')
            }
          } else {
            $tm = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)
            $cfg = $tm.GetCurrentAccessPointConfiguration()
            $bandConfigErr = ''
            $needConfig = $false
            $ephemeralPass = '${escapePsSingleQuote(ephemeralPass)}'
            if ($ephemeralPass -ne '') {
              $cfg.Passphrase = $ephemeralPass
              $needConfig = $true
            }
            try {
              if ($cfg.IsBandSupported([Windows.Networking.NetworkOperators.TetheringWiFiBand]::FiveGigahertz)) {
                if ([string]$cfg.Band -ne 'FiveGigahertz') {
                  $cfg.Band = [Windows.Networking.NetworkOperators.TetheringWiFiBand]::FiveGigahertz
                  $needConfig = $true
                }
              }
            } catch {
              $bandConfigErr = $_.Exception.Message
            }
            if ($needConfig) {
              try {
                AwaitAction ($tm.ConfigureAccessPointAsync($cfg))
              } catch {
                $bandConfigErr = $_.Exception.Message
                if ($ephemeralPass -ne '') {
                  try {
                    $cfg2 = $tm.GetCurrentAccessPointConfiguration()
                    $cfg2.Passphrase = $ephemeralPass
                    AwaitAction ($tm.ConfigureAccessPointAsync($cfg2))
                  } catch {}
                }
              }
            }
            $startStatus = ''
            $errMsg = ''
            if ([string]$tm.TetheringOperationalState -eq 'On') {
              $startStatus = 'Success'
            } else {
              try {
                $opRes = AwaitOp ($tm.StartTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
                $startStatus = [string]$opRes.Status
                $errMsg = [string]$opRes.AdditionalErrorMessage
              } catch {
                $startStatus = 'Exception'
                if ($_.Exception.InnerException) {
                  $errMsg = $_.Exception.InnerException.Message
                } else {
                  $errMsg = $_.Exception.Message
                }
              }
            }
            $finalBand = ''
            try {
              $finalCfg = $tm.GetCurrentAccessPointConfiguration()
              $finalBand = [string]$finalCfg.Band
            } catch {}
            $out = @{
              hasInternetProfile = $true
              capability = $cap
              startStatus = $startStatus
              errorMessage = $errMsg
              bandConfigError = $bandConfigErr
              finalBand = $finalBand
            }
          }
        }
        $json = $out | ConvertTo-Json -Compress
        [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
      `,
        35000
      )

      if (!result.hasInternetProfile) {
        return {
          success: false,
          error: '未检测到可用网络连接，Windows 移动热点需要先连接网络才能启动',
          canOpenSystemSettings: true
        }
      }

      if (result.startStatus !== 'Success') {
        return {
          success: false,
          error: result.errorMessage || `启动热点失败 (${result.startStatus})`,
          canOpenSystemSettings: true
        }
      }

      if (result.bandConfigError) {
        warnings.push(`未能锁定 5GHz 频段，系统已自动回退 (${result.bandConfigError})`)
      }

      // Poll up to 4s for 192.168.137.1 adapter to initialize
      for (let i = 0; i < 8; i++) {
        if (getHotspotHostIpFromInterfaces()) break
        await delay(500)
      }

      const status = await this.getHotspotStatus()
      if (status.band && status.band.toLowerCase().includes('twopointfour')) {
        warnings.push('系统当前热点频段仍为 2.4GHz，请打开系统热点设置手动切换为 5GHz')
      }

      return {
        success: true,
        status,
        warning: warnings.length > 0 ? warnings.join('；') : undefined,
        canOpenSystemSettings: warnings.length > 0
      }
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || '启动 5GHz 热点失败',
        canOpenSystemSettings: true
      }
    }
  }

  public async stopHotspot(): Promise<{ success: boolean; error?: string }> {
    if (process.platform !== 'win32') {
      return { success: false, error: 'Only supported on Windows' }
    }
    try {
      const res = await this.runPowerShellJson<{ status: string; errorMessage?: string }>(
        `
        ${WINRT_AWAIT_HELPERS}
        ${PS_SELECT_BEST_PROFILE}
        [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        [Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime] | Out-Null
        if (-not $p) {
          $out = @{ status = 'Success' }
        } else {
          $tm = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)
          if ([string]$tm.TetheringOperationalState -eq 'Off') {
            $out = @{ status = 'Success' }
          } else {
            try {
              $opRes = AwaitOp ($tm.StopTetheringAsync()) ([Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult])
              $out = @{ status = [string]$opRes.Status; errorMessage = [string]$opRes.AdditionalErrorMessage }
            } catch {
              $errMsg = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }
              $out = @{ status = 'Exception'; errorMessage = $errMsg }
            }
          }
        }
        $json = $out | ConvertTo-Json -Compress
        [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($json))
      `,
        30000
      )
      return {
        success: res.status === 'Success',
        error: res.status === 'Success' ? undefined : res.errorMessage || res.status
      }
    } catch (err: any) {
      return { success: false, error: err?.message || '关闭热点失败' }
    }
  }

  public async connectToHotspot(ssid: string, password: string): Promise<HotspotConnectResult> {
    if (process.platform !== 'win32') {
      return { success: false, error: 'Only supported on Windows' }
    }

    const currentClientHotspotIp = getHotspotClientIpFromInterfaces()
    if (!currentClientHotspotIp) {
      const wifi = await this.getWifiInfo()
      if (wifi.profileName) {
        this.previousWifiProfile = wifi.profileName
      }
    }

    const ssidHex = Buffer.from(ssid, 'utf8').toString('hex').toUpperCase()
    const xml = `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>${escapeXml(ssid)}</name>
  <SSIDConfig>
    <SSID>
      <hex>${ssidHex}</hex>
      <name>${escapeXml(ssid)}</name>
    </SSID>
  </SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>manual</connectionMode>
  <MSM>
    <security>
      <authEncryption>
        <authentication>WPA2PSK</authentication>
        <encryption>AES</encryption>
        <useOneX>false</useOneX>
      </authEncryption>
      <sharedKey>
        <keyType>passPhrase</keyType>
        <protected>false</protected>
        <keyMaterial>${escapeXml(password)}</keyMaterial>
      </sharedKey>
    </security>
  </MSM>
</WLANProfile>`

    const tempXmlPath = path.join(os.tmpdir(), `lan_transfer_hotspot_${Date.now()}.xml`)

    try {
      fs.writeFileSync(tempXmlPath, xml, 'utf8')
      await execFileAsync('netsh', ['wlan', 'add', 'profile', `filename=${tempXmlPath}`, 'user=current'], {
        timeout: 8000,
        windowsHide: true
      })
      this.temporaryProfileName = ssid
    } catch (err: any) {
      return {
        success: false,
        previousProfile: this.previousWifiProfile,
        error: err?.message || '写入临时热点配置文件失败'
      }
    } finally {
      try {
        if (fs.existsSync(tempXmlPath)) fs.unlinkSync(tempXmlPath)
      } catch {
        // ignore cleanup error
      }
    }

    try {
      await execFileAsync('netsh', ['wlan', 'connect', `name=${ssid}`, `ssid=${ssid}`], {
        timeout: 8000,
        windowsHide: true
      })

      for (let i = 0; i < 30; i++) {
        await delay(500)
        const ip = getHotspotClientIpFromInterfaces()
        if (ip) {
          this.isClientOnHotspot = true
          this.connectedHotspotSsid = ssid
          return {
            success: true,
            localIp: ip,
            previousProfile: this.previousWifiProfile
          }
        }
      }

      // Timeout: roll back to original Wi-Fi so user is not left disconnected
      await this.restorePreviousWifi()
      return {
        success: false,
        rolledBack: true,
        previousProfile: this.previousWifiProfile,
        error: '连接热点获取 192.168.137.x IP 超时 (15s)，已自动切回原 Wi-Fi'
      }
    } catch (err: any) {
      await this.restorePreviousWifi()
      return {
        success: false,
        rolledBack: true,
        previousProfile: this.previousWifiProfile,
        error: err?.message || '连接热点失败，已自动切回原 Wi-Fi'
      }
    }
  }

  public async restorePreviousWifi(): Promise<{ success: boolean; restoredProfile?: string; error?: string }> {
    const prev = this.previousWifiProfile
    const temp = this.temporaryProfileName

    try {
      if (prev && prev !== temp) {
        await execFileAsync('netsh', ['wlan', 'connect', `name=${prev}`], {
          timeout: 8000,
          windowsHide: true
        })
      }
    } catch (err: any) {
      return {
        success: false,
        restoredProfile: prev,
        error: err?.message || '切回原 Wi-Fi 失败'
      }
    } finally {
      if (temp && temp !== prev) {
        try {
          await execFileAsync('netsh', ['wlan', 'delete', 'profile', `name=${temp}`], {
            timeout: 5000,
            windowsHide: true
          })
        } catch {
          // ignore
        }
      }
      this.isClientOnHotspot = false
      this.temporaryProfileName = ''
      this.connectedHotspotSsid = ''
    }

    return {
      success: true,
      restoredProfile: prev
    }
  }

  public getClientState(): HotspotClientState {
    const onHotspotIp = Boolean(getHotspotClientIpFromInterfaces())
    return {
      isClientOnHotspot: this.isClientOnHotspot || onHotspotIp,
      previousWifiProfile: this.previousWifiProfile,
      connectedHotspotSsid: this.connectedHotspotSsid
    }
  }

  public async checkFirewallRule(): Promise<FirewallStatus> {
    if (process.platform !== 'win32') {
      return { allowed: true, ruleName: FIREWALL_RULE_NAME }
    }
    try {
      await execFileAsync('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${FIREWALL_RULE_NAME}`], {
        timeout: 5000,
        windowsHide: true
      })
      return { allowed: true, ruleName: FIREWALL_RULE_NAME }
    } catch {
      return { allowed: false, ruleName: FIREWALL_RULE_NAME }
    }
  }

  public async allowHotspotFirewall(): Promise<{ success: boolean; allowed: boolean; error?: string }> {
    if (process.platform !== 'win32') {
      return { success: true, allowed: true }
    }

    const innerCommands = [
      `netsh advfirewall firewall delete rule name="${FIREWALL_RULE_NAME}" | Out-Null`,
      `netsh advfirewall firewall delete rule name="${FIREWALL_MDNS_RULE_NAME}" | Out-Null`,
      `netsh advfirewall firewall add rule name="${FIREWALL_RULE_NAME}" dir=in action=allow protocol=TCP localport=12138,12139 profile=private,public | Out-Null`,
      `netsh advfirewall firewall add rule name="${FIREWALL_MDNS_RULE_NAME}" dir=in action=allow protocol=UDP localport=5353 profile=private,public | Out-Null`
    ].join('; ')

    const innerEncoded = Buffer.from(innerCommands, 'utf16le').toString('base64')
    const launcher = `$p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${innerEncoded}') -Verb RunAs -Wait -PassThru -WindowStyle Hidden; if ($p.ExitCode -ne 0) { exit $p.ExitCode }`
    const launcherEncoded = Buffer.from(launcher, 'utf16le').toString('base64')

    try {
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', launcherEncoded],
        { timeout: 30000, windowsHide: true }
      )
      const status = await this.checkFirewallRule()
      return { success: status.allowed, allowed: status.allowed }
    } catch (err: any) {
      const status = await this.checkFirewallRule()
      return {
        success: status.allowed,
        allowed: status.allowed,
        error: err?.message || '未获取管理员权限，无法添加防火墙放行规则'
      }
    }
  }

  public async openHotspotSettings(): Promise<boolean> {
    if (process.platform !== 'win32') return false
    try {
      await shell.openExternal('ms-settings:network-mobilehotspot')
      return true
    } catch {
      return false
    }
  }

  public async getHotspotArpPeers(): Promise<string[]> {
    if (process.platform !== 'win32') return []
    try {
      const { stdout } = await execFileAsync('arp', ['-a'], {
        timeout: 4000,
        windowsHide: true
      })
      const ips = new Set<string>()
      const regex = /192\.168\.137\.(\d+)/g
      let match: RegExpExecArray | null
      while ((match = regex.exec(stdout)) !== null) {
        const lastOctet = parseInt(match[1], 10)
        if (lastOctet > 1 && lastOctet < 255) {
          ips.add(`192.168.137.${lastOctet}`)
        }
      }
      return Array.from(ips)
    } catch {
      return []
    }
  }
}

export const hotspotManager = new HotspotManager()
