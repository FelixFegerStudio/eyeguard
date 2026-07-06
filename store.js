// store.js — persisted settings, kept in the main process only.
// Never expose this module directly to a renderer.
const Store = require('electron-store');

const store = new Store({
  name: 'eyeguard-config',
  defaults: {
    enabled: true,
    thresholdCm: 40,          // lock screen if closer than this
    graceSeconds: 1.5,        // must be "too close" for this long before locking
    workMinutes: 20,          // work interval before forcing a break
    breakMinutes: 5,          // mandatory break length
    passcodeHash: null,       // set on first run via admin portal
    calibrated: false,
    calibrationRefPxWidth: null, // interocular pixel width at reference distance
    calibrationRefCm: null
  }
});

module.exports = store;
