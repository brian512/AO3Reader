import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectEnvironment } from '../src/fetchers.js';
import {
  ensureServeEnvironment,
  formatEnvironmentSummary,
  guidanceForIssue,
  runSetupInstaller,
} from '../src/environment.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

const baseConfig = {
  scraplingPython: '/fake/python',
  scraplingScript: '/fake/scrapling_fetch.py',
  scraplingTimeoutMs: 5000,
  scraplingHeadless: true,
  scraplingRealChrome: true,
  scraplingDisableResources: true,
  scraplingSolveCloudflare: true,
  scraplingImpersonate: 'chrome',
  scraplingProxy: '',
  scraplingUserAgent: '',
};

const goodCheckPayload = JSON.stringify({
  ok: true,
  python: '3.11.15',
  pythonOk: true,
  scraplingVersion: '0.5.4',
  browser: { mode: 'real_chrome', available: true, path: '/Applications/Google Chrome.app' },
  issues: [],
});

const goodReport = () => ({
  ok: true,
  checks: {
    node: { ok: true, version: '24.0.0', required: '>=22' },
    python: { ok: true, path: '/fake/python', version: '3.11.15', required: '>=3.10' },
    script: { ok: true, path: '/fake/scrapling_fetch.py' },
    scrapling: { ok: true, version: '0.5.4' },
    browser: { ok: true, mode: 'real_chrome', path: '/Applications/Google Chrome.app' },
  },
  issues: [],
});

const missingScraplingReport = () => ({
  ok: false,
  checks: {
    node: { ok: true, version: '24.0.0', required: '>=22' },
    python: { ok: true, path: '/fake/python', version: '3.11.15', required: '>=3.10' },
    script: { ok: true, path: '/fake/scrapling_fetch.py' },
    scrapling: { ok: false, version: null },
    browser: { ok: true, mode: 'real_chrome', path: '/Applications/Google Chrome.app' },
  },
  issues: [
    {
      code: 'scrapling_missing',
      message: '当前 Python 环境未安装 Scrapling',
      autoInstallable: true,
    },
  ],
});

test('inspectEnvironment passes when Node/Python/Scrapling/browser are present', async () => {
  let captured = null;
  const report = await inspectEnvironment(baseConfig, {
    existsSyncImpl: () => true,
    execImpl: async (file, args, options) => {
      captured = { file, args, options };
      return { stdout: goodCheckPayload, stderr: '' };
    },
  });
  assert.equal(report.ok, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.checks.node.ok, true);
  assert.equal(report.checks.python.version, '3.11.15');
  assert.equal(report.checks.scrapling.version, '0.5.4');
  assert.equal(report.checks.browser.ok, true);
  assert.deepEqual(captured.args, ['/fake/scrapling_fetch.py', '--check']);
  assert.equal(captured.file, '/fake/python');
  assert.equal(
    formatEnvironmentSummary(report),
    `Node ${process.versions.node} · Python 3.11.15 · Scrapling 0.5.4 · Chrome 可用`,
  );
});

test('inspectEnvironment reports missing Scrapling and missing browser with installability', async () => {
  const payload = JSON.stringify({
    ok: false,
    python: '3.11.15',
    pythonOk: true,
    scraplingVersion: null,
    browser: { mode: 'bundled', available: false, hint: 'Bundled Chromium 未安装' },
    issues: [
      { code: 'scrapling_missing', message: 'Scrapling is not installed: ModuleNotFoundError' },
      { code: 'browser_missing', message: 'Bundled Chromium 未安装' },
    ],
    error: { kind: 'unavailable', message: 'Scrapling is not installed' },
  });
  const report = await inspectEnvironment(baseConfig, {
    existsSyncImpl: () => true,
    execImpl: async () => ({ stdout: payload, stderr: '' }),
  });
  assert.equal(report.ok, false);
  const codes = report.issues.map((issue) => issue.code);
  assert.ok(codes.includes('scrapling_missing'));
  assert.ok(codes.includes('browser_missing'));
  assert.equal(
    report.issues.find((issue) => issue.code === 'scrapling_missing').autoInstallable,
    true,
  );
  assert.equal(
    report.issues.find((issue) => issue.code === 'browser_missing').autoInstallable,
    false,
  );
  assert.match(guidanceForIssue({ code: 'scrapling_missing' }), /npm run setup/);
  assert.match(guidanceForIssue({ code: 'browser_missing' }), /GOOGLE|Chrome|AO3R_SCRAPLING_REAL_CHROME/i);
});

test('inspectEnvironment flags old Node, missing Python and invalid check output', async () => {
  const oldNode = await inspectEnvironment(baseConfig, {
    nodeVersion: '18.19.0',
    existsSyncImpl: () => true,
    execImpl: async () => ({ stdout: goodCheckPayload, stderr: '' }),
  });
  assert.equal(oldNode.ok, false);
  assert.equal(oldNode.checks.node.ok, false);
  assert.ok(oldNode.issues.some((issue) => issue.code === 'node_version'));

  const missingPython = await inspectEnvironment(baseConfig, {
    existsSyncImpl: () => false,
    execImpl: async () => {
      throw new Error('should not run');
    },
  });
  assert.equal(missingPython.ok, false);
  assert.ok(missingPython.issues.some((issue) => issue.code === 'python_missing'));
  assert.equal(
    missingPython.issues.find((issue) => issue.code === 'python_missing').autoInstallable,
    false,
  );

  const badOutput = await inspectEnvironment(baseConfig, {
    existsSyncImpl: () => true,
    execImpl: async () => ({ stdout: 'not json', stderr: 'python crashed' }),
  });
  assert.equal(badOutput.ok, false);
  assert.ok(badOutput.issues.some((issue) => issue.code === 'check_failed'));

  const pythonOld = await inspectEnvironment(baseConfig, {
    existsSyncImpl: () => true,
    execImpl: async () => ({
      stdout: JSON.stringify({
        ok: false,
        python: '3.9.18',
        pythonOk: false,
        scraplingVersion: null,
        browser: { mode: 'real_chrome', available: true },
        issues: [{ code: 'python_version', message: 'Python >= 3.10 is required, got 3.9.18' }],
      }),
      stderr: '',
    }),
  });
  assert.ok(pythonOld.issues.some((issue) => issue.code === 'python_version'));
  assert.equal(pythonOld.checks.python.ok, false);
});

test('ensureServeEnvironment logs success and does not install when ready', async () => {
  const logs = [];
  let installCalled = 0;
  const result = await ensureServeEnvironment(baseConfig, {
    env: {},
    log: (text) => logs.push(text),
    warn: (text) => logs.push(text),
    inspect: async () => goodReport(),
    runInstall: async () => {
      installCalled += 1;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.installed, false);
  assert.equal(installCalled, 0);
  assert.match(logs.join(''), /环境检查通过/);
  assert.match(logs.join(''), /Scrapling 0\.5\.4/);
});

test('ensureServeEnvironment auto-installs missing Scrapling then re-checks', async () => {
  const logs = [];
  const reports = [missingScraplingReport(), goodReport()];
  let inspectCalls = 0;
  let installCalled = 0;
  const result = await ensureServeEnvironment(baseConfig, {
    env: {},
    log: (text) => logs.push(text),
    warn: (text) => logs.push(text),
    inspect: async () => reports[Math.min(inspectCalls++, reports.length - 1)],
    runInstall: async () => {
      installCalled += 1;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.installed, true);
  assert.equal(installCalled, 1);
  assert.equal(inspectCalls, 2);
  const text = logs.join('');
  assert.match(text, /环境检查发现问题/);
  assert.match(text, /scrapling_missing|未安装 Scrapling/);
  assert.match(text, /开始运行 npm run setup/);
  assert.match(text, /依赖安装完成，环境检查通过/);
});

test('ensureServeEnvironment respects AO3R_AUTO_INSTALL=0 and guides manual install', async () => {
  const logs = [];
  let installCalled = 0;
  const result = await ensureServeEnvironment(baseConfig, {
    env: { AO3R_AUTO_INSTALL: '0' },
    log: (text) => logs.push(text),
    warn: (text) => logs.push(text),
    inspect: async () => missingScraplingReport(),
    runInstall: async () => {
      installCalled += 1;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.installed, false);
  assert.equal(installCalled, 0);
  const text = logs.join('');
  assert.match(text, /已通过 AO3R_AUTO_INSTALL=0 关闭自动安装/);
  assert.match(text, /修复建议/);
  assert.match(text, /运行 npm run setup/);
  assert.match(text, /WebUI 仍会启动/);
});

test('ensureServeEnvironment reports failed install and keeps guidance', async () => {
  const logs = [];
  const result = await ensureServeEnvironment(baseConfig, {
    env: {},
    log: (text) => logs.push(text),
    warn: (text) => logs.push(text),
    inspect: async () => missingScraplingReport(),
    runInstall: async () => ({ ok: false, code: 1 }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.installed, false);
  const text = logs.join('');
  assert.match(text, /自动安装失败（退出码 1）/);
  assert.match(text, /修复建议/);
});

test('installer and docs are cross-platform (macOS + Windows)', async () => {
  const setupSource = await fs.readFile(path.join(repoRoot, 'scripts', 'setup-scrapling.js'), 'utf8');
  assert.match(setupSource, /Scripts/);
  assert.match(setupSource, /python\.exe/);
  assert.match(setupSource, /scrapling\.exe/);
  assert.match(setupSource, /'py', \['-3'\]/);
  assert.doesNotMatch(setupSource, /\/bin\/sh/);

  const pkg = JSON.parse(await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.setup, 'node scripts/setup-scrapling.js');

  const envSource = await fs.readFile(path.join(repoRoot, 'src', 'environment.js'), 'utf8');
  assert.match(envSource, /process\.execPath/);
  assert.doesNotMatch(envSource, /spawn\('sh'/);

  const bridgeSource = await fs.readFile(
    path.join(repoRoot, 'scripts', 'scrapling_fetch.py'),
    'utf8',
  );
  assert.match(bridgeSource, /chrome\.exe/);
  assert.match(bridgeSource, /LOCALAPPDATA/);
  assert.match(bridgeSource, /scrapling\.exe/);

  assert.equal(typeof runSetupInstaller, 'function');
});
