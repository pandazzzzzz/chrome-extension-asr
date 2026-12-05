'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const skillDir = path.join(root, '.agents/skills/background-lease-verification');
const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

assert.match(skill, /background\/background\.js:412/);
assert.match(skill, /background\/background\.js:459/);
assert.match(skill, /background\/background\.js:510/);
assert.match(skill, /background\/background\.js:623/);
assert.match(skill, /background\/background\.js:696/);
assert.match(skill, /Code-executing regression coverage, not a TLA\+ proof/i);
assert.match(skill, /never launches Java, downloads tools, or executes a temporary JDK/);
assert.match(skill, /do not directly\s+test `reserveAudio`, `releaseAudio`, `isStreaming`, or `isTabRecording`/i);
assert.match(skill, /Do not claim that these tests prove a general single-owner invariant/);

const source = fs.readFileSync(path.join(root, 'background/background.js'), 'utf8');
const lines = source.split(/\r?\n/);
const expected = [
  [412, 'handleStreamStart'],
  [459, 'handleStreamStop'],
  [510, 'handleStreamEnded'],
  [623, 'handleTabRecordStart'],
  [696, 'handleTabRecordStop'],
  [340, 'isStreaming'],
  [370, 'reserveAudio'],
  [387, 'releaseAudio'],
  [569, 'isTabRecording'],
];
for (const [line, name] of expected) {
  assert.match(lines[line - 1], new RegExp(`\\b${name}\\b`), `${name} moved`);
}

const runner = fs.readFileSync(path.join(skillDir, 'run.js'), 'utf8');
assert.doesNotMatch(runner, /java|tla2tools|verification\//i);
assert.match(runner, /background-lifecycle\.test\.js/);
assert.match(runner, /background-arbitration\.test\.js/);

console.log('PASS | project-local background lease verification is wired');
