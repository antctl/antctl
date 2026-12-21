// Spreads the hashing of a long chain over worker threads, so a million rows check in a few
// seconds (ADR-0028). Reading stays in the caller's one read transaction; only hashing moves.
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { checkPage, type ChainProblem, type Page } from './chain-page.js';

/** Below this many rows to check, starting workers costs more than it saves (may change). */
export const POOL_MIN_ROWS = 50_000;
/** The most hashing workers (may change). */
const MAX_WORKERS = 4;

const WORKER_FILE = new URL('./chain-worker.js', import.meta.url);

/** Checks pages, in workers when there are any, or in this thread. */
export class PagePool {
  private readonly pending = new Map<
    number,
    { resolve: (problems: ChainProblem[]) => void; reject: (error: Error) => void }
  >();
  private next = 0;

  private constructor(private readonly workers: Worker[]) {
    for (const worker of workers) {
      worker.on('message', (message: { n: number; problems: ChainProblem[] }) => {
        const waiting = this.pending.get(message.n);
        this.pending.delete(message.n);
        waiting?.resolve(message.problems);
      });
      worker.on('error', (error) => {
        for (const waiting of this.pending.values()) waiting.reject(error);
        this.pending.clear();
      });
    }
  }

  /**
   * Workers for `rows` rows to check, or none: for a short chain, or when the worker file isn't
   * there (the source run by the tests rather than the built app).
   */
  static open(rows: number): PagePool {
    const size = Math.min(MAX_WORKERS, availableParallelism() - 1);
    if (rows < POOL_MIN_ROWS || size < 2 || !existsSync(fileURLToPath(WORKER_FILE))) {
      return new PagePool([]);
    }
    return new PagePool(Array.from({ length: size }, () => new Worker(WORKER_FILE)));
  }

  get size(): number {
    return this.workers.length;
  }

  /** The page's breaks. */
  check(page: Page): Promise<ChainProblem[]> {
    if (this.workers.length === 0) return Promise.resolve(checkPage(page));
    const n = this.next++;
    const worker = this.workers[n % this.workers.length]!;
    return new Promise((resolve, reject) => {
      this.pending.set(n, { resolve, reject });
      worker.postMessage({ n, page });
    });
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.terminate()));
  }
}
