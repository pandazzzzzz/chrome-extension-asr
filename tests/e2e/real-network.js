'use strict';

const fs = require('node:fs');
const path = require('node:path');
const H = require('./helpers');
const { runRealNetworkSuite } = require('./run');

const ROOT = path.resolve(__dirname, '..', '..');
const PORT = 18923;

async function main() {
  for (const name of ['ASR_TEST_API_KEY', 'ASR_TEST_SPEECH']) {
    if (!process.env[name]) {
      throw new Error(`${name} is required; refusing to report a real-network pass without it`);
    }
  }
  const speechPath = path.resolve(ROOT, process.env.ASR_TEST_SPEECH);
  if (!fs.existsSync(speechPath)) {
    throw new Error(`ASR_TEST_SPEECH does not exist: ${process.env.ASR_TEST_SPEECH}`);
  }

  const executablePath = await H.findChrome();
  if (!executablePath) {
    throw new Error('set E2E_CHROME_PATH or install Chrome for Testing into .cache/chrome');
  }
  console.log(`Real-network E2E browser: ${executablePath}`);

  const server = await H.startServer(PORT);
  let browser;
  let userDataDir;
  try {
    ({ browser, userDataDir } = await H.launchExtension(executablePath, { fakeMedia: true }));
    const { extension, extensionId } = await H.waitForExtension(browser);
    const targetPage = await H.openDiagnosticPage(browser, PORT, server);
    await targetPage.bringToFront();
    await targetPage.triggerExtensionAction(extension);
    await H.sleep(400);
    await runRealNetworkSuite({ browser, extensionId, targetPage });
    await browser.close().catch(() => {});
    browser = null;
    if (H.failureCount() > 0) process.exitCode = 1;
  } catch (error) {
    process.exitCode = 1;
    console.error(`Real-network E2E failed: ${error.message}`);
  } finally {
    await browser?.close().catch(() => {});
    if (userDataDir) await H.removeTempDir(userDataDir);
    await server.stop();
  }
}

main().catch((error) => {
  console.error(`Real-network E2E failed: ${error.message}`);
  process.exitCode = 1;
});
