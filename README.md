# EyeGuard

A background Windows 11 app that:
- watches your distance from the screen via webcam (like Apple's Screen Distance) and locks the screen if you're too close
- enforces a work/break cycle (default: 20 min work → 5 min mandatory break)
- can be disabled or unlocked via a passcode-protected admin portal

Runs entirely on-device — the webcam feed never leaves your machine.

## 1. Prerequisites

Install once, on the machine you're developing on:
- [Node.js](https://nodejs.org) (LTS version, 18+)
- Git
- A GitHub account (for hosting the repo/releases)
- A Cloudflare account (for the optional update-check Worker / Pages site)

## 2. Get the code running locally

```bash
cd eyeguard
npm install
npm start
```

This launches the app in the background — look for the tray icon (bottom-right of your taskbar).
Right-click it to open the **Admin Portal** or **Recalibrate**.

## 3. First-time setup

1. **Set a passcode**: click the tray icon → *Open Admin Portal*. Since no passcode exists yet, you'll be asked to create one. This passcode is hashed with bcrypt and stored locally — never in plaintext, never sent anywhere.
2. **Calibrate**: tray icon → *Recalibrate*. Sit at your normal distance, measure it with a ruler/tape measure, enter the number, and click Capture. This gives the app a reference point to convert "eye pixel width" into real-world centimeters.
3. **Adjust settings** (optional): in the admin portal you can change the lock distance threshold, work interval, and break length.

## 4. How the distance estimation works

It uses MediaPipe's Face Landmarker (runs locally in the app) to find your eyes in the webcam frame, measures the pixel distance between them, and scales that against your calibration reference — closer to the screen means eyes appear farther apart in pixels. It's an approximation, not a laser rangefinder, so recalibrate if you change webcams, lighting, or seating setup significantly.

## 5. Bypass / admin

Anyone can dismiss an active lock or turn the whole thing off via the admin portal, but only after entering the passcode. This is intentional — it's a nudge tool, not a parental-control lock, so design your passcode/sharing policy accordingly if that distinction matters for your use case.

## 6. Packaging a Windows installer

```bash
npm run dist
```

This uses `electron-builder` to produce a signed-if-configured `.exe` installer in `dist/`. To make it start automatically on login, you can either:
- check "launch on startup" logic (add via `app.setLoginItemSettings({ openAtLogin: true })` in `main.js`, currently left manual so you decide), or
- let the NSIS installer add a startup shortcut.

## 7. Hosting on GitHub

```bash
git init
git add .
git commit -m "Initial commit"
gh repo create eyeguard --public --source=. --push
```
(or create the repo manually on GitHub and `git remote add origin ...` + `git push`)

Then use **GitHub Releases** to publish built installers:
```bash
gh release create v0.1.0 dist/EyeGuard-Setup-0.1.0.exe --title "v0.1.0" --notes "Initial release"
```
You can automate this with a GitHub Actions workflow that runs `npm run dist` on tag push and attaches the artifact to a release — happy to write that workflow file if you want it.

## 8. Cloudflare setup

**A. Pages (download/landing site)**
```bash
npm install -g wrangler
wrangler pages project create eyeguard-site
# then deploy your static site folder, e.g.:
wrangler pages deploy ./site
```

**B. Worker (update-check endpoint)**
```bash
cd worker
wrangler login
wrangler deploy
```
This gives you a URL like `https://eyeguard-update-check.YOUR_SUBDOMAIN.workers.dev` that returns the latest version as JSON. Point the app at it (add a small `fetch()` check on startup in `main.js`) if you want in-app "update available" notices.

## Project structure

```
eyeguard/
  main.js              # Electron main process: tray, windows, timers, lock logic
  preload.js           # safe IPC bridge exposed to renderers
  store.js             # persisted settings (electron-store)
  renderer/
    detection.html     # hidden window: webcam + face landmark distance estimation
    calibration.html   # one-time calibration flow
    overlay.html        # fullscreen lock screen (distance + break)
    admin.html          # passcode-gated settings/bypass panel
  worker/
    update-worker.js   # Cloudflare Worker: version-check endpoint
    wrangler.toml
```

## 9. New features (v0.2)

- **Pre-break warning**: a small heads-up window appears in the corner of every monitor a configurable number of seconds (default 25) before a break starts, so you can save your work.
- **Admin hotkey**: double-tap a configurable key combo (default `Control+Shift+Q`, i.e. tap it twice within under a second) to open the admin portal at any time — including while a lock screen is active. This exists specifically because locking hides the taskbar/tray, so the hotkey is the only way in otherwise.
- **Break scheduling**: suspend the work/break cycle for a preset duration (1/2/4 hours, 1 day), a custom number of hours via a slider, or until a specific clock time — all from the admin portal's "Break schedule" section.
- **Presence-aware breaks**: if you're still visible in the camera when a break starts, the countdown pauses and the lock screen tells you to actually step away — it only counts down while no one is detected in frame.

## Suggested next steps

- Add `app.setLoginItemSettings({ openAtLogin: true })` once you're happy with default behavior, so it survives reboots.
- Consider code-signing the installer (Windows will otherwise show a SmartScreen warning) — a cheap OV cert or Azure Trusted Signing works.
- If you want tamper-resistance beyond a passcode (e.g. against a determined bypass via Task Manager), that's a much deeper rabbit hole involving Windows services — worth deciding if that's actually needed for your use case before investing time there.
