#!/usr/bin/env node
/**
 * Cross-platform Scrapling installer (macOS / Windows / Linux).
 *
 * Creates (or reuses) <repo>/.venv, then installs "scrapling[fetchers]".
 * Uses the OS-specific venv layout: .venv/bin/python vs .venv/Scripts/python.exe.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const venvDir = path.join(repoRoot, '.venv');
const venvPython =
  process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
const scraplingBin =
  process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'scrapling.exe')
    : path.join(venvDir, 'bin', 'scrapling');

function run(command, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: repoRoot,
        stdio: 'inherit',
        windowsHide: false,
      });
    } catch (error) {
      resolve({ ok: false, code: 1, error });
      return;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.on('error', (error) => finish({ ok: false, code: error.code === 'ENOENT' ? 127 : 1, error }));
    child.on('close', (code) => finish({ ok: code === 0, code: code ?? 1 }));
  });
}

function basePythonCandidates() {
  if (process.env.PYTHON_BIN) return [[process.env.PYTHON_BIN, []]];
  if (process.platform === 'win32') {
    return [
      ['python', []],
      ['py', ['-3']],
      ['python3', []],
    ];
  }
  return [
    ['python3', []],
    ['python', []],
  ];
}

async function main() {
  if (!fs.existsSync(venvPython)) {
    let created = false;
    for (const [command, prefix] of basePythonCandidates()) {
      console.log(`[setup] Creating virtual environment with: ${command} ${[...prefix, '-m', 'venv', '.venv'].join(' ')}`);
      const result = await run(command, [...prefix, '-m', 'venv', venvDir]);
      if (result.ok) {
        created = true;
        break;
      }
      if (result.error?.code === 'ENOENT') {
        console.warn(`[setup] "${command}" not found, trying next Python candidate...`);
        continue;
      }
      console.error(`[setup] Failed to create .venv with "${command}" (exit ${result.code}).`);
      process.exitCode = 1;
      return;
    }
    if (!created) {
      console.error(
        '[setup] No usable Python >= 3.10 found. Install Python 3.10+ and retry (Windows users can try the "py -3" launcher).',
      );
      process.exitCode = 1;
      return;
    }
  }

  console.log('[setup] Upgrading pip in .venv ...');
  let result = await run(venvPython, ['-m', 'pip', 'install', '--upgrade', 'pip']);
  if (!result.ok) {
    console.error('[setup] pip upgrade failed.');
    process.exitCode = result.code || 1;
    return;
  }

  console.log('[setup] Installing Scrapling fetchers into .venv ...');
  result = await run(venvPython, ['-m', 'pip', 'install', 'scrapling[fetchers]']);
  if (!result.ok) {
    console.error('[setup] Installing "scrapling[fetchers]" failed.');
    process.exitCode = result.code || 1;
    return;
  }

  console.log('');
  console.log('Scrapling installed in .venv.');
  console.log('AO3Reader defaults to system Google Chrome (AO3R_SCRAPLING_REAL_CHROME=1).');
  console.log('For bundled Chromium instead, run:');
  console.log(`  "${scraplingBin}" install`);
  console.log('Then set AO3R_SCRAPLING_REAL_CHROME=0 and verify with: node bin/ao3r.js setup');
}

main();
