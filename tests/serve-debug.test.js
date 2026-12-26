// 诊断页静态服务器单元测试 —— 纯 Node，无浏览器依赖。
//
// 覆盖 `tests/serve-debug.js` 的**安全边界与分发契约**（消费方可见的行为）：
//   1. 只托管诊断页所需文件 —— `.env.local`（真实 API Key）、`.git/`、
//      `docs/`、`temp/`、`package.json`，以及 `tests/` 下的手测计划/导出日志一律不可达；
//   2. 路径穿越（`tests/../.env.local`、`%2e%2e`、`..%2f`）读不到仓库根文件；
//   3. Host 头校验 —— 非回环 Host（DNS rebinding）返回 403；
//   4. 端口被占用时**明确报错并以退出码 1 结束**，不再崩栈。
//
// 这些行为此前完全没有自动化覆盖，是 §「诊断服务加固」暴露出的那几条。
// 服务器以子进程方式拉起，走真实 socket —— **不联网、不落盘、不改 tracked 文件**。
//
// 运行：npm test（或 node tests/serve-debug.test.js）
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(__dirname, 'serve-debug.js');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' | ' + (e && e.message)); }
};

/** 找一个空闲端口（先占后放；仅用于避免与常驻诊断服务抢 18923）。 */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** 拉起服务器子进程，**等到就绪行再返回**（返回的即已可用的句柄）。 */
async function startServer(port, env = {}) {
  const child = spawn(process.execPath, [SERVER, String(port)], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (b) => { stdout += String(b); });
  child.stderr.on('data', (b) => { stderr += String(b); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('启动超时；stderr=' + stderr.slice(0, 300))), 10000);
    const onData = () => {
      if (!stdout.includes('诊断页静态服务器已启动')) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve();
    };
    child.stdout.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error('提前退出 code=' + code + ' stderr=' + stderr.slice(0, 300)));
    });
  });
  return {
    child,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
    }),
  };
}

/** 发一个请求，返回 { status, headers, body }。headers 可覆盖 Host 等。 */
function req(port, urlPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port, path: urlPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    r.on('error', reject);
    r.end();
  });
}

(async () => {
  const port = await findFreePort();
  const srv = await startServer(port);
  try {
    // --- 1. 诊断页所需文件可访问 ---
    await t('诊断页与脱敏脚本可访问，且带 nosniff', async () => {
      const page = await req(port, '/tests/stream-debug.html');
      assert.strictEqual(page.status, 200, '诊断页应可访问');
      assert.match(page.headers['content-type'], /text\/html/, 'Content-Type 应为 html');
      assert.strictEqual(page.headers['x-content-type-options'], 'nosniff', '缺 nosniff');
      assert.ok(page.body.includes('流式诊断页'), '返回的不是诊断页内容');

      const sample = await req(port, '/samples/media/sample.mp4');
      assert.strictEqual(sample.status, 404, '不托管的样例媒体路径必须返回 404');

      const redact = await req(port, '/tests/debug-redact.js');
      assert.strictEqual(redact.status, 200, '脱敏脚本应可访问');
      assert.match(redact.headers['content-type'], /javascript/);
    });

    // --- 2. 白名单**之外**的仓库根文件一律不可达 ---
    // 注意边界：白名单是**精确文件**，不是目录前缀。`tests/` 下的手测计划、
    // 导出日志和测试源码都不应被 HTTP 托管。
    await t('白名单外的敏感路径不可达：.env.local / .git / docs / temp / package.json', async () => {
      const sensitive = [
        '/.env.local',
        '/.git/config',
        '/.git/HEAD',
        '/docs/obsolete-handoff.md',
        '/temp/verify/lib.js',
        '/package.json',
        '/package-lock.json',
        '/extension.zip',
        '/manifest.json',
        '/tests/manual-test-plan.md',
        '/tests/asr-debug-log-test.txt',
        '/tests/serve-debug.js',
        '/tests/serve-debug.test.js',
        '/samples/README.md',
      ];
      for (const p of sensitive) {
        const res = await req(port, p);
        assert.notStrictEqual(res.status, 200, `${p} 不应可读（实际 ${res.status}）`);
        assert.ok(!res.body.includes('ASR_TEST_API_KEY'), `${p} 泄漏了 Key 变量名`);
      }
    });

    // --- 2a. tests/ 不是整目录托管：手测计划与导出日志不可读 ---
    await t('tests/ 下的非诊断页文件不可读（手测计划 / 导出日志 / 测试源码）', async () => {
      for (const p of [
        '/tests/manual-test-plan.md',
        '/tests/asr-debug-log-test.txt',
        '/tests/p1-smoke-test.html',
        '/tests/../tests/manual-test-plan.md',
      ]) {
        const res = await req(port, p);
        assert.strictEqual(res.status, 404, `${p} 不应可读（实际 ${res.status}）`);
      }
    });

    // --- 2b. .env.local 这条红线的直接断言（本次加固的核心动机）---
    await t('.env.local 在 http 上不可读（Key 不外泄）', async () => {
      const res = await req(port, '/.env.local');
      assert.strictEqual(res.status, 404, `应 404（实际 ${res.status}）`);
      assert.ok(!/ASR_TEST_API_KEY/.test(res.body), '响应体里出现了 Key 变量名');
    });

    // --- 3. 路径穿越：解析后的相对路径必须仍在白名单前缀内 ---
    await t('路径穿越被拦：tests/../.env.local、%2e%2e、..%2f 均读不到根文件', async () => {
      const escapes = [
        '/tests/../.env.local',
        '/tests/..%2f.env.local',
        '/tests/%2e%2e/.env.local',
        '/samples/../../.env.local',
        '/../.env.local',
        '/%2e%2e/%2e%2e/Windows/win.ini',
      ];
      for (const p of escapes) {
        const res = await req(port, p);
        assert.notStrictEqual(res.status, 200, `${p} 穿越成功（实际 ${res.status}）`);
        assert.ok(!res.body.includes('ASR_TEST_API_KEY'), `${p} 读到了 .env.local`);
      }
    });

    // --- 4. Host 头校验（DNS rebinding 面）---
    await t('Host 非回环 → 403；localhost / 127.0.0.1 / [::1] → 200', async () => {
      const evil = await req(port, '/tests/stream-debug.html', { Host: 'evil.example.com' });
      assert.strictEqual(evil.status, 403, `非回环 Host 应 403（实际 ${evil.status}）`);

      const evilKey = await req(port, '/.env.local', { Host: 'attacker.test' });
      assert.notStrictEqual(evilKey.status, 200, '伪造 Host 后仍可读 .env.local');

      for (const host of ['localhost:' + port, '127.0.0.1:' + port, `[::1]:${port}`]) {
        const ok = await req(port, '/tests/stream-debug.html', { Host: host });
        assert.strictEqual(ok.status, 200, `合法 Host ${host} 应放行（实际 ${ok.status}）`);
      }
    });

    // --- 5. 畸形路径不崩服务 ---
    await t('畸形 % 编码 → 400，服务继续存活', async () => {
      const bad = await req(port, '/%zz');
      assert.strictEqual(bad.status, 400, `畸形编码应 400（实际 ${bad.status}）`);
      const after = await req(port, '/tests/stream-debug.html');
      assert.strictEqual(after.status, 200, '畸形请求后服务应仍可用');
    });
  // --- 5a. HTTP method：静态文件只回答 GET/HEAD ---
  await t('POST/PUT/DELETE → 405（带 Allow），不读文件', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await req(port, '/tests/stream-debug.html', {}, method);
      assert.strictEqual(res.status, 405, `${method} 应 405（实际 ${res.status}）`);
      assert.match(res.headers.allow, /GET/, 'Allow 头应包含 GET');
      assert.ok(!res.body.includes('流式诊断页'), `${method} 不应拿到文件内容`);
    }
    // 405 后服务继续可用
    const after = await req(port, '/tests/stream-debug.html');
    assert.strictEqual(after.status, 200);
  });

  // --- 5b. HEAD 与 GET 同形：状态码/头一致，无响应体 ---
  await t('HEAD → 200 同头无体（探活/缓存判断）', async () => {
    const head = await req(port, '/tests/stream-debug.html', {}, 'HEAD');
    const get = await req(port, '/tests/stream-debug.html');
    assert.strictEqual(head.status, 200);
    assert.strictEqual(head.headers['content-type'], get.headers['content-type']);
    assert.strictEqual(head.body, '', 'HEAD 不应有响应体');
  });

  // --- 5c. 查询串不影响白名单判定 ---
  await t('带查询串的请求正常工作（?v=1）', async () => {
    const res = await req(port, '/tests/stream-debug.html?v=1&x=2');
    assert.strictEqual(res.status, 200, '查询串不应影响路径解析');
    assert.ok(res.body.includes('流式诊断页'));
  });
  } finally {
    await srv.stop();
  }

  // --- SERVE_EXTRA_FILES：只追加精确文件，不开放目录 ---
  const extraPort = await findFreePort();
  const extraSrv = await startServer(extraPort, { SERVE_EXTRA_FILES: 'tests/p1-smoke-test.html' });
  try {
    await t('SERVE_EXTRA_FILES 只追加精确文件，同目录其他文件仍不可访问', async () => {
      const html = await req(extraPort, '/tests/p1-smoke-test.html');
      assert.strictEqual(html.status, 200, '追加的精确文件应可访问');
      const neighbor = await req(extraPort, '/tests/serve-debug.test.js');
      assert.strictEqual(neighbor.status, 404, '同目录其他文件仍不可访问');
    });
  } finally {
    await extraSrv.stop();
  }

  // --- 6. 端口占用：明确报错 + 退出码 1（不再崩栈）---
  await t('端口被占用 → 退出码 1 且 stderr 给出可操作提示', async () => {
    const busyPort = await findFreePort();
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.on('error', reject);
      blocker.listen(busyPort, '127.0.0.1', resolve);
    });
    try {
      const child = spawn(process.execPath, [SERVER, String(busyPort)], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (b) => { stderr += String(b); });
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error('未在 10s 内退出')); }, 10000);
        child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
      });
      assert.strictEqual(code, 1, `退出码应为 1（实际 ${code}）`);
      assert.match(stderr, /EADDRINUSE|已被占用/, 'stderr 未说明端口占用');
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  // --- 7. 非法端口参数：明确报错退出，不崩栈 ---
  await t('端口参数非整数 → 退出码 1 且 stderr 说明用法', async () => {
    for (const bad of ['abc', '0', '99999']) {
      const child = spawn(process.execPath, [SERVER, bad], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (b) => { stderr += String(b); });
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.kill(); reject(new Error('未在 10s 内退出')); }, 10000);
        child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
      });
      assert.strictEqual(code, 1, `端口 "${bad}" 应退出码 1（实际 ${code}）`);
      assert.match(stderr, /无效端口/, `端口 "${bad}" 的 stderr 未说明原因`);
    }
  });

  // --- 8. 端口冲突的就绪信号：无论哪个地址族被占，都不得先报就绪再退出 ---
  // 回环有两个地址族（127.0.0.1 与 ::1），冲突可能只落在其中一个上。
  // 消费方（smoke-run.js / e2e/helpers.js）以 [ready] 为就绪信号：只要打印过
  // [ready]，就必须真的有服务在监听，否则 CI 会去连一个已经退出的进程。
  await t('::1 被占而 127.0.0.1 空闲 → 不打印 [ready]，退出码 1', async () => {
    const busyPort = await findFreePort();
    const blocker = net.createServer();
    await new Promise((resolve, reject) => {
      blocker.on('error', (e) => (e.code === 'EADDRNOTAVAIL' ? resolve(e.code) : reject(e)));
      blocker.listen(busyPort, '::1', () => resolve(null));
    });
    const skipped = blocker.listening === false;
    if (!skipped) {
      try {
        const child = spawn(process.execPath, [SERVER, String(busyPort)], {
          cwd: ROOT,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (b) => { stdout += String(b); });
        child.stderr.on('data', (b) => { stderr += String(b); });
        const code = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { child.kill(); reject(new Error('未在 10s 内退出')); }, 10000);
          child.on('exit', (c) => { clearTimeout(timer); resolve(c); });
        });
        assert.strictEqual(code, 1, `退出码应为 1（实际 ${code}）`);
        assert.ok(!stdout.includes('[ready]'), '地址族冲突时不应打印 [ready]；stdout=' + stdout.slice(0, 200));
        assert.match(stderr, /EADDRINUSE|已被占用/, 'stderr 未说明端口占用');
      } finally {
        await new Promise((resolve) => blocker.close(resolve));
      }
    }
  });


  console.log('\n' + (fail === 0 ? 'ALL PASS' : fail + ' FAIL') + ` (${pass}/${pass + fail})`);
  process.exit(fail === 0 ? 0 : 1);
})();
