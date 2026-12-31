import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, HARD_MIN_INTERVAL_MS, DEFAULT_SCRAPLING_TIMEOUT_MS, resolveScraplingPython, venvPythonPath } from '../src/config.js';

test('config defaults and env parsing', () => {
  const config = loadConfig({ AO3R_DATA_DIR: '/tmp/ao3r-config-test' });
  assert.equal(config.minIntervalMs, HARD_MIN_INTERVAL_MS);
  assert.equal(config.fetchMode, 'auto');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.dataDir, path.resolve('/tmp/ao3r-config-test'));
  assert.equal(config.scraplingTimeoutMs, DEFAULT_SCRAPLING_TIMEOUT_MS);
  assert.match(config.scraplingScript, /scripts[\\/]scrapling_fetch\.py$/);
  assert.equal(config.scraplingPython, null);
  assert.equal(typeof resolveScraplingPython(config), 'string');
  assert.equal(config.scraplingHeadless, true);
  assert.equal(config.scraplingRealChrome, true);
  assert.equal(config.scraplingDisableResources, true);
  assert.equal(config.scraplingSolveCloudflare, true);
  assert.equal(config.scraplingImpersonate, 'chrome');

  const tuned = loadConfig({
    AO3R_DATA_DIR: '/tmp/ao3r-config-test',
    AO3R_MIN_INTERVAL_MS: '10000',
    AO3R_COOLDOWN_MS: '120000',
    AO3R_FETCH_MODE: 'stealthy',
    AO3R_PORT: '5000',
    AO3R_HOST: 'localhost',
    AO3R_SCRAPLING_TIMEOUT_MS: '45000',
    AO3R_SCRAPLING_PYTHON: '/opt/custom/python',
    AO3R_SCRAPLING_HEADLESS: '0',
    AO3R_SCRAPLING_REAL_CHROME: 'false',
    AO3R_SCRAPLING_DISABLE_RESOURCES: 'no',
    AO3R_SCRAPLING_SOLVE_CLOUDFLARE: 'no',
    AO3R_SCRAPLING_IMPERSONATE: 'safari',
    AO3R_SCRAPLING_PROXY: 'http://127.0.0.1:7890',
    AO3R_SCRAPLING_USERAGENT: 'AO3Reader/test',
  });
  assert.equal(tuned.minIntervalMs, 10000);
  assert.equal(tuned.cooldownMs, 120000);
  assert.equal(tuned.fetchMode, 'stealthy');
  assert.equal(tuned.port, 5000);
  assert.equal(tuned.host, 'localhost');
  assert.equal(tuned.scraplingTimeoutMs, 45000);
  assert.equal(tuned.scraplingPython, '/opt/custom/python');
  assert.equal(tuned.scraplingHeadless, false);
  assert.equal(tuned.scraplingRealChrome, false);
  assert.equal(tuned.scraplingDisableResources, false);
  assert.equal(tuned.scraplingSolveCloudflare, false);
  assert.equal(tuned.scraplingImpersonate, 'safari');
  assert.equal(tuned.scraplingProxy, 'http://127.0.0.1:7890');
  assert.equal(tuned.scraplingUserAgent, 'AO3Reader/test');
});

test('venv python path resolves per platform (macOS/Linux vs Windows)', () => {
  assert.ok(venvPythonPath('/repo', 'darwin').endsWith(path.join('.venv', 'bin', 'python')));
  assert.ok(venvPythonPath('/repo', 'linux').endsWith(path.join('.venv', 'bin', 'python')));
  assert.ok(venvPythonPath('/repo', 'win32').endsWith(path.join('.venv', 'Scripts', 'python.exe')));
});

test('config rejects unsafe or invalid values', () => {
  assert.throws(
    () => loadConfig({ AO3R_MIN_INTERVAL_MS: '5999' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.throws(
    () => loadConfig({ AO3R_MIN_INTERVAL_MS: 'abc' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.throws(
    () => loadConfig({ AO3R_FETCH_MODE: 'turbo' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.throws(
    () => loadConfig({ AO3R_FETCH_MODE: 'opencli' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.throws(
    () => loadConfig({ AO3R_SCRAPLING_TIMEOUT_MS: '1000' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.throws(
    () => loadConfig({ AO3R_SCRAPLING_HEADLESS: 'maybe' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.throws(
    () => loadConfig({ AO3R_PORT: '99999' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
});
