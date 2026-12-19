'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const skillDir = path.join(root, '.agents/skills/background-lease-verification');
const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');

for (const name of [
  'handleStreamStart',
  'handleStreamStop',
  'handleStreamEnded',
  'handleTabRecordStart',
  'handleTabRecordStop',
  'isStreaming',
  'reserveAudio',
  'releaseAudio',
  'isTabRecording',
]) {
  assert.match(skill, new RegExp(`\\b${name}\\b`), `skill must still cover ${name}`);
}
assert.match(skill, /Code-executing regression coverage, not a TLA\+ proof/i);
assert.match(skill, /never launches Java, downloads tools, or executes a temporary JDK/);
assert.match(skill, /do not directly\s+test `reserveAudio`, `releaseAudio`, `isStreaming`, or `isTabRecording`/i);
assert.match(skill, /different-kind starts are covered through the Stream and Tab message handlers/i);
assert.match(skill, /They do not prove a general\s+single-owner invariant for direct helper calls/);

const source = fs.readFileSync(path.join(root, 'background/background.js'), 'utf8');
for (const name of [
  'handleStreamStart',
  'handleStreamStop',
  'handleStreamEnded',
  'handleTabRecordStart',
  'handleTabRecordStop',
  'isStreaming',
  'reserveAudio',
  'releaseAudio',
  'isTabRecording',
]) {
  assert.match(
    source,
    new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`),
    `${name} must still exist; update the coverage record if it was renamed`,
  );
}

const runner = fs.readFileSync(path.join(skillDir, 'run.js'), 'utf8');
assert.doesNotMatch(runner, /java|tla2tools|verification\//i);
assert.match(runner, /background-lifecycle\.test\.js/);
assert.match(runner, /background-arbitration\.test\.js/);

console.log('PASS | project-local background lease verification is wired');
