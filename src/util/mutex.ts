/** Port of sync.Mutex: withLock runs fn while holding the lock. */
export class Mutex {
  private chain: Promise<void> = Promise.resolve();

  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    const prev = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  get locked(): boolean {
    return this.chain !== Promise.resolve();
  }
}
