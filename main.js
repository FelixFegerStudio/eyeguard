const { app, BrowserWindow, Tray, Menu, ipcMain, screen, globalShortcut } = require('electron');
const path = require('path');
const bcrypt = require('bcryptjs');
const { exec } = require('child_process');
const store = require('./store');

let tray = null;
let detectionWin = null;   // hidden window running webcam + face landmarker
let overlayWins = [];      // one fullscreen lock window per monitor
let adminWin = null;
let calibrationWin = null;
let preBreakWarningWins = []; // small non-blocking heads-up windows before a break

let overlayMode = null;    // 'distance' | 'break' | null
let tooCloseSince = null;  // timestamp when "too close" started
let farEnoughSince = null; // timestamp when readings started being far enough again
let workSecondsElapsed = 0;
let breakSecondsRemaining = 0;
let workTimerHandle = null;
let preBreakWarningShown = false; // reset each work cycle so we only warn once

let userPresent = false;   // best-guess "is someone sitting in front of the camera right now"
let presentAbsentSince = null; // timestamp when the current absence streak started
let lastAdminHotkeyPress = 0;  // for double-tap detection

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
  registerAdminHotkey(store.get('adminHotkey'));
}

// ---------- Admin hotkey (double-tap to open admin portal, even during a lock) ----------
function registerAdminHotkey(combo) {
  globalShortcut.unregisterAll();
  try {
    globalShortcut.register(combo, () => {
      const now = Date.now();
      if (now - lastAdminHotkeyPress < 700) {
        lastAdminHotkeyPress = 0;
        openAdminWindow();
      } else {
        lastAdminHotkeyPress = now;
      }
    });
  } catch (err) {
    console.error('[EyeGuard] failed to register admin hotkey:', combo, err.message);
  }
}

// ---------- Detection window (hidden, runs webcam + face mesh in a renderer) ----------
function createDetectionWindow() {
  detectionWin = new BrowserWindow({
    show: false, // never shown; just runs JS + gets camera access
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // hidden windows get throttled by default, which was causing the camera loop to stall intermittently
    }
  });
  detectionWin.loadFile(path.join(__dirname, 'renderer', 'detection.html'));
  detectionWin.webContents.on('crashed', () => {
    console.error('[EyeGuard] detection window crashed, restarting it');
    createDetectionWindow();
  });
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

    const suspendedUntil = store.get('breaksSuspendedUntil');
    if (suspendedUntil) {
      if (Date.now() < suspendedUntil) return; // breaks are on hold, don't accumulate work time
      store.set('breaksSuspendedUntil', null); // suspension period has passed, resume normally
    }

    workSecondsElapsed += 1;
    const limit = store.get('workMinutes') * 60;
    const warnAt = limit - store.get('preBreakWarningSeconds');

    if (!preBreakWarningShown && warnAt >= 0 && workSecondsElapsed >= warnAt && workSecondsElapsed < limit) {
      preBreakWarningShown = true;
      showPreBreakWarning(limit - workSecondsElapsed);
    }

    if (workSecondsElapsed >= limit) {
      startBreak();
    }
  }, 1000);
}

// ---------- Pre-break warning (small, non-blocking heads-up) ----------
function showPreBreakWarning(secondsLeft) {
  hidePreBreakWarning();
  const displays = screen.getAllDisplays();
  preBreakWarningWins = displays.map(display => {
    const width = 340, height = 110;
    const x = display.bounds.x + display.bounds.width - width - 24;
    const y = display.bounds.y + 24;
    const win = new BrowserWindow({
      x, y, width, height,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      focusable: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false
      }
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.loadFile(path.join(__dirname, 'renderer', 'warning.html'));
    win.webContents.once('did-finish-load', () => {
      win.webContents.send('warning-init', { secondsLeft });
    });
    win.showInactive();
    return win;
  });
}

function hidePreBreakWarning() {
  preBreakWarningWins.forEach(w => w.destroy());
  preBreakWarningWins = [];
}

function startBreak() {
  workSecondsElapsed = 0;
  preBreakWarningShown = false;
  hidePreBreakWarning();
  breakSecondsRemaining = store.get('breakMinutes') * 60;
  showOverlay('break');
  const breakInterval = setInterval(() => {
    if (overlayMode !== 'break') { // admin bypass happened
      clearInterval(breakInterval);
      return;
    }

    if (userPresent) {
      // Someone is still sitting in front of the camera — the point of the
      // break is to actually get up, so don't count this time down.
      overlayWins.forEach(w => w.webContents.send('break-tick', { secondsRemaining: breakSecondsRemaining, paused: true }));
      return;
    }

    breakSecondsRemaining -= 1;
    overlayWins.forEach(w => w.webContents.send('break-tick', { secondsRemaining: breakSecondsRemaining, paused: false }));
    if (breakSecondsRemaining <= 0) {
      clearInterval(breakInterval);
      hideOverlay();
    }
  }, 1000);
}

// ---------- Distance updates from detection.html ----------
ipcMain.on('distance-update', (event, payload) => {
  const { distanceCm, faceDetected } = payload || {};
  console.log('[EyeGuard] distance:', distanceCm, 'cm  faceDetected:', faceDetected, ' (threshold:', store.get('thresholdCm'), ')');

  // ---- Presence tracking (used to pause the break countdown) ----
  // Flip to "present" instantly — we'd rather pause a break a little too
  // eagerly than let someone sit through it. Only flip back to "absent"
  // after a couple of consistent seconds with no face, so a single missed
  // frame doesn't wrongly resume the countdown.
  const PRESENCE_ABSENCE_GRACE_MS = 2000;
  if (faceDetected) {
    userPresent = true;
    presentAbsentSince = null;
  } else {
    if (!presentAbsentSince) presentAbsentSince = Date.now();
    if (Date.now() - presentAbsentSince >= PRESENCE_ABSENCE_GRACE_MS) {
      userPresent = false;
    }
  }

  if (!store.get('enabled')) return;
  const threshold = store.get('thresholdCm');
  const grace = store.get('graceSeconds') * 1000;

  if (distanceCm === null) {
    // No usable distance this frame (no face, or too close/off-frame to
    // measure). Don't change distance-lock state on missing data — just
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
  if (adminWin) { adminWin.setAlwaysOnTop(true, 'screen-saver'); adminWin.show(); adminWin.focus(); return; }
  adminWin = new BrowserWindow({
    width: 420,
    height: 620,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  adminWin.setMenuBarVisibility(false);
  adminWin.setAlwaysOnTop(true, 'screen-saver'); // must be able to appear above an active lock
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
  calibrated: store.get('calibrated'),
  adminHotkey: store.get('adminHotkey'),
  preBreakWarningSeconds: store.get('preBreakWarningSeconds'),
  breaksSuspendedUntil: store.get('breaksSuspendedUntil')
}));

ipcMain.handle('admin-update-settings', (event, settings) => {
  for (const key of ['thresholdCm', 'graceSeconds', 'workMinutes', 'breakMinutes', 'preBreakWarningSeconds', 'breaksSuspendedUntil']) {
    if (settings[key] !== undefined) store.set(key, settings[key]);
  }
  if (settings.adminHotkey !== undefined && settings.adminHotkey !== store.get('adminHotkey')) {
    store.set('adminHotkey', settings.adminHotkey);
    registerAdminHotkey(settings.adminHotkey);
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
  globalShortcut.unregisterAll();
});
