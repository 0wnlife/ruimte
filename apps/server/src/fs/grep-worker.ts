import { matchLines, type GrepSource, type GrepWorkerMessage, type GrepWorkerRequest } from './grep-lines.ts';
import { readSearchable } from './searchable.ts';

/*
 * The search without ripgrep, on a thread of its own: a pattern that backtracks without end holds
 * this thread and never the daemon's, and `grep-thread.ts` ends it by terminating the worker.
 */
declare const self: Worker;

function post(message: GrepWorkerMessage): void {
    self.postMessage(message);
}

async function* filesOf(source: GrepSource): AsyncGenerator<{ path: string; content: string }> {
    if (source.kind === 'text') {
        yield source;
        return;
    }
    for (const path of source.paths) {
        const content = await readSearchable(source.root, path);
        if (content !== null) {
            yield { path, content };
        }
    }
}

async function search(request: GrepWorkerRequest): Promise<boolean> {
    const pattern = new RegExp(request.pattern, request.flags);
    let found = 0;
    for await (const { path, content } of filesOf(request.source)) {
        if (found >= request.limit) {
            return true;
        }
        const matches = matchLines(path, content, pattern, request.limit - found);
        if (matches.length > 0) {
            found += matches.length;
            post({ kind: 'file', matches });
        }
    }
    return found >= request.limit;
}

self.onmessage = (event: MessageEvent<GrepWorkerRequest>) => {
    search(event.data).then(
        (truncated) => post({ kind: 'done', truncated }),
        (e: unknown) => post({ kind: 'failed', message: e instanceof Error ? e.message : String(e) })
    );
};
