import type { PlaceKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { errorText } from '../error-text.ts';
import type { InsideRunner } from './inside-runner.ts';
import type { FileGuest, StartFileGuest } from './instance-files.ts';
import { MountedFs } from './mounted-fs.ts';
import type { Placement } from './placement.ts';
import type { EnvironmentTarget } from './provider.ts';

type Reached = { kind: 'opening' } | { kind: 'open'; fs: MountedFs; guest: FileGuest } | { kind: 'closed'; reason: string };

/*
 * The way git and the searches of a bound project get inside: the file guest over its folders. It opens beside everything
 * else and never holds that up: while it opens, or once it ended, a terminal still runs inside and only this says why it
 * cannot.
 */
export class BoundFiles {
    private readonly title: string;
    private readonly changed: () => void;
    private readonly settled: Promise<void>;
    private reached: Reached = { kind: 'opening' };

    /* `changed` hears that it opened, or ended by itself. */
    constructor(title: string, open: Promise<{ fs: MountedFs; guest: FileGuest }>, changed: () => void) {
        this.title = title;
        this.changed = changed;
        this.settled = open.then(
            ({ fs, guest }) => this.opened(fs, guest),
            (e: unknown) => this.close(errorText(e))
        );
    }

    /* Its files now, or why there are none. */
    lookup(): FsLookup {
        const { reached } = this;

        switch (reached.kind) {
            case 'open':
                return { kind: 'ready', fs: reached.fs };
            case 'opening':
                return { kind: 'not-ready', reason: `The files inside ${this.title} are being opened. Try again in a moment.` };
            case 'closed':
                return { kind: 'not-ready', reason: `The files inside ${this.title} cannot be reached: ${reached.reason}` };
        }
    }

    /* The same, once it opened or could not. */
    async whenSettled(): Promise<FsLookup> {
        await this.settled;

        return this.lookup();
    }

    /* Whether it ended or never opened, so only another one reaches inside. */
    get isClosed(): boolean {
        return this.reached.kind === 'closed';
    }

    /* Ends it from the machine's side, which is no news. */
    end(): void {
        const { reached } = this;

        this.reached = { kind: 'closed', reason: 'it was ended' };
        if (reached.kind === 'open') {
            reached.guest.end();
        }
    }

    private opened(fs: MountedFs, guest: FileGuest): void {
        // Ended while it opened: nobody will ask it anything.
        if (this.isClosed) {
            guest.end();

            return;
        }
        this.reached = { kind: 'open', fs, guest };
        void guest.ended.then((reason) => this.close(reason));
        this.changed();
    }

    private close(reason: string): void {
        if (this.isClosed) {
            return;
        }
        this.reached = { kind: 'closed', reason };
        this.changed();
    }
}

/* Starts the file guest of a bound project, held to the folders its environment shows but never to the accounts' sign-in. */
export class BoundGuests {
    private readonly runner: InsideRunner;
    private readonly start: StartFileGuest;
    // Every guest is a life of its own, so nothing remembered about the files of one is read for the next.
    private lives = 0;

    constructor(runner: InsideRunner, start: StartFileGuest) {
        this.runner = runner;
        this.start = start;
    }

    open(key: PlaceKey, placement: Placement, { folder, shares }: Pick<EnvironmentTarget, 'folder' | 'shares'>, changed: () => void): BoundFiles {
        this.lives += 1;

        return new BoundFiles(placement.title, this.reach(key, this.lives, placement, folder, new Set(shares.map((share) => share.inside))), changed);
    }

    private async reach(
        key: PlaceKey,
        life: number,
        { pipe, joinsArguments, mounts, title }: Placement,
        folder: string,
        signIn: ReadonlySet<string>
    ): Promise<{ fs: MountedFs; guest: FileGuest }> {
        const guest = await this.start({
            place: { kind: 'environment', id: key, life },
            prefix: pipe,
            joinsArguments,
            roots: [...new Set(mounts.map((mount) => mount.inside))].filter((inside) => !signIn.has(inside)),
            spawn: this.runner.spawn,
            env: this.runner.env,
            cwd: folder
        });

        return { fs: new MountedFs(guest, { id: key, life, mounts, title }), guest };
    }
}
