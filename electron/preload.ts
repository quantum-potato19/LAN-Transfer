import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('electronAPI', {
  selectFiles: () => ipcRenderer.invoke('select-files'),
  selectDirectoryToSend: () => ipcRenderer.invoke('select-directory-to-send'),
  sendFiles: (targetIp: string, files: { path: string; name: string; size: number }[], transferId: string) => 
    ipcRenderer.invoke('send-files', { targetIp, files, transferId }),
  acceptTransfer: (id: string, accept: boolean) => 
    ipcRenderer.invoke('accept-transfer', { id, accept }),
  getMyNickname: () => ipcRenderer.invoke('get-my-nickname'),
  setMyNickname: (nickname: string) => ipcRenderer.invoke('set-my-nickname', nickname),
  getMyIp: () => ipcRenderer.invoke('get-my-ip'),
  getMyAvatarIndex: () => ipcRenderer.invoke('get-my-avatar-index'),
  setMyAvatarIndex: (idx: number) => ipcRenderer.invoke('set-my-avatar-index', idx),
  minimizeWindow: () => ipcRenderer.send('window-min'),
  maximizeWindow: () => ipcRenderer.send('window-max'),
  closeWindow: () => ipcRenderer.send('window-close'),
  forceCloseWindow: () => ipcRenderer.send('window-force-close'),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  getSaveDir: () => ipcRenderer.invoke('get-save-dir'),
  setSaveDir: (dir: string) => ipcRenderer.invoke('set-save-dir', dir),
  pauseTransfer: (id: string) => ipcRenderer.invoke('pause-transfer', id),
  resumeTransfer: (id: string) => ipcRenderer.invoke('resume-transfer', id),
  cancelTransfer: (id: string) => ipcRenderer.invoke('cancel-transfer', id),
  getWebServerStatus: () => ipcRenderer.invoke('get-web-server-status'),
  toggleWebServer: (enable: boolean) => ipcRenderer.invoke('toggle-web-server', enable),
  shareFileToWeb: (filePath: string) => ipcRenderer.invoke('share-file-to-web', filePath),
  startSpeedTest: (targetIp: string) => ipcRenderer.invoke('start-speed-test', { targetIp }),
  getWifiInfo: () => ipcRenderer.invoke('get-wifi-info'),
  getHotspotStatus: () => ipcRenderer.invoke('get-hotspot-status'),
  startHotspot: (options?: { useEphemeralPassword?: boolean }) => ipcRenderer.invoke('start-hotspot', options),
  stopHotspot: () => ipcRenderer.invoke('stop-hotspot'),
  invitePeerHotspot: (targetIp: string, useEphemeralPassword?: boolean) =>
    ipcRenderer.invoke('invite-peer-hotspot', { targetIp, useEphemeralPassword }),
  acceptHotspotInvite: (payload: { ssid: string; password: string; hostIp: string }) =>
    ipcRenderer.invoke('accept-hotspot-invite', payload),
  restorePreviousWifi: () => ipcRenderer.invoke('restore-previous-wifi'),
  checkFirewallRule: () => ipcRenderer.invoke('check-firewall-rule'),
  allowHotspotFirewall: () => ipcRenderer.invoke('allow-hotspot-firewall'),
  openHotspotSettings: () => ipcRenderer.invoke('open-hotspot-settings'),
  
  onDeviceListUpdate: (callback: (devices: any[]) => void) => {
    const subscription = (_event: any, value: any[]) => callback(value)
    ipcRenderer.on('device-list-update', subscription)
    return () => {
      ipcRenderer.off('device-list-update', subscription)
    }
  },
  onTransferProgress: (callback: (data: any) => void) => {
    const subscription = (_event: any, value: any) => callback(value)
    ipcRenderer.on('transfer-progress', subscription)
    return () => {
      ipcRenderer.off('transfer-progress', subscription)
    }
  },
  onIncomingTransfer: (callback: (data: { id: string; senderName: string; files: any[]; totalSize: number }) => void) => {
    const subscription = (_event: any, value: any) => callback(value)
    ipcRenderer.on('incoming-transfer', subscription)
    return () => {
      ipcRenderer.off('incoming-transfer', subscription)
    }
  },
  onConfirmAppClose: (callback: () => void) => {
    const subscription = () => callback()
    ipcRenderer.on('confirm-app-close', subscription)
    return () => {
      ipcRenderer.off('confirm-app-close', subscription)
    }
  },
  onHotspotInvite: (callback: (data: any) => void) => {
    const subscription = (_event: any, value: any) => callback(value)
    ipcRenderer.on('hotspot-invite-received', subscription)
    return () => {
      ipcRenderer.off('hotspot-invite-received', subscription)
    }
  },
  onHotspotStateChange: (callback: (data: any) => void) => {
    const subscription = (_event: any, value: any) => callback(value)
    ipcRenderer.on('hotspot-state-changed', subscription)
    return () => {
      ipcRenderer.off('hotspot-state-changed', subscription)
    }
  },
  onLocalIpChanged: (callback: (ip: string) => void) => {
    const subscription = (_event: any, value: string) => callback(value)
    ipcRenderer.on('local-ip-changed', subscription)
    return () => {
      ipcRenderer.off('local-ip-changed', subscription)
    }
  }
})
