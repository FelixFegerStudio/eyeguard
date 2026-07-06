const { app, BrowserWindow, Tray, Menu, ipcMain, screen } = require('electron');
const path = require('path');
const bcrypt = require('bcryptjs');
const { exec } = require('child_process');
const store = require('./store');

let tray = null;
let detectionWin = null;   // hidden window running webcam + face landmarker
let overlayWins = [];      // one fullscreen lock window per monitor
let adminWin = null;
let calibrationWin = null;

let overlayMode = null;    // 'distance' | 'break' | null
let tooCloseSince = null;  // timestamp when "too close" started
let farEnoughSince = null; // timestamp when readings started being far enough again
let workSecondsElapsed = 0;
let breakSecondsRemaining = 0;
let workTimerHandle = null;

// Only one instance running at a time
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.whenReady().then(init);
}

function init() {
  // Safety net: if a previous run crashed while locked, make sure the
  // taskbar isn't left hidden.
  setTaskbarVisible(true);

  // Auto-approve camera access for our own windows (no external content is ever loaded)
  const { session } = require('electron');
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    if (permission === 'media') callback(true);
    else callback(false);
  });

  // Launch automatically on login (only meaningful once packaged/installed;
  // has no effect when running via `npm start` in dev mode).
  if (app.isPackaged) {
    app.setLoginItemSettings({
      openAtLogin: true,
      openAsHidden: true // starts minimized to tray, no window pops up
    });
  }

  createDetectionWindow();
  createTray();
  startWorkTimer();
}

// ---------- Detection window (hidden, runs webcam + face mesh in a renderer) ----------
function createDetectionWindow() {
  detectionWin = new BrowserWindow({
    show: false, // never shown; just runs JS + gets camera access
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  detectionWin.loadFile(path.join(__dirname, 'renderer', 'detection.html'));
}

// ---------- Tray ----------
function createTray() {
  tray = new Tray(path.join(__dirname, 'assets', 'icon.png'));
  refreshTrayMenu();
  tray.setToolTip('EyeGuard');
}

function refreshTrayMenu() {
  const enabled = store.get('enabled');
  const menu = Menu.buildFromTemplate([
    { label: `EyeGuard is ${enabled ? 'ON' : 'OFF'}`, enabled: false },
    { type: 'separator' },
    { label: 'Open Admin Portal', click: openAdminWindow },
    { label: 'Recalibrate', click: openCalibrationWindow },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() }
  ]);
  tray.setContextMenu(menu);
}

// ---------- Work / break timer ----------
function startWorkTimer() {
  clearInterval(workTimerHandle);
  workTimerHandle = setInterval(() => {
    if (!store.get('enabled') || overlayMode) return; // paused while locked or disabled
    workSecondsElapsed += 1;
    const limit = store.get('workMinutes') * 60;
    if (workSecondsElapsed >= limit) {
      startBreak();
    }
  }, 1000);
}

function startBreak() {
  workSecondsElapsed = 0;
  breakSecondsRemaining = store.get('breakMinutes') * 60;
  showOverlay('break');
  const breakInterval = setInterval(() => {
    if (overlayMode !== 'break') { // admin bypass happened
      clearInterval(breakInterval);
      return;
    }
    breakSecondsRemaining -= 1;
    overlayWins.forEach(w => w.webContents.send('break-tick', breakSecondsRemaining));
    if (breakSecondsRemaining <= 0) {
      clearInterval(breakInterval);
      hideOverlay();
    }
  }, 1000);
}

// ---------- Distance updates from detection.html ----------
ipcMain.on('distance-update', (event, distanceCm) => {
  console.log('[EyeGuard] distance:', distanceCm, 'cm  (threshold:', store.get('thresholdCm'), ')');
  if (!store.get('enabled')) return;
  const threshold = store.get('thresholdCm');
  const grace = store.get('graceSeconds') * 1000;

  if (distanceCm === null) {
    // No face detected this frame. This commonly happens when you're EXTREMELY
    // close (face fills/exceeds the camera frame) or the camera view is briefly
    // obstructed. Don't change lock state on missing data either way — just
    // wait for the next real reading.
    return;
  }

  if (distanceCm < threshold) {
    if (!tooCloseSince) tooCloseSince = Date.now();
    farEnoughSince = null;
    if (overlayMode === 'distance' && overlayWins.length) {
      overlayWins.forEach(w => w.webContents.send('distance-tick', distanceCm));
    } else if (Date.now() - tooCloseSince >= grace && overlayMode !== 'break') {
      showOverlay('distance', distanceCm);
    }
  } else {
    tooCloseSince = null;
    if (overlayMode === 'distance') {
      if (!farEnoughSince) farEnoughSince = Date.now();
      if (Date.now() - farEnoughSince >= grace) {
        hideOverlay();
        farEnoughSince = null;
      }
    }
  }
});

// ---------- Taskbar hide/show (Windows only) ----------
// Electron's alwaysOnTop can't reliably beat the Windows shell taskbar, which
// keeps itself topmost independently. We toggle its actual visibility instead.
function setTaskbarVisible(visible) {
  const scriptPath = path.join(__dirname, 'scripts', 'taskbar.ps1');
  const action = visible ? 'show' : 'hide';
  exec(
    `powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}" ${action}`,
    (err) => { if (err) console.error('[EyeGuard] taskbar toggle failed:', err.message); }
  );
}

// ---------- Overlay (lock screen) — one window per monitor ----------
function showOverlay(mode, distanceCm) {
  overlayMode = mode;
  setTaskbarVisible(false);

  if (overlayWins.length === 0) {
    const displays = screen.getAllDisplays();
    overlayWins = displays.map(display => {
      const { x, y, width, height } = display.bounds;
      const win = new BrowserWindow({
        x, y, width, height,
        frame: false,
        alwaysOnTop: true,
        fullscreen: true,
        kiosk: true,
        skipTaskbar: true,
        closable: false,
        resizable: false,
        webPreferences: {
          preload: path.join(__dirname, 'preload.js'),
          contextIsolation: true,
          nodeIntegration: false
        }
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.on('close', (e) => {
        // Block Alt+F4 / close attempts unless we're the ones closing it
        if (overlayMode) e.preventDefault();
      });
      win.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
      win.webContents.once('did-finish-load', () => {
        win.webContents.send('overlay-init', { mode, distanceCm });
      });
      return win;
    });
  } else {
    overlayWins.forEach(w => {
      if (!w.webContents.isLoading()) w.webContents.send('overlay-init', { mode, distanceCm });
    });
  }

  overlayWins.forEach(w => { w.show(); w.focus(); });
}

function hideOverlay() {
  overlayMode = null;
  setTaskbarVisible(true);
  overlayWins.forEach(w => w.destroy());
  overlayWins = [];
}

// ---------- Admin portal ----------
function openAdminWindow() {
  if (adminWin) { adminWin.focus(); return; }
  adminWin = new BrowserWindow({
    width: 420,
    height: 480,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  adminWin.setMenuBarVisibility(false);
  adminWin.loadFile(path.join(__dirname, 'renderer', 'admin.html'));
  adminWin.on('closed', () => { adminWin = null; });
}

ipcMain.handle('admin-has-passcode', () => !!store.get('passcodeHash'));

ipcMain.handle('admin-set-passcode', async (event, passcode) => {
  const hash = await bcrypt.hash(passcode, 10);
  store.set('passcodeHash', hash);
  return true;
});

ipcMain.handle('admin-verify-passcode', async (event, passcode) => {
  const hash = store.get('passcodeHash');
  if (!hash) return false;
  return bcrypt.compare(passcode, hash);
});

ipcMain.handle('admin-get-settings', () => ({
  enabled: store.get('enabled'),
  thresholdCm: store.get('thresholdCm'),
  graceSeconds: store.get('graceSeconds'),
  workMinutes: store.get('workMinutes'),
  breakMinutes: store.get('breakMinutes'),
  calibrated: store.get('calibrated')
}));

ipcMain.handle('admin-update-settings', (event, settings) => {
  for (const key of ['thresholdCm', 'graceSeconds', 'workMinutes', 'breakMinutes']) {
    if (settings[key] !== undefined) store.set(key, settings[key]);
  }
  return true;
});

ipcMain.handle('admin-toggle-enabled', (event, enabled) => {
  store.set('enabled', enabled);
  if (!enabled) hideOverlay(); // immediately release any active lock
  refreshTrayMenu();
  return store.get('enabled');
});

ipcMain.on('admin-unlock-now', () => {
  // Bypass an active lock without disabling the app entirely
  hideOverlay();
});

ipcMain.handle('open-calibration', () => {
  openCalibrationWindow();
});

// ---------- Calibration ----------
function openCalibrationWindow() {
  if (calibrationWin) { calibrationWin.focus(); return; }
  calibrationWin = new BrowserWindow({
    width: 500,
    height: 500,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  calibrationWin.setMenuBarVisibility(false);
  calibrationWin.loadFile(path.join(__dirname, 'renderer', 'calibration.html'));
  calibrationWin.on('closed', () => { calibrationWin = null; });
}

ipcMain.handle('save-calibration', (event, { refPxWidth, refCm }) => {
  store.set('calibrationRefPxWidth', refPxWidth);
  store.set('calibrationRefCm', refCm);
  store.set('calibrated', true);
  return true;
});

ipcMain.handle('get-calibration', () => ({
  refPxWidth: store.get('calibrationRefPxWidth'),
  refCm: store.get('calibrationRefCm')
}));

// Keep running in the background; don't quit when all windows close
app.on('window-all-closed', (e) => e.preventDefault());

app.on('before-quit', () => {
  overlayMode = null; // allow overlay to actually close if it's open
  setTaskbarVisible(true);
});
