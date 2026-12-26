'use strict';

const path = require('node:path');
const H = require('./helpers');
const { runLongRunSuite } = require('./run');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 18923;

function durationMs() {
  const minutes = Number(process.env.E2E_LONG_RUN_MINUTES || 10);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error('E2E_LONG_RUN_MINUTES must be a positive number');
  }
  return minutes * 60 * 1000;
}

async function main() {
  const executablePath = await H.findChrome();
  if (!executablePath) throw new Error('Chrome executable not found');

  const server = await H.startServer(PORT);
  let browser;
  let userDataDir;
  try {
    ({ browser, userDataDir } = await H.launchExtension(executablePath));
    const { extensionId } = await H.waitForExtension(browser);
    const targetPage = await H.openDiagnosticPage(browser, PORT, server);
    await targetPage.bringToFront();
    await runLongRunSuite({
      browser,
      extensionId,
      targetPage,
      minutes: durationMs() / 60000,
    });
  } finally {
    await browser?.close().catch(() => {});
    await server.stop();
    if (userDataDir) await H.removeTempDir(userDataDir);
  }
}

main().catch((error) => {
  console.error(`Long-run E2E failed: ${error.stack || error.message}`);
  process.exitCode = 1;
});
