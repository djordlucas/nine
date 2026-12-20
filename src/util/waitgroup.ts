/** Port of sync.WaitGroup. */
export class WaitGroup {
  private count = 0;
  private waiters: Array<() => void> = [];

  add(delta: number): void {
    this.count += delta;
    if (this.count < 0) throw new Error("negative WaitGroup counter");
  }

  done(): void {
    this.add(-1);
    if (this.count === 0) {
      const ws = this.waiters.splice(0);
      for (const w of ws) w();
    }
  }

  wait(): Promise<void> {
    if (this.count === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}
