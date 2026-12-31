import os from 'node:os';
import path from 'node:path';
import { AppError } from './errors.js';

export const APP_NAME = 'AO3Reader';
export const APP_VERSION = '0.1.0';

export const HARD_MIN_INTERVAL_MS = 6000;
export const DEFAULT_MIN_INTERVAL_MS = 6000;
export const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;
export const DEFAULT_HTTP_TIMEOUT_MS = 30000;
export const DEFAULT_OPENCLI_TIMEOUT_MS = 120000;
export const DEFAULT_OPENCLI_CONNECT_TIMEOUT_SEC = 8;
export const DEFAULT_PORT = 4173;
export const FETCH_MODES = ['auto', 'opencli', 'http'];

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

export function buildUserAgent(contact) {
  const base = `${APP_NAME}/${APP_VERSION} (personal read-only archive; low-frequency)`;
  const trimmed = String(contact || '').trim();
  if (trimmed) return `${base} (+contact: ${trimmed})`;
  return `${base} (+set AO3R_CONTACT to add contact)`;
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

  const httpTimeoutMs = intFromEnv(env, 'AO3R_HTTP_TIMEOUT_MS', DEFAULT_HTTP_TIMEOUT_MS, {
    min: 1000,
    max: 120000,
  });
  const opencliTimeoutMs = intFromEnv(env, 'AO3R_OPENCLI_TIMEOUT_MS', DEFAULT_OPENCLI_TIMEOUT_MS, {
    min: 5000,
    max: 600000,
  });
  const opencliConnectTimeoutSec = intFromEnv(
    env,
    'AO3R_OPENCLI_CONNECT_TIMEOUT_SEC',
    DEFAULT_OPENCLI_CONNECT_TIMEOUT_SEC,
    { min: 1, max: 45 },
  );
  const port = intFromEnv(env, 'AO3R_PORT', intFromEnv(env, 'PORT', DEFAULT_PORT, { min: 0, max: 65535, allowZero: true }), {
    min: 0,
    max: 65535,
    allowZero: true,
  });
  const host = String(env.AO3R_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const contact = String(env.AO3R_CONTACT || '').trim();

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
    contact,
    userAgent: buildUserAgent(contact),
    httpTimeoutMs,
    opencliBin: String(env.AO3R_OPENCLI_BIN || 'opencli'),
    opencliAdapterPath:
      env.AO3R_OPENCLI_ADAPTER_PATH ||
      path.join(home, '.opencli', 'clis', 'ao3', 'page.js'),
    opencliConnectTimeoutSec,
    opencliTimeoutMs,
    port,
    host,
    appVersion: APP_VERSION,
  };
}
