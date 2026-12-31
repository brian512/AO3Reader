/**
 * Cross-process AO3 request gate.
 *
 * Guarantees:
 *   - at most one outbound AO3 attempt at a time (file lock, held across fetch)
 *   - at least minIntervalMs between attempt starts (persisted in state.json)
 *   - a 429/403 cooldown blocks all subsequent attempts until cooldown expires
 *
 * Cache hits never touch this module.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

const DEFAULT_LOCK_POLL_MS = 100;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function defaultState() {
  return {
    schemaVersion: 1,
    lastAttemptAtMs: null,
    lastVia: null,
    lastOutcome: null,
    lastErrorCode: null,
    cooldownUntilMs: null,
    cooldownCode: null,
    updatedAtMs: null,
  };
}

function iso(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

export class RateLimiter {
  constructor(options = {}) {
    if (!options.statePath || !options.lockPath) {
      throw new Error('RateLimiter requires statePath and lockPath');
    }
    this.statePath = options.statePath;
    this.lockPath = options.lockPath;
    this.minIntervalMs = options.minIntervalMs ?? 6000;
    this.cooldownMs = options.cooldownMs ?? 15 * 60 * 1000;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 240000;
    this.lockStaleMs = options.lockStaleMs ?? 300000;
    this.lockPollMs = options.lockPollMs ?? DEFAULT_LOCK_POLL_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.isPidAlive = options.isPidAlive ?? isPidAlive;
  }

  async readState() {
    let raw;
    try {
      raw = await fs.readFile(this.statePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return defaultState();
      throw error;
    }
    try {
      const parsed = JSON.parse(raw);
      return { ...defaultState(), ...parsed };
    } catch {
      return defaultState();
    }
  }

  async writeState(state) {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await fs.rename(tmpPath, this.statePath);
  }

  async acquireLock() {
    await fs.mkdir(path.dirname(this.lockPath), { recursive: true });
    const startedAt = this.now();
    for (;;) {
      try {
        const handle = await fs.open(this.lockPath, 'wx');
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, acquiredAtMs: this.now() }),
            'utf8',
          );
        } finally {
          await handle.close();
        }
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }

      let lockInfo = null;
      try {
        lockInfo = JSON.parse(await fs.readFile(this.lockPath, 'utf8'));
      } catch {
        lockInfo = null;
      }
      const lockAge = lockInfo?.acquiredAtMs != null ? this.now() - lockInfo.acquiredAtMs : Infinity;
      const ownerAlive = lockInfo ? this.isPidAlive(lockInfo.pid) : false;
      if (!lockInfo || lockAge > this.lockStaleMs || !ownerAlive) {
        await fs.unlink(this.lockPath).catch(() => {});
        continue;
      }
      if (this.now() - startedAt > this.lockTimeoutMs) {
        throw new AppError(
          'LOCK_TIMEOUT',
          'Another AO3 fetch is still running; try again shortly.',
        );
      }
      await this.sleep(this.lockPollMs);
    }
  }

  async releaseLock() {
    await fs.unlink(this.lockPath).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async withLock(fn) {
    await this.acquireLock();
    try {
      return await fn();
    } finally {
      await this.releaseLock();
    }
  }

  /**
   * Must be called while holding the lock. Waits for the rate slot, checks
   * cooldown, then records the attempt start BEFORE any network request.
   */
  async waitForSlot({ via = null } = {}) {
    const state = await this.readState();
    const now = this.now();

    if (state.cooldownUntilMs != null && state.cooldownUntilMs > now) {
      const code = state.cooldownCode === 'PLATFORM_BLOCKED' ? 'PLATFORM_BLOCKED' : 'RATE_LIMITED';
      const remaining = state.cooldownUntilMs - now;
      const seconds = Math.ceil(remaining / 1000);
      throw new AppError(
        code,
        `AO3 request is cooling down after a previous ${state.cooldownCode || code} response; retry after ${new Date(
          state.cooldownUntilMs,
        ).toISOString()}.`,
        { retryAtMs: state.cooldownUntilMs, retryAfterMs: remaining },
      );
    }

    let waitedMs = 0;
    if (state.lastAttemptAtMs != null) {
      const nextAllowedAtMs = state.lastAttemptAtMs + this.minIntervalMs;
      if (nextAllowedAtMs > now) {
        waitedMs = nextAllowedAtMs - now;
        await this.sleep(waitedMs);
      }
    }

    const attemptAt = this.now();
    const nextState = {
      ...state,
      lastAttemptAtMs: attemptAt,
      lastVia: via,
      lastOutcome: 'in_flight',
      lastErrorCode: null,
      updatedAtMs: attemptAt,
    };
    await this.writeState(nextState);
    return { waitedMs, attemptAt };
  }

  /**
   * Record how the attempt ended. A 429 / 403 enters cooldown; other outcomes
   * leave the lastAttemptAtMs clock in place so the next attempt still waits.
   */
  async recordOutcome({ via = null, outcome, code = null, retryAfterMs = null } = {}) {
    const state = await this.readState();
    const now = this.now();
    const next = {
      ...state,
      lastVia: via ?? state.lastVia,
      lastOutcome: outcome || 'error',
      lastErrorCode: code,
      updatedAtMs: now,
    };
    if (outcome === 'rate_limited' || outcome === 'blocked') {
      const cooldownMs = Math.max(this.cooldownMs, Number(retryAfterMs) || 0);
      const until = Math.max(state.cooldownUntilMs || 0, now + cooldownMs);
      next.cooldownUntilMs = until;
      next.cooldownCode = outcome === 'blocked' ? 'PLATFORM_BLOCKED' : 'RATE_LIMITED';
    } else if (state.cooldownUntilMs != null && state.cooldownUntilMs <= now) {
      next.cooldownUntilMs = null;
      next.cooldownCode = null;
    }
    await this.writeState(next);
    return next;
  }

  async status() {
    const state = await this.readState();
    const now = this.now();
    const cooldownActive = state.cooldownUntilMs != null && state.cooldownUntilMs > now;
    const intervalNext = state.lastAttemptAtMs != null ? state.lastAttemptAtMs + this.minIntervalMs : 0;
    const nextAllowedAtMs = Math.max(cooldownActive ? state.cooldownUntilMs : 0, intervalNext);
    const waitingMs = Math.max(0, nextAllowedAtMs - now);
    return {
      minIntervalMs: this.minIntervalMs,
      cooldownMs: this.cooldownMs,
      lastAttemptAt: iso(state.lastAttemptAtMs),
      lastVia: state.lastVia,
      lastOutcome: state.lastOutcome,
      lastErrorCode: state.lastErrorCode,
      coolingDown: cooldownActive,
      cooldownUntil: cooldownActive ? iso(state.cooldownUntilMs) : null,
      cooldownCode: cooldownActive ? state.cooldownCode : null,
      nextAllowedAt: waitingMs > 0 ? iso(nextAllowedAtMs) : null,
      retryAfterMs: waitingMs,
    };
  }
}
