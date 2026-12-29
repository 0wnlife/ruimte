import { lstat, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { ANSWER_TIMEOUT_MS, shownPath } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { AGENT_FILE_PREFIX, copyOut, DEVICE_FILE_PREFIX } from '../disk/copy-out.ts';
import { cacheKey, type FsPlace } from '../disk/fs-place.ts';
import { insideOwnerOf } from '../disk/inside-path.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { FsKind, ProjectFs } from '../disk/project-fs.ts';
import type { WorkPlaces } from '../environments/work-places.ts';
import { errorText } from '../error-text.ts';
import type { Reclaimed } from '../maintenance/maintenance.ts';
import { withinLimit } from '../timers.ts';

// A copy a person reveals, previews or puts on the clipboard; past this it goes to the project's own files panel instead.
export const INSIDE_COPY_MAX_BYTES = 512 * 1024 * 1024;
export const INSIDE_COPY_MAX_ENTRIES = 10_000;
// What all copies weigh together, whoever they are for; past it the ones longest out of use go.
export const INSIDE_COPIES_MAX_BYTES = 2 * 1024 * 1024 * 1024;
// Long enough to paste what was put on the clipboard after lunch.
export const INSIDE_COPY_KEEP_MS = 24 * 60 * 60 * 1000;
const PREFIX = 'ruimte-inside-copy-';
// A copy still being made is under another name, so what it weighs is not taken for the weight of a whole one.
const UNFINISHED_PREFIX = 'ruimte-inside-copying-';
// How long a folder copied after its request was answered waits for the person to ask again.
const OWED_MS = 10 * 60 * 1000;
// Quick Look follows the focus row by row, so the last few copies are kept to show again without copying.
const REUSED = 64;

export class InsideCopyError extends CodedError<'copy-refused' | 'copy-running'> {}

interface KeptCopy {
    path: string;
    /* The size and mtime inside when it was copied: a file changed since gets a fresh copy. */
    version: string;
    /* Until when a copy nobody got as an answer, since it took too long, is the answer to the same question asked again. */
    owedUntil: number;
}

/* A folder in the temporary one that holds one copy. */
interface Holder {
    folder: string;
    usedAt: number;
}

export interface InsideCopiesOptions {
    temp?: string;
    now?: () => number;
    /* What all copies weigh together. */
    maxTotalBytes?: number;
}

/* What the project of a place has its copies' folders named after, so they are found again after a restart. */
function prefixOf(place: PlaceKey): string {
    return `${PREFIX}${insideOwnerOf(place)}-`;
}

function placeKeyOf(place: FsPlace): PlaceKey {
    if (place.kind === 'machine') {
        throw new InsideCopyError('copy-refused', 'What this machine has itself needs no copy');
    }

    return place.id;
}

/* What a folder holds. A file that goes meanwhile weighs nothing. */
async function bytesIn(folder: string): Promise<number> {
    const names = await readdir(folder, { recursive: true }).catch(() => [] as string[]);
    let total = 0;

    for (const name of names) {
        const found = await lstat(join(folder, name)).catch(() => null);

        total += found?.isFile() ? found.size : 0;
    }

    return total;
}

/*
 * The copies on the machine of files and folders of projects inside an environment, for what reads only the machine's
 * disk: its file manager, Quick Look, the clipboard and a browser. A copy is a snapshot and never written back, so a
 * person edits the project's own file only in Ruimte. A copy outlives a restart, since what was put on the clipboard is
 * pasted whenever a person gets to it. It goes `INSIDE_COPY_KEEP_MS` after it was last handed out, with the next copy or
 * with the daemon's maintenance, earlier when all of them weigh too much, and when its project leaves its environment.
 */
export class InsideCopies {
    private readonly temp: string;
    private readonly now: () => number;
    private readonly maxTotalBytes: number;
    private readonly kept = new Map<string, KeptCopy>();
    // By file and version, so a second request for one that is still being copied waits for that copy.
    private readonly running = new Map<string, Promise<string>>();
    // What each finished copy weighs, which never changes again.
    private readonly weights = new Map<string, number>();

    constructor(options: InsideCopiesOptions = {}) {
        this.temp = options.temp ?? tmpdir();
        this.now = options.now ?? Date.now;
        this.maxTotalBytes = options.maxTotalBytes ?? INSIDE_COPIES_MAX_BYTES;
    }

    /*
     * The copy of `real` inside `fs`, a kept one while the file there is unchanged and the copy still on the machine. One that
     * takes longer than a client waits goes on, and the next request finds it. `maxBytes` is for a look that is not worth a
     * large copy.
     */
    async copy(fs: ProjectFs, real: string, { maxBytes = INSIDE_COPY_MAX_BYTES }: { maxBytes?: number } = {}): Promise<string> {
        const { kind, size, mtimeMs } = await fs.stat(real);

        if (kind === 'file' && size > maxBytes) {
            throw new InsideCopyError('copy-refused', `${shownPath(real)} is too large to copy out of its environment for this`);
        }

        const key = cacheKey(fs.place, real);
        const version = `${kind}:${size}:${mtimeMs}`;
        // By its limit too, so a request for a smaller copy never refuses one that may be larger.
        const id = `${key}\0${version}\0${maxBytes}`;
        const running =
            this.running.get(id) ?? this.start(id, async () => (await this.reused(key, version, kind)) ?? (await this.make(fs, real, key, version, maxBytes)));

        return await withinLimit(running, ANSWER_TIMEOUT_MS, () => {
            void running.then(
                (path) => this.owe(key, path),
                (e) => console.warn(`A copy out of an environment that took long failed: ${errorText(e)}`)
            );

            return new InsideCopyError('copy-running', `${shownPath(real)} is still being copied out of its environment. Try again in a moment.`);
        });
    }

    /* Removes the copies of each project that leaves its environment, until the answer is called. */
    follow(work: Pick<WorkPlaces, 'holds' | 'onMove'>): () => void {
        return work.onMove((place) => {
            if (!work.holds(place)) {
                void this.forget(place);
            }
        });
    }

    /* Removes the copies of a project whose files are no longer reached through its environment. */
    async forget(place: PlaceKey): Promise<void> {
        for (const { folder } of await this.holders([prefixOf(place)])) {
            await this.remove(folder);
        }
    }

    /* Removes the copies past their time, also those an earlier run left, and the oldest until the rest weighs little enough. */
    async sweep({ signal, spared }: { signal?: AbortSignal; spared?: string } = {}): Promise<Reclaimed> {
        const reclaimed: Reclaimed = { files: 0, bytes: 0 };
        const take = async ({ folder }: Holder, bytes: number): Promise<void> => {
            await this.remove(folder);
            reclaimed.files += 1;
            reclaimed.bytes += bytes;
        };
        const cutoff = this.now() - INSIDE_COPY_KEEP_MS;
        let total = 0;

        // The copies of files an agent handed a tool are gone as soon as they are open, but where a system keeps an open file.
        // One made for a device goes with its action, but for a daemon that was killed meanwhile.
        // A copy an earlier run did not finish is of no use to anybody either.
        for (const holder of await this.holders([AGENT_FILE_PREFIX, DEVICE_FILE_PREFIX, UNFINISHED_PREFIX])) {
            if (holder.usedAt < cutoff && !signal?.aborted) {
                await take(holder, await bytesIn(holder.folder));
            }
        }
        // The one used last first, so what does not fit any more is what nobody asked for longest.
        for (const holder of (await this.holders([PREFIX])).sort((left, right) => right.usedAt - left.usedAt)) {
            if (signal?.aborted) {
                break;
            }

            const bytes = this.weights.get(holder.folder) ?? (await bytesIn(holder.folder));

            this.weights.set(holder.folder, bytes);
            total += bytes;
            if (holder.folder !== spared && (holder.usedAt < cutoff || total > this.maxTotalBytes)) {
                await take(holder, bytes);
                total -= bytes;
            }
        }

        return reclaimed;
    }

    private start(id: string, work: () => Promise<string>): Promise<string> {
        const running = work().finally(() => this.running.delete(id));

        this.running.set(id, running);

        return running;
    }

    private async make(fs: ProjectFs, real: string, key: string, version: string, maxBytes: number): Promise<string> {
        const made = await copyOut(fs, real, this.temp, {
            maxBytes,
            maxEntries: INSIDE_COPY_MAX_ENTRIES,
            // A link inside leads somewhere else on the machine, so it stays out of the copy rather than refusing all of it.
            links: 'skip',
            refuse: (message) => new InsideCopyError('copy-refused', message),
            prefix: UNFINISHED_PREFIX
        });
        const unfinished = dirname(made.path);
        const folder = join(this.temp, `${prefixOf(placeKeyOf(fs.place))}${basename(unfinished).slice(UNFINISHED_PREFIX.length)}`);
        const path = join(folder, basename(made.path));

        try {
            await rename(unfinished, folder);
        } catch (e) {
            await made.remove();
            throw e;
        }

        this.weights.set(folder, made.bytes);
        await this.touch(path);
        this.keep(key, { path, version, owedUntil: 0 });
        await this.sweep({ spared: folder });

        return path;
    }

    /*
     * The copy a person got before, while the file is unchanged. A folder is copied again every time, since its own mtime says
     * nothing of a file deeper in it, but for the one copy that came too late to be an answer.
     */
    private async reused(key: string, version: string, kind: FsKind): Promise<string | null> {
        const kept = this.kept.get(key);

        if (kept === undefined || kept.version !== version || (kind === 'directory' && kept.owedUntil <= this.now())) {
            return null;
        }
        if ((await stat(kept.path).catch(() => null)) === null) {
            return null;
        }

        kept.owedUntil = 0;
        this.keep(key, kept);
        await this.touch(kept.path);

        return kept.path;
    }

    private owe(key: string, path: string): void {
        const kept = this.kept.get(key);

        if (kept?.path === path) {
            kept.owedUntil = this.now() + OWED_MS;
        }
    }

    /* Only what may be shown again without copying: a copy forgotten or replaced here may be on the clipboard, so it stays on the disk. */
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

    private async holders(prefixes: readonly string[]): Promise<Holder[]> {
        const names = await readdir(this.temp).catch(() => [] as string[]);
        const holders: Holder[] = [];

        for (const name of names.filter((candidate) => prefixes.some((prefix) => candidate.startsWith(prefix)))) {
            const folder = join(this.temp, name);
            const found = await lstat(folder).catch(() => null);

            if (found?.isDirectory()) {
                holders.push({ folder, usedAt: found.mtimeMs });
            }
        }

        return holders;
    }

    private async remove(folder: string): Promise<void> {
        this.weights.delete(folder);
        await bestEffort('old copy out of an environment', rm(folder, { recursive: true, force: true }));
    }
}
