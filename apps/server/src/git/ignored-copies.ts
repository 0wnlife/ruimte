import { isAbsolute } from 'node:path';
import { CodedError } from '@adecore/agents';
import type { GitRepo, UncopiedFile, WorktreeFilesResult } from '@ruimte/contracts';
import { z } from 'zod';
import { orAbsent, ProjectFsError } from '../disk/fs-error.ts';
import { storedPlace } from '../disk/fs-place.ts';
import { isMachineStatePath, type MachineHome } from '../disk/machine-home.ts';
import { RunsInsideError } from '../disk/machine-start.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import { toPosix } from '../disk/posix-path.ts';
import { errorText } from '../error-text.ts';
import { JsonFileStore } from '../json-file-store.ts';
import { currentGit, gitInside, gitPaths, gitWithin, realOfGit } from './executor.ts';
import { ignoredPaths, listIgnoredFiles } from './ignored.ts';
import { makeRepoFolder, realOfNearestGit } from './repo-files.ts';
import { whenGitFails } from './run.ts';

const ChoiceSchema = z.object({
    // Relative to the project folder, with forward slashes.
    files: z.array(z.string()),
    // Whether a worktree made for an agent of another machine gets them too.
    peers: z.boolean()
});
type Choice = z.infer<typeof ChoiceSchema>;

const FileSchema = z.object({ projects: z.record(z.string(), ChoiceSchema) });

/* A worktree the daemon just made, as far as the files it gets go. */
export interface NewWorktree {
    path: string;
    /* The main checkout of its repository. */
    main: string;
    projectId?: string;
    /* The folder it was asked for in, which finds the project when a client named none. */
    repo: string;
    /* Made from another machine's work, or for an agent that works for one. */
    foreign: boolean;
}

interface IgnoredCopiesOptions {
    path?: string;
    folderOf(projectId: string): string | null;
    /* The environment the project's folder is a path of (`storedPlace`); null for a folder on the machine. */
    placeOf(projectId: string): PlaceKey | null;
    repos(folder: string): Promise<GitRepo[]>;
    checkoutOf(folder: string): Promise<{ root: string; main: string }>;
    machineHome: Pick<MachineHome, 'policy'>;
}

/* A repository of the project folder, at the checkout its files are read from. */
interface Source {
    root: string;
    main: string;
}

// Git's own files and Ruimte's are never a worktree's to receive, and a name that leaves the folder is no file of the project.
const CLOSED_PARTS = new Set(['', '.', '..', '.git', '.ruimte']);

function isPlainPath(path: string): boolean {
    return !isAbsolute(path) && !path.includes('\0') && path.split(/[\\/]/).every((part) => !CLOSED_PARTS.has(part.toLowerCase()));
}

/* What an agent or a person reads about a worktree that missed files; empty when it missed none. */
export function uncopiedSentence(files: readonly UncopiedFile[] | undefined): string {
    return files === undefined || files.length === 0
        ? ''
        : ` These ignored files of the project could not be copied into it: ${files.map((file) => `${file.path} (${file.message.replace(/\.$/, '')})`).join(', ')}.`;
}

/* Copies a file with its permissions; one that came to be there meanwhile stays. */
async function copyNew(from: string, to: string): Promise<void> {
    await makeRepoFolder(gitPaths().dirname(to));

    try {
        await currentGit().fs.copy(from, to, { exclusive: true });
    } catch (e) {
        if (!(e instanceof ProjectFsError && e.code === 'exists')) {
            throw e;
        }
    }
}

/*
 * The ignored files a person chose per project to go into every new worktree on this machine, such as `.env`. The
 * choice lies under `$RUIMTE_HOME` and only a person's client writes it. Files come from the project folder, never from
 * the checkout of the agent that asked, since that agent may have changed them.
 */
export class IgnoredCopies {
    private readonly options: IgnoredCopiesOptions;
    private readonly store: JsonFileStore<z.infer<typeof FileSchema>>;
    private readonly choices: Record<string, Choice>;

    constructor(options: IgnoredCopiesOptions) {
        this.options = options;
        this.store = new JsonFileStore(options.path, FileSchema, 'new worktrees get no ignored files');
        this.choices = this.store.read()?.projects ?? {};
    }

    /* What a person can choose from, with what they chose; a chosen file that is gone is only in the choice. */
    async read(projectId: string): Promise<WorktreeFilesResult> {
        const folder = await this.folderOf(projectId);
        const isMachineState = await this.machineState();
        const files: WorktreeFilesResult['files'] = [];
        let truncated = false;

        for (const source of await this.sourcesOf(folder)) {
            const listed = await listIgnoredFiles(source.root);
            truncated ||= listed.truncated;

            for (const file of listed.files) {
                const absolute = gitPaths().join(source.root, file.path);

                if (gitWithin(folder, absolute) && !isMachineState(absolute)) {
                    files.push({ path: toPosix(gitPaths().relative(folder, absolute)), size: file.size, link: file.link });
                }
            }
        }

        return { choice: this.choices[projectId] ?? null, files, truncated };
    }

    save(projectId: string, choice: Choice): void {
        const refused = choice.files.find((path) => !isPlainPath(path));

        if (refused !== undefined) {
            throw new CodedError('bad-request', `${refused} is no file inside the project folder.`);
        }

        this.choices[projectId] = { files: [...new Set(choice.files)], peers: choice.peers };
        this.store.write({ projects: this.choices });
    }

    /* Copies the chosen files into a worktree and answers the ones it could not. It never throws, since the worktree stands. */
    async copyInto(worktree: NewWorktree): Promise<UncopiedFile[]> {
        const projectId = worktree.projectId === undefined ? this.projectAround(worktree.repo) : this.isHere(worktree.projectId) ? worktree.projectId : null;
        const choice = projectId === null ? undefined : this.choices[projectId];

        if (projectId === null || choice === undefined || choice.files.length === 0 || (worktree.foreign && !choice.peers)) {
            return [];
        }

        try {
            const folder = await this.folderOf(projectId);
            const sources = await this.sourcesOf(folder);

            return await this.copyFrom(folder, sources, choice.files, worktree);
        } catch (e) {
            return choice.files.map((path) => ({ path, message: errorText(e) }));
        }
    }

    private async copyFrom(folder: string, sources: readonly Source[], files: readonly string[], worktree: NewWorktree): Promise<UncopiedFile[]> {
        const source = sources.find((candidate) => candidate.main === worktree.main);

        if (source === undefined) {
            return [];
        }

        // By the path inside the checkout. A file of a repository below this one goes with that repository's worktree.
        const wanted = new Map<string, string>();

        for (const path of files) {
            const absolute = gitPaths().join(folder, path);
            const deeper = sources.some(
                (other) => other.root.length > source.root.length && gitWithin(source.root, other.root) && gitWithin(other.root, absolute)
            );

            if (isPlainPath(path) && gitWithin(source.root, absolute) && !deeper) {
                wanted.set(toPosix(gitPaths().relative(source.root, absolute)), path);
            }
        }

        const uncopied: UncopiedFile[] = [];
        const ready: string[] = [];

        for (const path of wanted.keys()) {
            try {
                if (await this.wantsCopy(source.root, worktree.path, path)) {
                    ready.push(path);
                }
            } catch (e) {
                uncopied.push({ path: wanted.get(path)!, message: errorText(e) });
            }
        }

        // Asked at once, and only for paths without a link on the way, which git refuses to judge.
        const [ignoredHere, ignoredThere] = await Promise.all([ignoredPaths(source.root, ready), ignoredPaths(worktree.path, ready)]);

        for (const path of ready) {
            try {
                // An untracked file would ride along in the next commit or merge of the worktree.
                if (!ignoredHere.has(path) || !ignoredThere.has(path)) {
                    throw new Error('Git does not ignore it.');
                }

                await copyNew(gitPaths().join(source.root, path), gitPaths().join(worktree.path, path));
            } catch (e) {
                uncopied.push({ path: wanted.get(path)!, message: errorText(e) });
            }
        }

        return uncopied;
    }

    /*
     * Whether a file still has to go over, or why it may not. Nothing is left to do when it is gone since the choice, or
     * already in the worktree through its branch, a hook or an earlier try.
     */
    private async wantsCopy(root: string, target: string, path: string): Promise<boolean> {
        const from = gitPaths().join(root, path);
        const to = gitPaths().join(target, path);
        const { dirname } = gitPaths();
        const fs = currentGit().fs;
        const found = await orAbsent(fs.lstat(from));

        if (found === null || (await orAbsent(fs.lstat(to))) !== null) {
            return false;
        }

        if (found.kind !== 'file') {
            throw new Error('Only a plain file is copied, not a link or a folder.');
        }

        // Both tops are real paths, so a difference is a link on the way, which could lead anywhere.
        if ((await fs.realpath(dirname(from))) !== dirname(from) || (await realOfNearestGit(dirname(to))) !== dirname(to)) {
            throw new Error('A folder on the way to it is a link.');
        }

        if ((await this.machineState())(from)) {
            throw new Error('It belongs to Ruimte itself.');
        }

        return true;
    }

    /* Git answers real paths, so the folder is held against them as one. */
    private async folderOf(projectId: string): Promise<string> {
        const folder = this.options.folderOf(projectId);

        if (folder === null) {
            throw new CodedError('project-not-found', `No project ${projectId} is on this machine`);
        }

        return (await realOfGit(folder)) ?? folder;
    }

    /* Tells a path of Ruimte's own on this machine; inside an environment there is none, whatever the path says. */
    private async machineState(): Promise<(path: string) => boolean> {
        if (gitInside()) {
            return () => false;
        }

        const policy = await this.options.machineHome.policy();

        return (path) => isMachineStatePath(policy, path);
    }

    /* Whether the folder of a project is a path of the place git runs in, where alone it says something about the paths there. */
    private isHere(projectId: string): boolean {
        return this.options.placeOf(projectId) === storedPlace(currentGit().fs.place);
    }

    /* The project of this place with a choice that a folder is in, the innermost first. */
    private projectAround(repo: string): string | null {
        const around = Object.keys(this.choices)
            .filter((projectId) => this.isHere(projectId))
            .map((projectId) => ({ projectId, folder: this.options.folderOf(projectId) }))
            .filter((project): project is { projectId: string; folder: string } => project.folder !== null && gitWithin(project.folder, repo))
            .sort((left, right) => right.folder.length - left.folder.length);

        return around[0]?.projectId ?? null;
    }

    /*
     * The repositories a worktree of this project can be of: the one around the folder and those inside it. A submodule
     * comes with the repository that holds it, and a worktree someone made inside the folder is no source of its own.
     */
    private async sourcesOf(folder: string): Promise<Source[]> {
        const sources: Source[] = [];
        let refused: RunsInsideError | null = null;

        for (const repo of await this.options.repos(folder)) {
            if (repo.kind === 'submodule' || repo.outside === true) {
                continue;
            }

            const checkout = await this.options.checkoutOf(repo.path).catch((e: unknown) => {
                if (e instanceof RunsInsideError) {
                    refused ??= e;

                    return null;
                }

                return whenGitFails(null)(e);
            });

            if (checkout === null || (repo.kind === 'nested' && checkout.root !== checkout.main) || sources.some((source) => source.main === checkout.main)) {
                continue;
            }

            sources.push(checkout);
        }

        // A repository where git may not start does not take the others with it. With no other, the person hears why there is nothing.
        if (sources.length === 0 && refused !== null) {
            throw refused;
        }

        return sources;
    }
}
