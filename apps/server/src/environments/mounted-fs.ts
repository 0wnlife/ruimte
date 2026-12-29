import { createHash } from 'node:crypto';
import { join, posix, relative, sep, win32 } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { ProjectFsError } from '../disk/fs-error.ts';
import type { FsPlace } from '../disk/fs-place.ts';
import { isSegment, type PathFlavor } from '../disk/paths.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import {
    collectRun,
    type FsBurst,
    type FsListing,
    type FsName,
    type FsStat,
    type ListOptions,
    type ProjectFs,
    type RunOptions,
    type RunResult,
    type SpawnOptions,
    type SpawnResult,
    type Unwatch,
    type WatchListener,
    type WriteOptions
} from '../disk/project-fs.ts';
import { hostPath, insidePath, type Mount } from './boot.ts';

/* The machine's own flavor, since every path this port takes and gives is the machine's. */
const NATIVE: PathFlavor = sep === '\\' ? win32 : posix;

export interface MountedFsOptions {
    /* The place of the project whose folder is shown inside. */
    id: PlaceKey;
    /* Moves with every guest, as `FsPlace` says. */
    life: number;
    /* The folders of the machine shown inside, each by the paths they go by here. */
    mounts: readonly Mount[];
    /* The name of the environment, for the reason a folder it does not show is refused with. */
    title: string;
}

/*
 * The files of a folder of the machine that an environment shows inside, reached from in there. Every path it takes and
 * gives is the machine's own and is mapped here through the mounts, so whoever works with a project's paths (git, its
 * worktrees, the clients) keeps one spelling while every program runs inside.
 *
 * A path inside that no mount shows, such as a temporary folder there, goes by a path below a folder no machine has
 * (`UNSHOWN`), which leads back to it here and to nothing anywhere else.
 */
export class MountedFs implements ProjectFs {
    readonly place: FsPlace;
    readonly path: PathFlavor = NATIVE;
    private readonly inside: ProjectFs;
    private readonly mounts: readonly Mount[];
    private readonly title: string;
    private readonly unshown: string;

    constructor(inside: ProjectFs, { id, life, mounts, title }: MountedFsOptions) {
        this.place = { kind: 'mounted', id, life };
        this.inside = inside;
        this.mounts = mounts;
        this.title = title;
        this.unshown = NATIVE.resolve(NATIVE.sep, '.ruimte-inside', createHash('sha1').update(id).digest('hex').slice(0, 12));
    }

    toProgram(path: string): string {
        const mapped = isWithin(this.unshown, path) ? posix.join('/', ...relative(this.unshown, path).split(sep)) : insidePath(path, this.mounts);

        if (mapped === null) {
            throw new ProjectFsError('outside-root', `${path} is not shared with ${this.title}`);
        }

        return mapped;
    }

    fromProgram(path: string): string {
        if (!path.startsWith('/')) {
            return path;
        }

        const shown = hostPath(path, this.mounts);

        if (shown !== null) {
            return shown;
        }

        const names = posix.normalize(path).split('/').filter(Boolean);

        if (!names.every((name) => isSegment(NATIVE, name))) {
            throw new ProjectFsError('failed', `${path} inside ${this.title} has a name this machine cannot spell`);
        }

        return join(this.unshown, ...names);
    }

    async stat(path: string): Promise<FsStat> {
        return await this.inside.stat(this.toProgram(path));
    }

    async lstat(path: string): Promise<FsStat> {
        return await this.inside.lstat(this.toProgram(path));
    }

    async realpath(path: string): Promise<string> {
        return this.fromProgram(await this.inside.realpath(this.toProgram(path)));
    }

    async read(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array> {
        return await this.inside.read(this.toProgram(path), options);
    }

    async names(dir: string): Promise<FsName[]> {
        // A name that would be two segments here, as `a\b` on Windows, is one nobody on this machine can ask for.
        return (await this.inside.names(this.toProgram(dir))).filter(({ name }) => isSegment(NATIVE, name));
    }

    async list(dir: string, options?: ListOptions): Promise<FsListing> {
        const root = this.toProgram(dir);
        const { entries, truncated } = await this.inside.list(root, options);
        const named = entries.flatMap((entry) => {
            const path = below(dir, root, entry.path);

            return path === null ? [] : [{ ...entry, path }];
        });

        return { entries: named, truncated: truncated || named.length < entries.length };
    }

    async write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> {
        await this.inside.write(this.toProgram(path), bytes, options);
    }

    async mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<void> {
        await this.inside.mkdir(this.toProgram(path), options);
    }

    async copy(from: string, to: string, options: { exclusive: boolean }): Promise<void> {
        await this.inside.copy(this.toProgram(from), this.toProgram(to), options);
    }

    async rename(from: string, to: string, options?: { noReplace?: boolean }): Promise<void> {
        await this.inside.rename(this.toProgram(from), this.toProgram(to), options);
    }

    async delete(path: string): Promise<void> {
        await this.inside.delete(this.toProgram(path));
    }

    async deleteTree(path: string): Promise<void> {
        await this.inside.deleteTree(this.toProgram(path));
    }

    async scratch(): Promise<string> {
        return this.fromProgram(await this.inside.scratch());
    }

    watch(root: string, options: { recursive: boolean }, listener: WatchListener): Unwatch {
        const top = this.toProgram(root);

        return this.inside.watch(top, options, {
            onChange: (burst) => listener.onChange(namedBurst(burst, root, top)),
            onEnd: (error) => listener.onEnd(error)
        });
    }

    connect(host: string, port: number, options: { timeoutMs: number }): Promise<boolean> {
        return this.inside.connect(host, port, options);
    }

    async run(argv: readonly string[], options: RunOptions): Promise<RunResult> {
        return await this.inside.run(argv, { ...options, cwd: this.toProgram(options.cwd) });
    }

    spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
        return collectRun((command, program) => this.run(command, program), argv, options);
    }
}

/* A path below a folder inside, spelled from that folder as it was asked for here; null when a name of it is none here. */
function below(asked: string, inside: string, path: string): string | null {
    const names = posix.relative(inside, path).split('/').filter(Boolean);

    return names.every((name) => isSegment(NATIVE, name)) ? join(asked, ...names) : null;
}

function namedBurst(burst: FsBurst, asked: string, inside: string): FsBurst {
    if (burst.kind === 'overflow') {
        return burst;
    }

    const changes = burst.changes.flatMap((change) => {
        const path = below(asked, inside, change.path);

        return path === null ? [] : [{ ...change, path }];
    });

    return { kind: 'paths', changes };
}
