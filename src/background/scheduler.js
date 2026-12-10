// Adaptive concurrency scheduler with cancellation and 429 rate-limit backoff.

export class AdaptiveScheduler {
  constructor({ maxConcurrency = 4, minLaunchGapMs = 120 } = {}) {
    this.maxConcurrency = Math.max(1, maxConcurrency);
    this.effectiveConcurrency = this.maxConcurrency;
    this.minLaunchGapMs = Math.max(0, minLaunchGapMs);
    this.inflight = 0;
    this.lastLaunchAt = 0;
    this.lastRateLimitAt = 0;
    this.cooldownUntil = 0;
    this.consecutiveOk = 0;
    this.backoffStep = 0;
    this.queue = [];
    this.drainTimer = null;
  }

  setMaxConcurrency(value) {
    const next = Math.max(1, Math.min(20, Math.round(Number(value) || 4)));
    this.maxConcurrency = next;
    this.effectiveConcurrency = Math.min(this.effectiveConcurrency, next);
    if (this.backoffStep === 0) this.effectiveConcurrency = next;
    this.pump();
  }

  setMinLaunchGap(ms) {
    this.minLaunchGapMs = Math.max(0, Math.min(2000, Math.round(Number(ms) || 0)));
  }

  schedule(taskFn, { priority = 0, signal = null } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      const entry = { taskFn, priority, signal, resolve, reject, settled: false };
      const onAbort = () => {
        if (entry.settled) return;
        entry.settled = true;
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry.cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      // Insert maintaining descending priority order (higher priority runs first).
      let inserted = false;
      for (let i = 0; i < this.queue.length; i += 1) {
        if (priority > this.queue[i].priority) {
          this.queue.splice(i, 0, entry);
          inserted = true;
          break;
        }
      }
      if (!inserted) this.queue.push(entry);
      this.pump();
    });
  }

  reportSuccess() {
    this.consecutiveOk += 1;
    if (this.backoffStep > 0 && this.consecutiveOk >= 4) {
      this.backoffStep = Math.max(0, this.backoffStep - 1);
      this.effectiveConcurrency = Math.min(
        this.maxConcurrency,
        Math.max(1, this.effectiveConcurrency + 1)
      );
      this.consecutiveOk = 0;
    }
  }

  reportRateLimit(retryAfterMs = 0) {
    const now = Date.now();
    this.consecutiveOk = 0;
    // Deduplicate simultaneous 429s from the same concurrent wave so backoff doesn't jump multiple steps at once.
    if (now - this.lastRateLimitAt >= 400 || this.backoffStep === 0) {
      this.backoffStep = Math.min(5, this.backoffStep + 1);
      this.effectiveConcurrency = Math.max(1, Math.floor(this.effectiveConcurrency / 2));
      this.lastRateLimitAt = now;
    }
    const baseDelay = retryAfterMs > 0 ? retryAfterMs : Math.min(10000, 1200 * (2 ** (this.backoffStep - 1)));
    const jitter = Math.floor(Math.random() * 300);
    this.cooldownUntil = Math.max(this.cooldownUntil, now + baseDelay + jitter);
  }

  pump() {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    while (this.inflight < this.effectiveConcurrency && this.queue.length > 0) {
      const now = Date.now();
      const waitForCooldown = this.cooldownUntil - now;
      const waitForGap = this.lastLaunchAt ? (this.lastLaunchAt + this.minLaunchGapMs - now) : 0;
      const delay = Math.max(waitForCooldown, waitForGap);
      if (delay > 0) {
        this.drainTimer = setTimeout(() => {
          this.drainTimer = null;
          this.pump();
        }, delay);
        return;
      }

      const entry = this.queue.shift();
      if (!entry || entry.settled) continue;
      if (entry.signal?.aborted) {
        entry.settled = true;
        entry.cleanup();
        entry.reject(new DOMException('Aborted', 'AbortError'));
        continue;
      }

      this.inflight += 1;
      this.lastLaunchAt = Date.now();

      Promise.resolve()
        .then(() => entry.taskFn())
        .then(
          value => {
            this.reportSuccess();
            if (!entry.settled) {
              entry.settled = true;
              entry.cleanup();
              entry.resolve(value);
            }
          },
          error => {
            if (error?.isRateLimit || error?.status === 429) {
              this.reportRateLimit(error.retryAfterMs || 0);
            }
            if (!entry.settled) {
              entry.settled = true;
              entry.cleanup();
              entry.reject(error);
            }
          }
        )
        .finally(() => {
          this.inflight -= 1;
          this.pump();
        });
    }
  }
}
