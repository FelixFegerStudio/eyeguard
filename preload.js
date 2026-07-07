const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('eyeguard', {
  // detection.html -> main
  sendDistance: (cm) => ipcRenderer.send('distance-update', cm),

  // overlay.html <- main
  onOverlayInit: (cb) => ipcRenderer.on('overlay-init', (e, data) => cb(data)),
  onBreakTick: (cb) => ipcRenderer.on('break-tick', (e, data) => cb(data)),
  onDistanceTick: (cb) => ipcRenderer.on('distance-tick', (e, cm) => cb(cm)),

  // warning.html <- main
  onWarningInit: (cb) => ipcRenderer.on('warning-init', (e, data) => cb(data)),

  // admin.html <-> main
  adminHasPasscode: () => ipcRenderer.invoke('admin-has-passcode'),
  adminSetPasscode: (code) => ipcRenderer.invoke('admin-set-passcode', code),
  adminVerifyPasscode: (code) => ipcRenderer.invoke('admin-verify-passcode', code),
  adminGetSettings: () => ipcRenderer.invoke('admin-get-settings'),
  adminUpdateSettings: (settings) => ipcRenderer.invoke('admin-update-settings', settings),
  adminToggleEnabled: (enabled) => ipcRenderer.invoke('admin-toggle-enabled', enabled),
  adminUnlockNow: () => ipcRenderer.send('admin-unlock-now'),
  openCalibration: () => ipcRenderer.invoke('open-calibration'),

  // calibration.html <-> main
  saveCalibration: (data) => ipcRenderer.invoke('save-calibration', data),
  getCalibration: () => ipcRenderer.invoke('get-calibration')
});
