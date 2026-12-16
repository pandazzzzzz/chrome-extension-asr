'use strict';

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const popupSources = new Map();
const POPUP_SCRIPTS = [
  'app-state.js',
  'app-ui.js',
  'app-recording.js',
  'app-streaming.js',
  'app-actions.js',
  'app-config.js',
  'app.js',
];

function loadPopupRuntime(vm, sandbox) {
  for (const name of POPUP_SCRIPTS) {
    let source = popupSources.get(name);
    if (!source) {
      source = fs.readFileSync(path.join(root, 'popup', name), 'utf8');
      popupSources.set(name, source);
    }
    vm.runInContext(source, sandbox, { filename: `popup/${name}` });
  }
}

module.exports = { POPUP_SCRIPTS, loadPopupRuntime };
