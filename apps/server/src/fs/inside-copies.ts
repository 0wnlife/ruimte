import { readdir, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { bestEffort } from '../best-effort.ts';
import { copyOut } from '../disk/copy-out.ts';
import { cacheKey } from '../disk/fs-place.ts';
import type { ProjectFs } from '../disk/project-fs.ts';

// A copy a person reveals, previews or puts on the clipboard; past this it goes to the project's own files panel instead.
export const INSIDE_COPY_MAX_BYTES = 512 * 1024 * 1024;
export const INSIDE_COPY_MAX_ENTRIES = 10_000;
// Long enough to paste what was put on the clipboard after lunch; a copy is taken away at the next copy after it.
export const INSIDE_COPY_KEEP_MS = 24 * 60 * 60 * 1000;
const PREFIX = 'ruimte-inside-';
// Quick Look follows the focus row by row, so the last few copies are kept to show again without copying.
const REUSED = 64;

export class InsideCopyError extends CodedError<'copy-refused'> {}

interface KeptCopy {
    path: string;
    /* The size and mtime inside when it was copied: a file changed since gets a fresh copy. */
    version: string;
}

export interface InsideCopiesOptions {
    temp?: string;
    now?: () => number;
}

/*
 * The copies on the machine of files and folders of projects inside an environment, for what reads only the machine's
 * disk: its file manager, Quick Look, the clipboard and a browser. A copy is a snapshot and never written back, so a
 * person edits the project's own file only in Ruimte. Copies older than `INSIDE_COPY_KEEP_MS` are removed when the
 * next copy is made, never on a clock, also those an earlier run of the daemon left: a copy outlives a restart, since
 * what was put on the clipboard is pasted whenever a person gets to it.
 */
export class InsideCopies {
    private readonly temp: string;
    private readonly now: () => number;
    private readonly kept = new Map<string, KeptCopy>();

    constructor(options: InsideCopiesOptions = {}) {
        this.temp = options.temp ?? tmpdir();
        this.now = options.now ?? Date.now;
    }

    /* The copy of `real` inside `fs`, a kept one while the file there is unchanged and the copy still on the machine. */
    async copy(fs: ProjectFs, real: string): Promise<string> {
        const { kind, size, mtimeMs } = await fs.stat(real);
        const key = cacheKey(fs.place, real);
        const version = `${kind}:${size}:${mtimeMs}`;
        const kept = this.kept.get(key);
        // A folder is copied again every time: its own mtime says nothing of a file deeper in it.
        if (kept !== undefined && kept.version === version && kind !== 'directory' && (await stat(kept.path).catch(() => null)) !== null) {
            this.keep(key, kept);
            await this.touch(kept.path);
            return kept.path;
        }
        await this.sweep();
        const { path } = await copyOut(fs, real, this.temp, {
            maxBytes: INSIDE_COPY_MAX_BYTES,
            maxEntries: INSIDE_COPY_MAX_ENTRIES,
            // A link inside leads somewhere else on the machine, so it stays out of the copy rather than refusing all of it.
            links: 'skip',
            refuse: (message) => new InsideCopyError('copy-refused', message),
            prefix: PREFIX
        });
        await this.touch(path);
        this.keep(key, { path, version });
        return path;
    }

    /* Only what may be shown again without copying: a copy forgotten or replaced here may be on the clipboard, so only its age removes it. */
    private keep(key: string, copy: KeptCopy): void {
        this.kept.delete(key);
        this.kept.set(key, copy);
        for (const oldest of this.kept.keys()) {
            if (this.kept.size <= REUSED) {
                break;
            }
            this.kept.delete(oldest);
        }
    }

    /* The mtime of a copy's own folder says when it was last handed out, which a later run of the daemon reads too. */
    private async touch(path: string): Promise<void> {
        const at = new Date(this.now());
        await utimes(dirname(path), at, at);
    }

    private async sweep(): Promise<void> {
        const cutoff = this.now() - INSIDE_COPY_KEEP_MS;
        const names = await readdir(this.temp).catch(() => [] as string[]);
        for (const name of names.filter((candidate) => candidate.startsWith(PREFIX))) {
            const folder = join(this.temp, name);
            const found = await stat(folder).catch(() => null);
            if (found !== null && found.mtimeMs < cutoff) {
                await bestEffort('old copy out of an environment', rm(folder, { recursive: true, force: true }));
            }
        }
    }
}
