import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RateLimiter } from '../src/rate-limit.js';

async function tempLimiter(options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ao3r-rl-'));
  const limiter = new RateLimiter({
    statePath: path.join(dir, 'state.json'),
    lockPath: path.join(dir, 'fetch.lock'),
    minIntervalMs: 6000,
    cooldownMs: 60000,
    ...options,
  });
  return { dir, limiter };
}

test('enforces minimum interval across calls using persisted state', async () => {
  let now = 1_000_000;
  const sleeps = [];
  const { dir, limiter } = await tempLimiter({
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  });
  try {
    const first = await limiter.withLock(() =>
      limiter.waitForSlot({ via: 'http' }).then(async (slot) => {
        await limiter.recordOutcome({ via: 'http', outcome: 'ok' });
        return slot;
      }),
    );
    assert.equal(first.waitedMs, 0);
    assert.equal(first.attemptAt, 1_000_000);

    const second = await limiter.withLock(() =>
      limiter.waitForSlot({ via: 'stealthy' }).then(async (slot) => {
        await limiter.recordOutcome({ via: 'stealthy', outcome: 'ok' });
        return slot;
      }),
    );
    assert.equal(second.waitedMs, 6000);
    assert.equal(second.attemptAt, 1_006_000);
    assert.deepEqual(sleeps, [6000]);

    const status = await limiter.status();
    assert.equal(status.lastAttemptAt, new Date(1_006_000).toISOString());
    assert.equal(status.lastVia, 'stealthy');
    assert.equal(status.retryAfterMs, 6000);
    assert.equal(status.coolingDown, false);

    // A fresh limiter instance reads the same persisted state.
    const reloaded = new RateLimiter({
      statePath: limiter.statePath,
      lockPath: limiter.lockPath,
      minIntervalMs: 6000,
      cooldownMs: 60000,
      now: () => now + 1000,
      sleep: async () => {
        throw new Error('should not sleep in status');
      },
    });
    const reloadedStatus = await reloaded.status();
    assert.equal(reloadedStatus.retryAfterMs, 5000);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('429/403 cooldown blocks fast and respects Retry-After longer than default', async () => {
  let now = 2_000_000;
  const { dir, limiter } = await tempLimiter({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  try {
    await limiter.withLock(() =>
      limiter.waitForSlot({ via: 'http' }).then(() =>
        limiter.recordOutcome({
          via: 'http',
          outcome: 'rate_limited',
          code: 'RATE_LIMITED',
          retryAfterMs: 120000,
        }),
      ),
    );
    const status = await limiter.status();
    assert.equal(status.coolingDown, true);
    assert.equal(status.cooldownCode, 'RATE_LIMITED');
    assert.equal(status.retryAfterMs, 120000);

    now += 10000;
    await assert.rejects(
      limiter.withLock(() => limiter.waitForSlot({ via: 'http' })),
      (error) =>
        error.code === 'RATE_LIMITED' &&
        error.exitCode === 3 &&
        error.retryAtMs === 2_120_000 &&
        error.retryAfterMs === 110000,
    );

    // A second shorter block cannot shorten the existing cooldown.
    await limiter.recordOutcome({
      via: 'http',
      outcome: 'blocked',
      code: 'PLATFORM_BLOCKED',
      retryAfterMs: 0,
    });
    now = 2_120_001;
    const allowed = await limiter.withLock(() => limiter.waitForSlot({ via: 'http' }));
    assert.equal(allowed.waitedMs, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('blocked cooldown surfaces PLATFORM_BLOCKED and exit code 4', async () => {
  const { dir, limiter } = await tempLimiter({ cooldownMs: 60000 });
  try {
    await limiter.recordOutcome({
      via: 'http',
      outcome: 'blocked',
      code: 'PLATFORM_BLOCKED',
      retryAfterMs: null,
    });
    await assert.rejects(
      limiter.withLock(() => limiter.waitForSlot({ via: 'http' })),
      (error) => error.code === 'PLATFORM_BLOCKED' && error.exitCode === 4,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('file lock serializes concurrent holders and cleans stale locks', async () => {
  const { dir, limiter } = await tempLimiter({ lockPollMs: 5 });
  try {
    const events = [];
    const first = limiter.withLock(async () => {
      events.push('first-in');
      await new Promise((resolve) => setTimeout(resolve, 40));
      events.push('first-out');
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = limiter.withLock(async () => {
      events.push('second-in');
    });
    await Promise.all([first, second]);
    assert.deepEqual(events, ['first-in', 'first-out', 'second-in']);

    // Dead owner pid -> lock treated as stale.
    await fs.writeFile(
      limiter.lockPath,
      JSON.stringify({ pid: 999999999, acquiredAtMs: Date.now() }),
    );
    await limiter.acquireLock();
    await limiter.releaseLock();
    await assert.rejects(fs.access(limiter.lockPath), { code: 'ENOENT' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
