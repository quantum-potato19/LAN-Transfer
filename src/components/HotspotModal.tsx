import { useEffect, useState, useRef } from 'react'
import QRCode from 'qrcode'
import { X, Wifi, Zap, Copy, Check, ShieldCheck, ShieldAlert, ExternalLink, RotateCcw, Eye, EyeOff } from 'lucide-react'
import { Language, t } from '../locales/i18n'

interface WifiInfo {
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

interface HotspotClientState {
  isClientOnHotspot: boolean
  previousWifiProfile: string
  connectedHotspotSsid: string
}

interface HotspotStatus {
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
  clientState?: HotspotClientState
}

interface HotspotModalProps {
  isOpen: boolean
  onClose: () => void
  theme?: 'dark' | 'light'
  language?: Language
  onStateUpdated?: () => void
  initialError?: string
  initialWarning?: string
  initialCanOpenSettings?: boolean
}

function escapeWifiQrField(val: string): string {
  return val.replace(/([\\;,":])/g, '\\$1')
}

export function HotspotModal({
  isOpen,
  onClose,
  theme = 'dark',
  language = 'en',
  onStateUpdated,
  initialError = '',
  initialWarning = '',
  initialCanOpenSettings = false
}: HotspotModalProps) {
  const [wifiInfo, setWifiInfo] = useState<WifiInfo | null>(null)
  const [hotspotStatus, setHotspotStatus] = useState<HotspotStatus | null>(null)
  const [firewallAllowed, setFirewallAllowed] = useState<boolean>(true)
  const [useEphemeralPassword, setUseEphemeralPassword] = useState<boolean>(false)
  const [isBusy, setIsBusy] = useState<boolean>(false)
  const [isFirewallBusy, setIsFirewallBusy] = useState<boolean>(false)
  const [warningMsg, setWarningMsg] = useState<string>('')
  const [errorMsg, setErrorMsg] = useState<string>('')
  const [showSystemSettingsHint, setShowSystemSettingsHint] = useState<boolean>(false)
  const [showPassword, setShowPassword] = useState<boolean>(false)
  const [copiedPass, setCopiedPass] = useState<boolean>(false)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  const refreshAll = async () => {
    if (!window.electronAPI) return
    try {
      const [wifi, status, fw] = await Promise.all([
        window.electronAPI.getWifiInfo(),
        window.electronAPI.getHotspotStatus(),
        window.electronAPI.checkFirewallRule()
      ])
      setWifiInfo(wifi)
      setHotspotStatus(status)
      setFirewallAllowed(Boolean(fw?.allowed))
    } catch (e) {
      console.error('Failed to refresh hotspot modal state:', e)
    }
  }

  useEffect(() => {
    if (isOpen) {
      setErrorMsg(initialError)
      setWarningMsg(initialWarning)
      setShowSystemSettingsHint(initialCanOpenSettings)
      refreshAll()
    }
  }, [isOpen, initialError, initialWarning, initialCanOpenSettings])

  useEffect(() => {
    if (isOpen && hotspotStatus?.isRunning && hotspotStatus.ssid && canvasRef.current) {
      const qrPayload = `WIFI:T:WPA;S:${escapeWifiQrField(hotspotStatus.ssid)};P:${escapeWifiQrField(hotspotStatus.password)};;`
      QRCode.toCanvas(canvasRef.current, qrPayload, {
        width: 148,
        margin: 2,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      }).catch((err) => console.error('Hotspot QR error:', err))
    }
  }, [isOpen, hotspotStatus])

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, onClose])

  if (!isOpen) return null

  const isLight = theme === 'light'

  const handleToggleHotspot = async () => {
    if (!window.electronAPI || isBusy) return
    setIsBusy(true)
    setErrorMsg('')
    setWarningMsg('')
    setShowSystemSettingsHint(false)
    try {
      if (hotspotStatus?.isRunning) {
        const res = await window.electronAPI.stopHotspot()
        if (!res.success && res.error) {
          setErrorMsg(res.error)
        }
      } else {
        const res = await window.electronAPI.startHotspot({ useEphemeralPassword })
        if (!res.success) {
          setErrorMsg(res.error || 'Failed to start 5GHz hotspot')
          setShowSystemSettingsHint(Boolean(res.canOpenSystemSettings))
        } else {
          if (res.warning) {
            setWarningMsg(res.warning)
          }
          setShowSystemSettingsHint(Boolean(res.canOpenSystemSettings))
        }
      }
      await refreshAll()
      onStateUpdated?.()
    } finally {
      setIsBusy(false)
    }
  }

  const handleRestoreWifi = async () => {
    if (!window.electronAPI || isBusy) return
    setIsBusy(true)
    setErrorMsg('')
    try {
      const res = await window.electronAPI.restorePreviousWifi()
      if (!res.success && res.error) {
        setErrorMsg(res.error)
      }
      await refreshAll()
      onStateUpdated?.()
    } finally {
      setIsBusy(false)
    }
  }

  const handleAllowFirewall = async () => {
    if (!window.electronAPI || isFirewallBusy) return
    setIsFirewallBusy(true)
    setErrorMsg('')
    try {
      const res = await window.electronAPI.allowHotspotFirewall()
      setFirewallAllowed(Boolean(res.allowed))
      if (!res.success && res.error) {
        setErrorMsg(res.error)
      }
    } finally {
      setIsFirewallBusy(false)
    }
  }

  const handleCopyPassword = () => {
    if (!hotspotStatus?.password) return
    navigator.clipboard.writeText(hotspotStatus.password)
    setCopiedPass(true)
    setTimeout(() => setCopiedPass(false), 2000)
  }

  const isRunning = Boolean(hotspotStatus?.isRunning)
  const clientState = hotspotStatus?.clientState
  const is5Ghz = wifiInfo?.band === '5GHz'
  const is24Ghz = wifiInfo?.band === '2.4GHz'

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
      className={`fixed inset-0 z-50 flex items-center justify-center p-4 select-none titlebar-no-drag transition-colors duration-200 ${
        isLight ? 'bg-slate-900/30' : 'bg-black/60'
      } backdrop-blur-md`}
    >
      <div
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        className={`border rounded-3xl w-full max-w-md max-h-[88vh] flex flex-col p-5 shadow-2xl relative titlebar-no-drag transition-colors duration-200 animate-in fade-in zoom-in-95 ${
          isLight ? 'bg-white border-slate-200/90 text-slate-800 shadow-[0_25px_60px_-15px_rgba(0,0,0,0.15)]' : 'bg-slate-900 border-slate-800 text-slate-100'
        }`}
      >
        {/* Header */}
        <div className={`flex items-center justify-between pb-3 mb-3 border-b shrink-0 ${
          isLight ? 'border-slate-100' : 'border-slate-800/80'
        }`}>
          <div className="flex items-center gap-2.5">
            <div className={`p-2.5 bg-amber-500/10 border border-amber-500/20 rounded-2xl ${
              isLight ? 'text-amber-600' : 'text-amber-400'
            }`}>
              <Zap className="w-5 h-5" />
            </div>
            <div>
              <h3 className={`text-base font-bold ${isLight ? 'text-slate-900' : 'text-white'}`}>{t('hotspotTitle', language)}</h3>
              <p className={`text-[11px] ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>{t('hotspotSub', language)}</p>
            </div>
          </div>
          <button
            onClick={(e) => {
              e.stopPropagation()
              onClose()
            }}
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            title={t('close', language)}
            className={`titlebar-no-drag cursor-pointer p-1.5 rounded-xl transition ${
              isLight ? 'text-slate-400 hover:text-slate-700 hover:bg-slate-100' : 'text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
          >
            <X className="w-5 h-5 pointer-events-none" />
          </button>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto pr-1 space-y-3">
          {/* 1. Client Connected Banner */}
          {clientState?.isClientOnHotspot && (
            <div className={`border rounded-2xl p-3 flex items-center justify-between gap-3 ${
              isLight ? 'bg-emerald-50 border-emerald-200' : 'bg-emerald-500/10 border-emerald-500/30'
            }`}>
              <div className="min-w-0">
                <div className={`text-xs font-bold ${isLight ? 'text-emerald-900' : 'text-emerald-300'}`}>
                  {t('hotspotClientConnectedBanner', language)}
                </div>
                {clientState.previousWifiProfile && (
                  <div className={`text-[11px] truncate mt-0.5 ${isLight ? 'text-emerald-700' : 'text-emerald-400/80'}`}>
                    {t('hotspotPreviousWifiLabel', language)}: {clientState.previousWifiProfile}
                  </div>
                )}
              </div>
              <button
                onClick={handleRestoreWifi}
                disabled={isBusy}
                className="flex items-center gap-1.5 text-xs px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl font-semibold shrink-0 transition active:scale-95 disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t('hotspotRestoreBtn', language)}
              </button>
            </div>
          )}

          {/* 2. Current Wi-Fi Link Card */}
          <div className={`border rounded-2xl p-3 flex items-center justify-between ${
            isLight ? 'bg-slate-50/90 border-slate-200' : 'bg-slate-800/60 border-slate-700/50'
          }`}>
            <div className="flex items-center gap-2.5 min-w-0">
              <Wifi className={`w-4 h-4 shrink-0 ${is5Ghz ? 'text-emerald-500' : is24Ghz ? 'text-amber-500' : 'text-sky-500'}`} />
              <div className="min-w-0">
                <div className={`text-xs font-semibold truncate ${isLight ? 'text-slate-800' : 'text-slate-200'}`}>
                  {t('hotspotCurrentWifi', language)}: {wifiInfo?.profileName || 'LAN / Unknown'}
                </div>
                <div className={`text-[11px] font-mono ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
                  {wifiInfo?.rxMbps || 0} / {wifiInfo?.txMbps || 0} Mbps {wifiInfo?.channel ? `· Ch ${wifiInfo.channel}` : ''}
                </div>
              </div>
            </div>
            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border shrink-0 ${
              is5Ghz
                ? (isLight ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30')
                : is24Ghz
                ? (isLight ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-amber-500/20 text-amber-300 border-amber-500/30')
                : (isLight ? 'bg-slate-100 text-slate-600 border-slate-200' : 'bg-slate-700 text-slate-300 border-slate-600')
            }`}>
              {wifiInfo?.band || 'unknown'}
            </span>
          </div>

          {/* 3. Host 5GHz Hotspot Control Card */}
          <div className={`border rounded-2xl p-3.5 space-y-3 ${
            isLight ? 'bg-slate-50/90 border-slate-200' : 'bg-slate-800/60 border-slate-700/50'
          }`}>
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className={`text-sm font-semibold ${isLight ? 'text-slate-900' : 'text-slate-100'}`}>
                  {t('hotspotControlTitle', language)}
                </div>
                <div className={`text-xs ${
                  isRunning
                    ? (isLight ? 'text-emerald-700 font-medium' : 'text-emerald-400 font-medium')
                    : (isLight ? 'text-slate-500' : 'text-slate-400')
                }`}>
                  {isRunning ? t('hotspotRunning', language) : t('hotspotStopped', language)}
                </div>
              </div>
              <button
                onClick={handleToggleHotspot}
                disabled={isBusy}
                className={`px-4 py-1.5 rounded-full text-xs font-semibold transition active:scale-95 disabled:opacity-50 ${
                  isRunning
                    ? (isLight
                        ? 'bg-red-50 text-red-600 border border-red-200 hover:bg-red-100'
                        : 'bg-red-500/15 text-red-400 border border-red-500/30 hover:bg-red-500/25')
                    : 'bg-gradient-to-r from-amber-600 to-orange-600 text-white shadow-md shadow-amber-500/20 hover:from-amber-500 hover:to-orange-500'
                }`}
              >
                {isBusy ? t('hotspotStarting', language) : (isRunning ? t('hotspotStopBtn', language) : t('hotspotStartBtn', language))}
              </button>
            </div>

            {!isRunning && (
              <label className={`flex items-start gap-2 text-[11px] cursor-pointer ${
                isLight ? 'text-slate-600' : 'text-slate-400'
              }`}>
                <input
                  type="checkbox"
                  checked={useEphemeralPassword}
                  onChange={(e) => setUseEphemeralPassword(e.target.checked)}
                  className="mt-0.5 rounded border-slate-400"
                />
                <span>{t('hotspotEphemeralPass', language)}</span>
              </label>
            )}
          </div>

          {/* Warnings / Errors + System Hotspot Settings Fallback */}
          {(warningMsg || errorMsg) && (
            <div className={`border rounded-2xl p-3 text-xs space-y-2 ${
              errorMsg
                ? (isLight ? 'bg-red-50 border-red-200 text-red-700' : 'bg-red-500/10 border-red-500/30 text-red-300')
                : (isLight ? 'bg-amber-50 border-amber-200 text-amber-800' : 'bg-amber-500/10 border-amber-500/30 text-amber-300')
            }`}>
              <p>{errorMsg || warningMsg}</p>
              {showSystemSettingsHint && (
                <button
                  onClick={() => window.electronAPI.openHotspotSettings()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600 text-white font-semibold text-[11px] hover:bg-amber-500 transition shadow-sm"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  {t('hotspotOpenSystemSettings', language)}
                </button>
              )}
            </div>
          )}

          {/* 4. Active Hotspot Credentials & Wi-Fi QR */}
          {isRunning && hotspotStatus && (
            <div className={`border rounded-2xl p-3.5 flex flex-col items-center space-y-3 ${
              isLight ? 'bg-white border-slate-200' : 'bg-slate-950/60 border-slate-800'
            }`}>
              <div className="p-2 rounded-2xl bg-white border border-slate-200 shadow-sm">
                <canvas ref={canvasRef} className="rounded-lg" />
              </div>
              <p className={`text-[11px] text-center ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
                {t('hotspotQrNotice', language)}
              </p>

              <div className="w-full space-y-2 text-xs">
                <div className={`flex items-center justify-between px-3 py-2 rounded-xl border ${
                  isLight ? 'bg-slate-50 border-slate-200' : 'bg-slate-900 border-slate-800'
                }`}>
                  <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>{t('hotspotSsidLabel', language)}</span>
                  <span className="font-mono font-bold select-all">{hotspotStatus.ssid}</span>
                </div>

                <div className={`flex items-center justify-between px-3 py-2 rounded-xl border ${
                  isLight ? 'bg-slate-50 border-slate-200' : 'bg-slate-900 border-slate-800'
                }`}>
                  <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>{t('hotspotPassLabel', language)}</span>
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono font-bold select-all">
                      {showPassword ? hotspotStatus.password : '••••••••'}
                    </span>
                    <button
                      onClick={() => setShowPassword(!showPassword)}
                      className={`p-1 rounded-md transition ${isLight ? 'hover:bg-slate-200 text-slate-600' : 'hover:bg-slate-800 text-slate-400'}`}
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      onClick={handleCopyPassword}
                      className={`p-1 rounded-md transition ${isLight ? 'hover:bg-slate-200 text-slate-600' : 'hover:bg-slate-800 text-slate-400'}`}
                    >
                      {copiedPass ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                <div className={`flex items-center justify-between px-3 py-2 rounded-xl border ${
                  isLight ? 'bg-slate-50 border-slate-200' : 'bg-slate-900 border-slate-800'
                }`}>
                  <span className={isLight ? 'text-slate-600' : 'text-slate-400'}>{t('hotspotHostIpLabel', language)}</span>
                  <span className={`font-mono font-semibold ${isLight ? 'text-sky-600' : 'text-sky-400'}`}>{hotspotStatus.hostIp} · {hotspotStatus.band}</span>
                </div>

                <div className={`flex items-center justify-between px-3 py-2 rounded-xl border ${
                  isLight ? 'bg-slate-50 border-slate-200' : 'bg-slate-900 border-slate-800'
                }`}>
                  <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>{t('hotspotClientsLabel', language)}</span>
                  <span className="font-mono font-semibold">{hotspotStatus.clientCount} / {hotspotStatus.maxClients}</span>
                </div>
              </div>

              <button
                onClick={() => window.electronAPI.openHotspotSettings()}
                className={`w-full py-2 px-3 rounded-xl text-xs font-medium border flex items-center justify-center gap-1.5 transition ${
                  isLight
                    ? 'bg-slate-100 hover:bg-slate-200 border-slate-200 text-slate-700'
                    : 'bg-slate-800/80 hover:bg-slate-800 border-slate-700 text-slate-300'
                }`}
              >
                <ExternalLink className="w-3.5 h-3.5" />
                {t('hotspotOpenSystemSettings', language)}
              </button>
            </div>
          )}

          {/* 5. Firewall Rule Card (Fallback 3) */}
          <div className={`border rounded-2xl p-3 flex items-center justify-between gap-2 ${
            firewallAllowed
              ? (isLight ? 'bg-emerald-50/70 border-emerald-200' : 'bg-emerald-500/10 border-emerald-500/20')
              : (isLight ? 'bg-amber-50 border-amber-200' : 'bg-amber-500/10 border-amber-500/30')
          }`}>
            <div className="flex items-center gap-2.5 min-w-0">
              {firewallAllowed
                ? <ShieldCheck className={`w-4 h-4 shrink-0 ${isLight ? 'text-emerald-600' : 'text-emerald-400'}`} />
                : <ShieldAlert className={`w-4 h-4 shrink-0 ${isLight ? 'text-amber-600' : 'text-amber-400'}`} />}
              <div className="min-w-0">
                <div className={`text-xs font-semibold ${isLight ? 'text-slate-800' : 'text-slate-200'}`}>
                  {t('settingsFirewall', language)}
                </div>
                <div className={`text-[10px] truncate ${isLight ? 'text-slate-600' : 'text-slate-400'}`}>
                  {firewallAllowed ? t('settingsFirewallAllowed', language) : t('settingsFirewallNotAllowed', language)}
                </div>
              </div>
            </div>
            {!firewallAllowed && (
              <button
                onClick={handleAllowFirewall}
                disabled={isFirewallBusy}
                className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-semibold shrink-0 transition active:scale-95 disabled:opacity-50 shadow-sm"
              >
                {t('settingsFirewallAllowBtn', language)}
              </button>
            )}
          </div>

          <button
            onClick={onClose}
            className={`w-full py-2 px-4 rounded-xl text-xs font-semibold transition ${
              isLight
                ? 'bg-slate-100 hover:bg-slate-200 text-slate-600 border border-slate-200'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700'
            }`}
          >
            {t('close', language)}
          </button>
        </div>
      </div>
    </div>
  )
}
