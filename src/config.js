import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.js';

export const APP_NAME = 'AO3Reader';
export const APP_VERSION = '0.1.0';

export const HARD_MIN_INTERVAL_MS = 6000;
export const DEFAULT_MIN_INTERVAL_MS = 6000;
export const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_SCRAPLING_TIMEOUT_MS = 60000;
export const DEFAULT_PORT = 4173;
export const FETCH_MODES = ['auto', 'stealthy', 'http'];

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function venvPythonPath(root = REPO_ROOT, platform = process.platform) {
  return platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
}

export function resolveScraplingPython(config) {
  if (config.scraplingPython) return config.scraplingPython;
  const venv = venvPythonPath(REPO_ROOT, process.platform);
  if (fs.existsSync(venv)) return venv;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function intFromEnv(env, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER, allowZero = false } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max || (!allowZero && value === 0)) {
    throw new AppError(
      'CONFIG_ERROR',
      `${name} must be an integer in [${min}, ${max}]${allowZero ? '' : ' (positive)'}, got "${raw}"`,
    );
  }
  return value;
}

function boolFromEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new AppError('CONFIG_ERROR', `${name} must be a boolean (1/0/true/false), got "${raw}"`);
}

export function loadConfig(env = process.env) {
  const home = os.homedir();
  const dataDir = path.resolve(env.AO3R_DATA_DIR || path.join(home, '.ao3reader'));

  const minIntervalMs = intFromEnv(env, 'AO3R_MIN_INTERVAL_MS', DEFAULT_MIN_INTERVAL_MS, {
    min: HARD_MIN_INTERVAL_MS,
    max: 60 * 60 * 1000,
  });
  const cooldownMs = intFromEnv(env, 'AO3R_COOLDOWN_MS', DEFAULT_COOLDOWN_MS, {
    min: 1000,
    max: 24 * 60 * 60 * 1000,
  });
  const fetchMode = String(env.AO3R_FETCH_MODE || 'auto').toLowerCase();
  if (!FETCH_MODES.includes(fetchMode)) {
    throw new AppError(
      'CONFIG_ERROR',
      `AO3R_FETCH_MODE must be one of ${FETCH_MODES.join(', ')}, got "${env.AO3R_FETCH_MODE}"`,
    );
  }

  const scraplingTimeoutMs = intFromEnv(
    env,
    'AO3R_SCRAPLING_TIMEOUT_MS',
    DEFAULT_SCRAPLING_TIMEOUT_MS,
    { min: 5000, max: 300000 },
  );
  const scraplingScript =
    env.AO3R_SCRAPLING_SCRIPT || path.join(REPO_ROOT, 'scripts', 'scrapling_fetch.py');
  // null = auto: prefer project .venv python (OS-specific path), else python3/python.
  const scraplingPython = env.AO3R_SCRAPLING_PYTHON
    ? String(env.AO3R_SCRAPLING_PYTHON)
    : null;

  const port = intFromEnv(
    env,
    'AO3R_PORT',
    intFromEnv(env, 'PORT', DEFAULT_PORT, { min: 0, max: 65535, allowZero: true }),
    { min: 0, max: 65535, allowZero: true },
  );
  const host = String(env.AO3R_HOST || '127.0.0.1').trim() || '127.0.0.1';

  return {
    dataDir,
    worksDir: path.join(dataDir, 'works'),
    statePath: path.join(dataDir, 'state.json'),
    lockPath: path.join(dataDir, 'fetch.lock'),
    minIntervalMs,
    cooldownMs,
    lockTimeoutMs: 240000,
    lockStaleMs: 300000,
    fetchMode,
    scraplingPython,
    scraplingScript: path.resolve(scraplingScript),
    scraplingTimeoutMs,
    scraplingHeadless: boolFromEnv(env, 'AO3R_SCRAPLING_HEADLESS', true),
    scraplingRealChrome: boolFromEnv(env, 'AO3R_SCRAPLING_REAL_CHROME', true),
    scraplingDisableResources: boolFromEnv(env, 'AO3R_SCRAPLING_DISABLE_RESOURCES', true),
    scraplingSolveCloudflare: boolFromEnv(env, 'AO3R_SCRAPLING_SOLVE_CLOUDFLARE', true),
    scraplingImpersonate: String(env.AO3R_SCRAPLING_IMPERSONATE || 'chrome').trim() || 'chrome',
    scraplingProxy: String(env.AO3R_SCRAPLING_PROXY || '').trim(),
    scraplingUserAgent: String(env.AO3R_SCRAPLING_USERAGENT || '').trim(),
    port,
    host,
    appVersion: APP_VERSION,
  };
}
