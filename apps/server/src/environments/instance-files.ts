import { posix } from 'node:path';
import { orUnseen } from '../disk/fs-error.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { errorText } from '../error-text.ts';
import type { StartGuestFsOptions } from './guest-client.ts';
import type { InsideRunner } from './inside-runner.ts';
import { repositoryOf, rootsOf } from './location.ts';
import type { InsideExec } from './placement.ts';
import { WORKTREE_PROBE_SCRIPT, type InsideWorktreeRoots } from './worktree-roots.ts';

/* The file guest of an instance (`GuestFs`). */
export interface FileGuest extends ProjectFs {
    /* Settles with the reason once it ended. */
    readonly ended: Promise<string>;
    end(): void;
    /* Widens the folders it may touch. */
    allow(roots: readonly string[]): Promise<void>;
}

export type StartFileGuest = (options: StartGuestFsOptions) => Promise<FileGuest>;

/* What the machine holds of the files of an instance that is ready. */
export interface InstanceFiles {
    readonly key: PlaceKey;
    readonly fs: FileGuest;
    // The home folder of the user processes run as inside, where worktrees go when beside a folder they cannot.
    readonly home: string;
    // The paths of projects inside that were not there when they were last looked for.
    readonly missing: Set<string>;
}

/*
 * Starts the file guest of an instance and holds it to the folders of the projects that live there: each path, the root of
 * its worktrees, and for a project in a subfolder of a repository those of the repository.
 */
export class InstanceGuests {
    private readonly runner: InsideRunner;
    private readonly start: StartFileGuest;
    private readonly worktreeRoots: InsideWorktreeRoots;
    private readonly log: (message: string) => void;
    // Every guest is a life of its own, so nothing remembered about the files of one is read for the next.
    private lives = 0;

    constructor(runner: InsideRunner, start: StartFileGuest, worktreeRoots: InsideWorktreeRoots, log: (message: string) => void) {
        this.runner = runner;
        this.start = start;
        this.worktreeRoots = worktreeRoots;
        this.log = log;
    }

    /* A project whose folder is missing does not make the instance fail: the others still run. */
    async open(key: PlaceKey, exec: InsideExec, home: string, folders: readonly string[]): Promise<InstanceFiles> {
        const paths = folders.map((folder) => posix.resolve(folder));

        await this.decideRoots(key, exec, home, paths);

        this.lives += 1;
        const fs = await this.start({
            place: { kind: 'environment', id: key, life: this.lives },
            prefix: exec.pipe,
            joinsArguments: exec.joinsArguments,
            roots: paths.flatMap((path) => rootsOf(path, this.worktreeRoots.rootOf(key, path))),
            spawn: this.runner.spawn,
            env: this.runner.env,
            // The exec client runs on the machine, where a path inside means nothing.
            cwd: process.cwd()
        });
        const files: InstanceFiles = { key, fs, home, missing: new Set() };

        try {
            for (const path of paths) {
                if ((await orUnseen(fs.stat(path)))?.kind !== 'directory') {
                    files.missing.add(path);
                    this.log(`${path} is not inside ${exec.title} (${key})`);
                }
            }
            await this.allowRepositories(
                files,
                exec,
                paths.filter((path) => !files.missing.has(path))
            );
        } catch (e) {
            fs.end();
            throw e;
        }

        return files;
    }

    /* Lets the guest reach a project that is about to open there. */
    async admit(files: InstanceFiles, exec: InsideExec, folder: string): Promise<void> {
        const path = posix.resolve(folder);

        await this.decideRoots(files.key, exec, files.home, [path]);
        await files.fs.allow(rootsOf(path, this.worktreeRoots.rootOf(files.key, path)));
        await this.allowRepositories(files, exec, [path]);
        files.missing.delete(path);
    }

    private async allowRepositories(files: InstanceFiles, exec: InsideExec, paths: readonly string[]): Promise<void> {
        const repositories = [...new Set((await Promise.all(paths.map((path) => repositoryOf(files.fs, path)))).filter((top) => top !== null))];

        if (repositories.length === 0) {
            return;
        }
        await this.decideRoots(files.key, exec, files.home, repositories);
        await files.fs.allow([...new Set(repositories.flatMap((top) => rootsOf(top, this.worktreeRoots.rootOf(files.key, top))))]);
    }

    /*
     * Decides once where the worktrees of each folder go, probing as the user processes run as inside through a short exec
     * rather than the guest, whose jail holds only roots already decided.
     */
    private async decideRoots(key: PlaceKey, exec: InsideExec, home: string, paths: readonly string[]): Promise<void> {
        await this.worktreeRoots.decide(key, paths, home, (args) =>
            this.runner.run(exec, ['sh', '-c', WORKTREE_PROBE_SCRIPT, 'ruimte', ...args]).catch((e: unknown) => {
                this.log(`Where worktrees go inside ${exec.title} (${key}) could not be told: ${errorText(e)}`);
                throw e;
            })
        );
    }
}
