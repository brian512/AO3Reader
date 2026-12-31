import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadConfig, buildUserAgent, HARD_MIN_INTERVAL_MS } from '../src/config.js';

test('config defaults and env parsing', () => {
  const config = loadConfig({ AO3R_DATA_DIR: '/tmp/ao3r-config-test' });
  assert.equal(config.minIntervalMs, HARD_MIN_INTERVAL_MS);
  assert.equal(config.fetchMode, 'auto');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.dataDir, path.resolve('/tmp/ao3r-config-test'));
  assert.match(config.userAgent, /AO3Reader\/0\.1\.0/);
  assert.match(config.userAgent, /AO3R_CONTACT/);

  const tuned = loadConfig({
    AO3R_DATA_DIR: '/tmp/ao3r-config-test',
    AO3R_MIN_INTERVAL_MS: '10000',
    AO3R_COOLDOWN_MS: '120000',
    AO3R_FETCH_MODE: 'http',
    AO3R_CONTACT: 'reader@example.org',
    AO3R_PORT: '5000',
    AO3R_HOST: 'localhost',
  });
  assert.equal(tuned.minIntervalMs, 10000);
  assert.equal(tuned.cooldownMs, 120000);
  assert.equal(tuned.fetchMode, 'http');
  assert.match(tuned.userAgent, /contact: reader@example\.org/);
  assert.equal(tuned.port, 5000);
  assert.equal(tuned.host, 'localhost');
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
    () => loadConfig({ AO3R_PORT: '99999' }),
    (error) => error.code === 'CONFIG_ERROR',
  );
  assert.equal(buildUserAgent(''), 'AO3Reader/0.1.0 (personal read-only archive; low-frequency) (+set AO3R_CONTACT to add contact)');
});
