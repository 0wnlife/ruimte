import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { settled, supportsRecursive, SYSTEM_WATCH, type DirectoryWatcher, type Settled, type WatchSeams } from '@adecore/agents';
import { MatchBurst } from './inside-glob.ts';

// A save, a checkout and an install all touch many files at once; one batch per burst is enough.
const SETTLE_MS = 200;
// How long the names that come in share what matching them may cost. By time and not until it is quiet, since names no server asked about never end in a batch.
const MATCH_BURST_MS = 1_000;
// A checkout can touch thousands of files. Leave room for other projects' disk work.
const STAT_CONCURRENCY = 32;

/* A file that appeared, changed or went, with the protocol's numbers: created 1, changed 2, deleted 3. */
export interface FileChange {
    path: string;
    type: 1 | 2 | 3;
}

/* What stands at a path, null for nothing. A rejection says it could not be asked, and the path is left out. */
export type StatPath = (path: string) => Promise<'file' | 'directory' | null>;

export async function statPath(path: string): Promise<'file' | 'directory' | null> {
    try {
        return (await lstat(path)).isDirectory() ? 'directory' : 'file';
    } catch {
        return null;
    }
}

interface ProjectFileWatcherOptions {
    folder: string;
    /* Whether a path is worth reporting; a build writing into a folder no server asked about never reaches the batch. */
    wants(path: string, burst: MatchBurst): boolean;
    onChanges(changes: FileChange[], burst: MatchBurst): void;
    platform?: NodeJS.Platform;
    seams?: WatchSeams;
    stat?: StatPath;
    /* Whether a directory lies apart from every tree the platform watches in one call, so it takes a watch of its own. */
    apart?(directory: string): boolean;
}

/*
 * Watches the files of a project for the language servers that asked to hear about them. A platform that
 * watches a tree in one call gets one watch on the folder; elsewhere a watch costs a descriptor per
 * directory, so the folder and the directories of the open documents are watched. Events collect for a
 * short burst (`settled`, driven by the events themselves) and leave as one batch.
 */
export class ProjectFileWatcher {
    private readonly options: ProjectFileWatcherOptions;
    private readonly seams: WatchSeams;
    private readonly recursive: boolean;
    private readonly stat: StatPath;
    private readonly watchers = new Map<string, DirectoryWatcher>();
    /* Directories whose failed watch was opened again at once; one that fails after that waits for the next document. */
    private readonly reopened = new Set<string>();
    /* The paths that moved in the burst, and whether the platform called one of its events a rename. */
    private readonly touched = new Map<string, boolean>();
    private readonly settle: Settled;
    /* What matching may still cost, and the end of the second it is for. */
    private burst = new MatchBurst();
    private stopBurst: (() => void) | null = null;
    private flushing = false;
    private queued = false;
    private closed = false;

    constructor(options: ProjectFileWatcherOptions) {
        this.options = options;
        this.seams = options.seams ?? SYSTEM_WATCH;
        this.recursive = supportsRecursive(options.platform ?? process.platform);
        this.stat = options.stat ?? statPath;
        this.settle = settled(this.seams, SETTLE_MS, () => this.flush());
        this.watchDirectory(options.folder);
    }

    /* The directory of an open document, watched on a platform that does not watch a tree. A watch that failed is tried again. */
    addDirectory(directory: string): void {
        this.reopened.clear();
        this.watchDirectory(this.options.folder);

        if (!this.recursive || this.options.apart?.(directory) === true) {
            this.watchDirectory(directory);
        }
    }

    close(): void {
        this.closed = true;
        this.settle.stop();
        this.stopBurst?.();
        for (const watcher of this.watchers.values()) {
            watcher.close();
        }
        this.watchers.clear();
        this.touched.clear();
    }

    private watchDirectory(directory: string): void {
        if (this.closed || this.watchers.has(directory)) {
            return;
        }
        try {
            const watcher = this.seams.watch(directory, { recursive: this.recursive }, (event, filename) => this.heard(directory, event, filename));
            this.watchers.set(directory, watcher);
            watcher.on('error', () => {
                if (this.watchers.get(directory) !== watcher) {
                    return;
                }

                this.watchers.delete(directory);
                watcher.close();

                if (!this.reopened.has(directory)) {
                    this.reopened.add(directory);
                    this.watchDirectory(directory);
                }
            });
        } catch {
            // A folder that cannot be watched leaves its servers on what they read themselves.
        }
    }

    private heard(directory: string, event: string, filename: string | null): void {
        if (filename === null) {
            return;
        }
        const path = join(directory, filename);
        // A file that is written again within a burst was already asked about.
        const wanted = this.touched.has(path) || this.options.wants(path, this.burst);

        this.timeBurst();
        if (!wanted) {
            return;
        }
        this.touched.set(path, (this.touched.get(path) ?? false) || event === 'rename');
        this.settle.nudge();
    }

    /* A second after what matching may cost was first drawn on, it may cost as much again. */
    private timeBurst(): void {
        if (!this.burst.used || this.stopBurst !== null) {
            return;
        }
        this.stopBurst = this.seams.schedule(() => {
            this.burst = new MatchBurst();
            this.stopBurst = null;
        }, MATCH_BURST_MS);
    }

    private async flush(): Promise<void> {
        // A slow stat from an earlier save must not undo the deletion that followed it.
        if (this.flushing) {
            this.queued = true;

            return;
        }

        this.flushing = true;

        try {
            do {
                this.queued = false;
                await this.readChanges();
            } while (this.queued && !this.closed);
        } finally {
            this.flushing = false;
        }
    }

    private async readChanges(): Promise<void> {
        const touched = [...this.touched];
        this.touched.clear();
        const changes: FileChange[] = [];

        for (let i = 0; i < touched.length && !this.closed; i += STAT_CONCURRENCY) {
            const batch = touched.slice(i, i + STAT_CONCURRENCY);

            await Promise.all(
                batch.map(async ([path, renamed]) => {
                    const found = await this.stat(path).catch(() => 'unknown' as const);

                    if (found === 'directory' || found === 'unknown') {
                        return;
                    }

                    changes.push({ path, type: found === null ? 3 : renamed ? 1 : 2 });
                })
            );
        }

        if (!this.closed && changes.length > 0) {
            this.options.onChanges(
                changes.sort((a, b) => a.path.localeCompare(b.path)),
                this.burst
            );
            this.timeBurst();
        }
    }
}
