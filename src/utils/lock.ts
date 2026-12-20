export class AsyncLock {
  private locked = false;
  private waiters: Array<() => void> = [];

  tryAcquire(): (() => void) | null {
    if (this.locked) return null;
    this.locked = true;
    return this.createRelease();
  }

  acquire(timeoutMs?: number): Promise<(() => void) | null> {
    if (!this.locked) {
      this.locked = true;
      return Promise.resolve(this.createRelease());
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onGrant = () => {
        if (settled) {
          this.releaseNext();
          return;
        }
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(this.createRelease());
      };

      this.waiters.push(onGrant);

      if (timeoutMs !== undefined && timeoutMs >= 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const idx = this.waiters.indexOf(onGrant);
          if (idx >= 0) this.waiters.splice(idx, 1);
          resolve(null);
        }, timeoutMs);
      }
    });
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const release = (await this.acquire())!;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseNext();
    };
  }

  private releaseNext(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.locked = false;
    }
  }
}
