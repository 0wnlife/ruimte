import { lstat, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { ANSWER_TIMEOUT_MS, shownPath } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { AGENT_FILE_PREFIX, copyOut, devicePrefixOf } from '../disk/copy-out.ts';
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
// What all copies weigh together, whoever they are for, those still being made included; past it the ones longest out of use go.
export const INSIDE_COPIES_MAX_BYTES = 2 * 1024 * 1024 * 1024;
// Long enough to paste what was put on the clipboard after lunch.
export const INSIDE_COPY_KEEP_MS = 24 * 60 * 60 * 1000;
const PREFIX = 'ruimte-inside-copy-';
// A copy still being made is under another name, so what it weighs is not taken for the weight of a whole one.
const UNFINISHED_PREFIX = 'ruimte-inside-copying-';
/*
 * How long a copy is safe from another that needs its room: whoever got its path is about to paste, open or show it. A copy
 * made after its request was answered waits as long for the person to ask again.
 */
export const INSIDE_COPY_SAFE_MS = 10 * 60 * 1000;
// Far longer than a copy takes to make or an agent's file to open, so what is left by then belongs to a run that stopped.
const LEFT_OVER_MS = 60 * 60 * 1000;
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

/* What a finished copy weighs, which never changes again, and when it was last handed out. */
interface HeldCopy {
    bytes: number;
    usedAt: number;
}

export interface InsideCopiesOptions {
    /* The daemon's `$RUIMTE_HOME`, which tells the copies it made for a device from those of another daemon. */
    home: string;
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
 * with the daemon's maintenance, and when its project leaves its environment. One that has to make room for another goes
 * earlier, but never within `INSIDE_COPY_SAFE_MS`: then the new copy is refused.
 */
export class InsideCopies {
    readonly devicePrefix: string;
    private readonly temp: string;
    private readonly now: () => number;
    private readonly maxTotalBytes: number;
    private readonly kept = new Map<string, KeptCopy>();
    // By file and version, so a second request for one that is still being copied waits for that copy.
    private readonly running = new Map<string, Promise<string>>();
    // The finished copies by their folder, as the disk had them at the last look.
    private readonly held = new Map<string, HeldCopy>();
    // What the copies being made have claimed so far, which is on the disk or about to be.
    private claimed = 0;
    // Copies somebody else made and still reads, by their folder.
    private readonly inUse = new Set<string>();
    // The claims one after another, so copies made side by side never take the same room.
    private claims: Promise<void> = Promise.resolve();

    constructor(options: InsideCopiesOptions) {
        this.devicePrefix = devicePrefixOf(options.home);
        this.temp = options.temp ?? tmpdir();
        this.now = options.now ?? Date.now;
        this.maxTotalBytes = options.maxTotalBytes ?? INSIDE_COPIES_MAX_BYTES;
    }

    /*
     * The copy of `real` inside `fs`, a kept one while the file there is unchanged and the copy still on the machine. One that
     * takes longer than a client waits goes on, and the next request finds it. `maxBytes` is for a look that is not worth a
     * large copy, and comes from a client, so it only ever lowers the limit.
     */
    async copy(fs: ProjectFs, real: string, asked: { maxBytes?: number } = {}): Promise<string> {
        const maxBytes = Math.min(asked.maxBytes ?? INSIDE_COPY_MAX_BYTES, INSIDE_COPY_MAX_BYTES);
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

    /* Keeps the folder of a copy made elsewhere from every sweep until the answer is called. */
    hold(folder: string): () => void {
        this.inUse.add(folder);

        return () => void this.inUse.delete(folder);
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

    /* Removes the copies past their time, also those an earlier run left, and those longest out of use until the rest fits. */
    async sweep({ signal }: { signal?: AbortSignal } = {}): Promise<Reclaimed> {
        const reclaimed: Reclaimed = { files: 0, bytes: 0 };
        const take = async (folder: string, bytes: number): Promise<void> => {
            await this.remove(folder);
            reclaimed.files += 1;
            reclaimed.bytes += bytes;
        };

        // The copies of files an agent handed a tool are gone as soon as they are open, but where a system keeps an open file.
        // One made for a device is held for as long as the device reads it, so only one this daemon left when it was killed is taken.
        // A copy an earlier run did not finish is of no use to anybody either.
        for (const holder of await this.holders([AGENT_FILE_PREFIX, this.devicePrefix, UNFINISHED_PREFIX])) {
            if (!this.inUse.has(holder.folder) && holder.usedAt < this.now() - LEFT_OVER_MS && !signal?.aborted) {
                await take(holder.folder, await bytesIn(holder.folder));
            }
        }
        await this.look();
        for (const [folder, { bytes, usedAt }] of [...this.held]) {
            if (usedAt < this.now() - INSIDE_COPY_KEEP_MS && !signal?.aborted) {
                await take(folder, bytes);
            }
        }
        while (this.weight() > this.maxTotalBytes && !signal?.aborted) {
            const oldest = this.oldestToSpare();

            if (oldest === null) {
                break;
            }

            await take(oldest, this.held.get(oldest)!.bytes);
        }

        return reclaimed;
    }

    /* What all copies weigh, those being made included. */
    private weight(): number {
        return [...this.held.values()].reduce((total, { bytes }) => total + bytes, this.claimed);
    }

    /* The copy longest out of use that may go for another; null when each was handed out too short ago. */
    private oldestToSpare(): string | null {
        const [oldest] = [...this.held].sort(([, left], [, right]) => left.usedAt - right.usedAt);

        return oldest === undefined || oldest[1].usedAt > this.now() - INSIDE_COPY_SAFE_MS ? null : oldest[0];
    }

    /* Counts bytes of a copy being made before they are written, once there is room for them. */
    private claim(bytes: number): Promise<void> {
        const claim = this.claims.then(() => this.makeRoom(bytes));

        // Whoever claimed hears that it was refused; the next one only waits for the answer.
        this.claims = claim.catch(() => undefined);

        return claim;
    }

    private async makeRoom(bytes: number): Promise<void> {
        while (this.weight() + bytes > this.maxTotalBytes) {
            const oldest = this.oldestToSpare();

            if (oldest === null) {
                throw new InsideCopyError(
                    'copy-refused',
                    `The files copied out of environments in the last minutes leave no room for another: at most ${Math.round(this.maxTotalBytes / 1024 / 1024)} MiB together. Try again in a few minutes.`
                );
            }

            await this.remove(oldest);
        }
        this.claimed += bytes;
    }

    /* Learns which finished copies the disk has, also those of an earlier run. */
    private async look(): Promise<void> {
        const known = [...this.held.keys()];
        const found = new Map((await this.holders([PREFIX])).map(({ folder, usedAt }) => [folder, usedAt]));

        for (const folder of known.filter((candidate) => !found.has(candidate))) {
            this.held.delete(folder);
        }
        for (const [folder, usedAt] of found) {
            if (!known.includes(folder)) {
                const bytes = await bytesIn(folder);

                // One finished meanwhile says itself what it weighs.
                if (!this.held.has(folder)) {
                    this.held.set(folder, { bytes, usedAt });
                }
            }
        }
    }

    private start(id: string, work: () => Promise<string>): Promise<string> {
        const running = work().finally(() => this.running.delete(id));

        this.running.set(id, running);

        return running;
    }

    private async make(fs: ProjectFs, real: string, key: string, version: string, maxBytes: number): Promise<string> {
        // First, so what is past its time takes no room, and what an earlier run left is counted.
        await this.sweep();

        let claimed = 0;
        const release = (): void => {
            this.claimed -= claimed;
            claimed = 0;
        };

        try {
            const made = await this.copied(fs, real, maxBytes, async (bytes) => {
                await this.claim(bytes);
                claimed += bytes;
            });

            release();
            this.held.set(dirname(made.path), { bytes: made.bytes, usedAt: this.now() });
            await this.touch(dirname(made.path));
            this.keep(key, { path: made.path, version, owedUntil: 0 });

            return made.path;
        } finally {
            release();
        }
    }

    /* A finished copy under the name of its project, and what it weighs. */
    private async copied(fs: ProjectFs, real: string, maxBytes: number, claim: (bytes: number) => Promise<void>): Promise<{ path: string; bytes: number }> {
        const made = await copyOut(fs, real, this.temp, {
            maxBytes,
            maxEntries: INSIDE_COPY_MAX_ENTRIES,
            // A link inside leads somewhere else on the machine, so it stays out of the copy rather than refusing all of it.
            links: 'skip',
            refuse: (message) => new InsideCopyError('copy-refused', message),
            claim,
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

        return { path, bytes: made.bytes };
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

        const folder = dirname(kept.path);
        const held = this.held.get(folder);

        // Handed out from here on, so no other copy takes its room while it is looked at. One that is not held is being removed.
        if (held === undefined) {
            return null;
        }
        held.usedAt = this.now();
        if ((await stat(kept.path).catch(() => null)) === null) {
            return null;
        }

        kept.owedUntil = 0;
        this.keep(key, kept);
        await this.touch(folder);

        return kept.path;
    }

    private owe(key: string, path: string): void {
        const kept = this.kept.get(key);

        if (kept?.path === path) {
            kept.owedUntil = this.now() + INSIDE_COPY_SAFE_MS;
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
    private async touch(folder: string): Promise<void> {
        const at = new Date(this.now());
        await utimes(folder, at, at);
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
        // Before it is gone, so nobody else counts on it or picks it to go.
        this.held.delete(folder);
        await bestEffort('old copy out of an environment', rm(folder, { recursive: true, force: true }));
    }
}
