'use strict';

/**
 * A WAV of speech-like bursts separated by real pauses, for the session-protocol
 * E2E suite. Chrome's default fake microphone is a continuous tone whose
 * longest silence run is 496 ms (measured), so a faithful server_vad model can
 * never commit an utterance on it: the provider declares
 * silence_duration_ms = 800. Feeding this file through
 * --use-file-for-fake-audio-capture gives the suite a signal that does pause.
 *
 * Chrome loops the file, so the pattern repeats for as long as the suite runs.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SAMPLE_RATE = 48000;
const BURST_SECONDS = 1.2;
const PAUSE_SECONDS = 1.6;
const TONE_HZ = 440;
const AMPLITUDE = 0.3;
const BURSTS = 6;

function writeSpeechWithPauses(directory = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(directory, 'chrome-asr-e2e-speech-'));
  const file = path.join(dir, 'bursts.wav');
  const burstSamples = Math.round(BURST_SECONDS * SAMPLE_RATE);
  const pauseSamples = Math.round(PAUSE_SECONDS * SAMPLE_RATE);
  const total = (burstSamples + pauseSamples) * BURSTS;
  const data = Buffer.alloc(total * 2);
  let offset = 0;
  for (let burst = 0; burst < BURSTS; burst += 1) {
    for (let i = 0; i < burstSamples; i += 1) {
      const value = Math.round(
        Math.sin((2 * Math.PI * TONE_HZ * i) / SAMPLE_RATE) * AMPLITUDE * 32767,
      );
      data.writeInt16LE(value, offset);
      offset += 2;
    }
    offset += pauseSamples * 2; // pause = zeros; Buffer.alloc already zeroed
  }

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
  return { dir, file, loopSeconds: BURSTS * (BURST_SECONDS + PAUSE_SECONDS) };
}

module.exports = { writeSpeechWithPauses };
