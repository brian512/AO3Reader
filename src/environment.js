/**
 * Service startup environment check + guided auto-install.
 *
 * Cross-platform (macOS / Windows / Linux): the installer is a Node script
 * (`scripts/setup-scrapling.js`) so it works without /bin/sh.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO_ROOT, venvPythonPath } from './config.js';
import { inspectEnvironment } from './fetchers.js';

export const SETUP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'setup-scrapling.js');

function scraplingBinPath() {
  const binDir = process.platform === 'win32' ? 'Scripts' : 'bin';
  const binName = process.platform === 'win32' ? 'scrapling.exe' : 'scrapling';
  return path.join(REPO_ROOT, '.venv', binDir, binName);
}

export function runSetupInstaller({ env = process.env, log = (text) => process.stderr.write(text) } = {}) {
  return new Promise((resolve) => {
    if (!fs.existsSync(SETUP_SCRIPT)) {
      log(`[ao3r] 安装脚本不存在: ${SETUP_SCRIPT}\n`);
      resolve({ ok: false, code: -1 });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(process.execPath, [SETUP_SCRIPT], {
        cwd: REPO_ROOT,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      log(`[ao3r] 无法启动安装脚本: ${error.message}\n`);
      finish({ ok: false, code: -1 });
      return;
    }
    child.stdout.on('data', (chunk) => log(String(chunk)));
    child.stderr.on('data', (chunk) => log(String(chunk)));
    child.on('error', (error) => {
      log(`[ao3r] 安装脚本启动失败: ${error.message}\n`);
      finish({ ok: false, code: -1 });
    });
    child.on('close', (code) => finish({ ok: code === 0, code: code ?? -1 }));
  });
}

export function formatEnvironmentSummary(report) {
  const checks = report?.checks || {};
  const parts = [];
  if (checks.node) parts.push(`Node ${checks.node.version}`);
  if (checks.python?.version) {
    parts.push(`Python ${checks.python.version}`);
  } else if (checks.python?.ok) {
    parts.push('Python 可用');
  }
  if (checks.scrapling?.version) parts.push(`Scrapling ${checks.scrapling.version}`);
  if (checks.browser) {
    const label = checks.browser.mode === 'bundled' ? 'Chromium' : 'Chrome';
    parts.push(`${label} ${checks.browser.ok ? '可用' : '缺失'}`);
  }
  return parts.join(' · ');
}

export function guidanceForIssue(issue) {
  switch (issue.code) {
    case 'node_version':
      return '请升级 Node.js 到 >= 22 后重新启动服务。';
    case 'python_missing':
      return '请安装 Python >= 3.10（确保 python3 / python 可用），然后运行 npm run setup。';
    case 'python_version':
      return '请安装 Python >= 3.10 并重新创建 .venv（npm run setup）。';
    case 'scrapling_missing':
      return '运行 npm run setup（scripts/setup-scrapling.js）自动安装 Scrapling 到项目 .venv。';
    case 'browser_missing':
      return `请安装 Google Chrome；或运行 "${scraplingBinPath()}" install 并把 AO3R_SCRAPLING_REAL_CHROME 设为 0。`;
    case 'bridge_missing':
      return '请恢复仓库中的 scripts/scrapling_fetch.py。';
    default:
      return '运行 node bin/ao3r.js setup 查看详情，或手动执行 npm run setup。';
  }
}

export async function ensureServeEnvironment(config, options = {}) {
  const env = options.env || process.env;
  const log = options.log || ((text) => process.stdout.write(text));
  const warn = options.warn || ((text) => process.stderr.write(text));
  const inspect = options.inspect || inspectEnvironment;
  const autoInstall = options.autoInstall ?? env.AO3R_AUTO_INSTALL !== '0';
  const runInstall =
    options.runInstall || (() => runSetupInstaller({ env, log: warn }));

  let report = await inspect(config);
  if (report.ok) {
    log(`[ao3r] 环境检查通过：${formatEnvironmentSummary(report)}\n`);
    return { ok: true, installed: false, report };
  }

  warn('[ao3r] 环境检查发现问题：\n');
  for (const issue of report.issues) warn(`  - ${issue.message}\n`);

  const installable = report.issues.filter((issue) => issue.autoInstallable);
  let installed = false;
  if (autoInstall && installable.length > 0) {
    log('[ao3r] 检测到可自动安装的缺失依赖，开始运行 npm run setup（scripts/setup-scrapling.js）...\n');
    const result = await runInstall(config);
    if (!result.ok) warn(`[ao3r] 自动安装失败（退出码 ${result.code}）。\n`);
    else installed = true;
    report = await inspect(config);
    if (report.ok) {
      log(`[ao3r] 依赖安装完成，环境检查通过：${formatEnvironmentSummary(report)}\n`);
      return { ok: true, installed: true, report };
    }
    warn('[ao3r] 自动安装后仍未满足全部依赖：\n');
    for (const issue of report.issues) warn(`  - ${issue.message}\n`);
  } else if (!autoInstall && installable.length > 0) {
    warn('[ao3r] 已通过 AO3R_AUTO_INSTALL=0 关闭自动安装。\n');
  }

  warn('[ao3r] 修复建议：\n');
  for (const issue of report.issues) warn(`  - [${issue.code}] ${guidanceForIssue(issue)}\n`);
  warn('[ao3r] WebUI 仍会启动（本地缓存阅读可用），但抓取依赖未就绪。\n');
  return { ok: false, installed, report };
}

export { venvPythonPath };
