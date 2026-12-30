import { posix, win32 } from 'node:path';
import type { Schedule } from '@adecore/agents';
import type { SpawnChatProcess } from '@adecore/agents/chat';
import { ProjectFsError } from '../disk/fs-error.ts';
import type { FsPlace } from '../disk/fs-place.ts';
import { isBelow, isSegment, type PathFlavor } from '../disk/paths.ts';
import type { PortReach } from '../disk/port-reach.ts';
import {
    collectRun,
    READ_CHUNK,
    type FsListing,
    type FsName,
    type FsStat,
    type ListOptions,
    type ProjectFs,
    type RunOptions,
    type RunResult,
    type ShownFolder,
    type SpawnOptions,
    type SpawnResult,
    type Unwatch,
    type WatchListener,
    type WriteOptions
} from '../disk/project-fs.ts';
import { insideCommand } from './boot.ts';
import { RESULTS } from './guest-frames.ts';
import { GUEST_OP_TIMEOUT_MS, GuestLink, notAsked, type GuestLinkOptions } from './guest-link.ts';
import { base64, GUEST_CHUNK, GuestRuns } from './guest-runs.ts';
import { GuestWatches } from './guest-watches.ts';
import { guestArgs } from './guest.ts';

// A copy or a folder of packages takes as long as it is large.
const GUEST_LONG_OP_TIMEOUT_MS = 5 * 60_000;

// More names than a folder anyone works in holds; past it the guest is making them up.
const MAX_NAMES = 1_000_000;

export interface GuestFsOptions extends GuestLinkOptions {
    place: FsPlace;
}

/* A project's files inside an environment, asked of the file guest there (`guest.ts`) over one exec (`guest-link.ts`). */
export class GuestFs implements ProjectFs, PortReach {
    readonly place: FsPlace;
    /* Settles once the guest answers; rejects with why when it ends first or takes too long. */
    readonly ready: Promise<void>;
    private readonly link: GuestLink;
    private readonly runs: GuestRuns;
    private readonly watches: GuestWatches;
    private flavor: PathFlavor = posix;

    constructor({ place, ...options }: GuestFsOptions) {
        this.place = place;
        this.link = new GuestLink(options);
        this.runs = new GuestRuns(this.link);
        this.watches = new GuestWatches(this.link, () => this.flavor);
        this.ready = this.link.ready.then((platform) => {
            this.flavor = platform === 'win32' ? win32 : posix;
        });
        // Nobody may wait on it, as when a caller only reads `ended`; its rejection is told there too.
        this.ready.catch(() => undefined);
    }

    get path(): PathFlavor {
        return this.flavor;
    }

    /* Settles with the reason once the guest ended, by itself or by `end`. */
    get ended(): Promise<string> {
        return this.link.ended;
    }

    /* Why it ended, or null while it runs. */
    get endReason(): string | null {
        return this.link.endReason;
    }

    /* Ends it from the machine's side. */
    end(): void {
        this.link.end('it was ended');
    }

    /*
     * Widens the folders the guest may touch, as a worktree is made in a folder only inside; the machine never narrows them.
     * Answers the ones it opened, which leaves out any that a link leads to.
     */
    async allow(roots: readonly string[]): Promise<readonly string[]> {
        const opened = await this.link.call('allow', { roots: [...roots] }, RESULTS.paths);

        return roots.filter((root) => opened.includes(root));
    }

    toProgram(path: string): string {
        return path;
    }

    fromProgram(path: string): string {
        return path;
    }

    machineFoldersIn(): readonly ShownFolder[] {
        return [];
    }

    stat(path: string): Promise<FsStat> {
        return this.link.call('stat', { p: path }, RESULTS.stat);
    }

    lstat(path: string): Promise<FsStat> {
        return this.link.call('lstat', { p: path }, RESULTS.stat);
    }

    async realpath(path: string): Promise<string> {
        const real = await this.link.call('realpath', { p: path }, RESULTS.path);

        if (!this.flavor.isAbsolute(real)) {
            throw notAsked('realpath');
        }

        return real;
    }

    async read(path: string, options: { offset?: number; length?: number } = {}): Promise<Uint8Array> {
        const length = Math.max(0, Math.min(options.length ?? READ_CHUNK, READ_CHUNK));
        const bytes = await this.link.call('read', { p: path, offset: options.offset ?? 0, length }, RESULTS.bytes);

        if (bytes.length > length) {
            throw notAsked('read');
        }

        return bytes;
    }

    async names(dir: string): Promise<FsName[]> {
        const found: FsName[] = [];

        while (true) {
            const after = found.at(-1)?.name;
            const page = await this.link.call('names', { p: dir, after }, RESULTS.names);
            let last = after;

            for (const entry of page.names) {
                // In order, so a guest that repeats itself cannot keep this going.
                if (!isSegment(this.flavor, entry.name) || (last !== undefined && entry.name <= last)) {
                    throw notAsked('names');
                }
                last = entry.name;
                found.push(entry);
            }
            if (!page.more) {
                return found;
            }
            if (page.names.length === 0) {
                throw notAsked('names');
            }
            if (found.length > MAX_NAMES) {
                throw new ProjectFsError('too-large', `${dir} holds more than ${MAX_NAMES} names.`);
            }
        }
    }

    async list(dir: string, options: ListOptions = {}): Promise<FsListing> {
        const listing = await this.link.call('list', { p: dir, ...options }, RESULTS.listing);

        // A name is joined onto a folder by whoever reads it, so one that climbs would lead anywhere on the machine too.
        if (
            !listing.entries.every(({ path, name }) => isSegment(this.flavor, name) && this.flavor.basename(path) === name && isBelow(this.flavor, dir, path))
        ) {
            throw notAsked('list');
        }

        return listing;
    }

    async write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> {
        if (bytes.length <= GUEST_CHUNK) {
            await this.tell('write', { p: path, d: base64(bytes), ...options });

            return;
        }

        // In pieces into a temporary file beside it and one rename, so even a non-atomic write never shows half.
        const temporary = await this.link.call('stage', { p: path }, RESULTS.path);

        try {
            for (let offset = 0; offset < bytes.length; offset += GUEST_CHUNK) {
                await this.tell('append', { t: temporary, d: base64(bytes.subarray(offset, offset + GUEST_CHUNK)) });
            }
            await this.tell('commit', { t: temporary, mode: options.mode });
        } catch (error) {
            try {
                await this.tell('abandon', { t: temporary });
            } catch {
                // The write's own failure is the one to report, and a guest that ends removes what it staged.
            }
            throw error;
        }
    }

    async mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<void> {
        await this.tell('mkdir', { p: path, ...options });
    }

    async copy(from: string, to: string, options: { exclusive: boolean }): Promise<void> {
        await this.tell('copy', { from, to, ...options }, GUEST_LONG_OP_TIMEOUT_MS);
    }

    async rename(from: string, to: string, options: { noReplace?: boolean } = {}): Promise<void> {
        await this.tell('rename', { from, to, ...options });
    }

    async delete(path: string): Promise<void> {
        await this.tell('delete', { p: path });
    }

    async deleteTree(path: string): Promise<void> {
        await this.tell('deleteTree', { p: path }, GUEST_LONG_OP_TIMEOUT_MS);
    }

    scratch(): Promise<string> {
        return this.link.call('scratch', {}, RESULTS.path);
    }

    watch(root: string, options: { recursive: boolean }, listener: WatchListener): Unwatch {
        return this.watches.watch(root, options, listener);
    }

    run(argv: readonly string[], options: RunOptions): Promise<RunResult> {
        return this.runs.run(argv, options);
    }

    spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
        return collectRun((command, program) => this.run(command, program), argv, options);
    }

    connects(host: string, port: number, timeoutMs: number): Promise<boolean> {
        return this.link.call('connect', { host, port, timeoutMs }, RESULTS.accepted, { timeoutMs: timeoutMs + GUEST_OP_TIMEOUT_MS });
    }

    /* An operation with nothing to answer but that it was done. */
    private async tell(op: string, args: Record<string, unknown>, timeoutMs = GUEST_OP_TIMEOUT_MS): Promise<void> {
        await this.link.call(op, args, RESULTS.nothing, { timeoutMs });
    }
}

export interface StartGuestFsOptions {
    place: FsPlace;
    /* The provider's exec prefix without a tty. */
    prefix: readonly string[];
    joinsArguments: boolean;
    /* The folders inside the guest may touch: the projects' paths and their worktree root. */
    roots: readonly string[];
    /* What it never touches, also not in one of those, such as the sign-in of the accounts. */
    closed?: readonly string[];
    spawn: SpawnChatProcess;
    env: Record<string, string>;
    /* Where the exec client runs on the machine. */
    cwd: string;
    schedule?: Schedule;
}

/* Starts the file guest inside and settles once it answers, or rejects with why it did not. */
export async function startGuestFs({ prefix, joinsArguments, roots, closed = [], ...options }: StartGuestFsOptions): Promise<GuestFs> {
    const guest = new GuestFs({
        ...options,
        command: insideCommand(prefix, guestArgs('ruimte-fs', 'fs', JSON.stringify({ roots, closed })), joinsArguments)
    });

    await guest.ready;

    return guest;
}
