import type { BurstConfig } from '@autobook/shared';

export class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrency: number) {
    this.available = Math.max(1, maxConcurrency);
  }

  async acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    return () => this.release();
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available += 1;
    }
  }
}

export class BurstController {
  private paymentSemaphore: AsyncSemaphore;

  constructor(private config: BurstConfig) {
    this.paymentSemaphore = new AsyncSemaphore(config.maxConcurrentPaymentRenders);
  }

  updateConfig(config: BurstConfig): void {
    this.config = config;
    this.paymentSemaphore = new AsyncSemaphore(config.maxConcurrentPaymentRenders);
  }

  computeWaveDelayMs(rankIndex: number): number {
    if (this.config.mode !== 'priority_waves' || this.config.waveDelayMs <= 0) {
      return 0;
    }
    const waveIndex = Math.floor(rankIndex / Math.max(1, this.config.waveSize));
    return waveIndex * this.config.waveDelayMs;
  }

  async withPaymentSlot<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.paymentSemaphore.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
