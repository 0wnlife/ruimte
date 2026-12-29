import { cancellableTimeout } from '@adecore/utils/async';
import type { FsGrepMatch } from '@ruimte/contracts';
import { COMPILED } from '../version.ts';
import type { GrepSource, GrepWorkerMessage, GrepWorkerRequest } from './grep-lines.ts';

// Past this a search without ripgrep answers with what it found so far.
const BUDGET_MS = 10_000;

// `scripts/compile.ts` bundles the worker as an entry point of its own, which a binary finds by its place under `src`.
const WORKER_URL = COMPILED ? './fs/grep-worker.ts' : new URL('./grep-worker.ts', import.meta.url).href;

/* Starts the clock of a search: `stop` ends it, and what this returns cancels the clock. */
export type GrepBudget = (stop: () => void) => () => void;

/* How one part of a search ended: every file searched, the limit reached, or the time of the whole search up. */
export type GrepEnd = 'searched' | 'limit' | 'stopped';

interface Part {
    onMatches(matches: FsGrepMatch[]): void;
    settle(end: GrepEnd | Error): void;
}

/*
 * One search with JavaScript's regular expressions on a thread of its own, under one budget. A pattern that backtracks
 * without end never yields, so only terminating its thread stops it, and it never holds the daemon's. Its parts run one
 * after another; `end` lets go of the thread and must always be called.
 */
export class GrepThread {
    private readonly worker = new Worker(WORKER_URL);
    private readonly pattern: RegExp;
    private readonly cancelBudget: () => void;
    private part: Part | null = null;
    private isStopped = false;

    constructor(pattern: RegExp, budget: GrepBudget = (stop) => cancellableTimeout(BUDGET_MS, stop)) {
        this.pattern = pattern;
        this.worker.onmessage = (event: MessageEvent<GrepWorkerMessage>) => this.hear(event.data);
        this.worker.onerror = (event) => this.settle(new Error(event.message));
        this.cancelBudget = budget(() => {
            this.isStopped = true;
            this.worker.terminate();
            this.settle('stopped');
        });
    }

    /* Whether the time of the search is up, for a caller that reads what it searches. */
    get stopped(): boolean {
        return this.isStopped;
    }

    /* Searches one source, telling each file's hits as they come. */
    search(source: GrepSource, limit: number, onMatches: (matches: FsGrepMatch[]) => void): Promise<GrepEnd> {
        if (this.isStopped) {
            return Promise.resolve('stopped');
        }

        return new Promise((resolve, reject) => {
            this.part = { onMatches, settle: (end) => (end instanceof Error ? reject(end) : resolve(end)) };
            this.worker.postMessage({ source, pattern: this.pattern.source, flags: this.pattern.flags, limit } satisfies GrepWorkerRequest);
        });
    }

    end(): void {
        this.cancelBudget();
        this.worker.terminate();
    }

    private hear(message: GrepWorkerMessage): void {
        if (message.kind === 'file') {
            this.part?.onMatches(message.matches);
        } else if (message.kind === 'done') {
            this.settle(message.truncated ? 'limit' : 'searched');
        } else {
            this.settle(new Error(message.message));
        }
    }

    private settle(end: GrepEnd | Error): void {
        const part = this.part;

        this.part = null;
        part?.settle(end);
    }
}
