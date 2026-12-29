import { CodedError } from '@adecore/agents';
import { orUnseen } from '../disk/fs-error.ts';
import {
    currentGit,
    gitBelow,
    gitCacheKey,
    gitNative,
    gitPaths,
    gitWithin,
    MACHINE_GIT,
    notStarted,
    realOfGit,
    type GitExecutor,
    type GitOptions,
    type GitResult,
    type StreamOptions
} from './executor.ts';

export type GitErrorCode =
    | 'not-a-repo'
    | 'clone-refused'
    | 'outside-checkout'
    | 'git-failed'
    | 'worktree-not-found'
    | 'worktree-has-work'
    | 'worktree-refused'
    | 'worktree-locked'
    | 'worktree-missing'
    // It stands where git does not reach it from here: on the machine, or inside another environment.
    | 'worktree-elsewhere'
    | 'worktree-busy'
    | 'worktree-taken'
    | 'no-branch'
    | 'ref-not-found'
    | 'gh-missing'
    | 'folder-missing'
    | 'gh-unauthenticated'
    | 'gh-failed'
    | 'branch-exists'
    | 'target-not-checked-out'
    // git refused to merge over a changed file of the person's, which a stash moves out of the way.
    | 'merge-would-overwrite'
    // git refused to delete a branch it has not merged anywhere; a person can still force it.
    | 'branch-not-merged'
    | 'target-busy'
    | 'target-dirty'
    | 'agent-working'
    | 'merge-conflict'
    // A hook of the repository changed between a person's confirm and the merge it allowed.
    | 'hooks-changed'
    // A pull that can only fast-forward while both sides have moved on: the person picks how they come together.
    | 'diverged'
    | 'bundle-too-large'
    | 'bundle-limit'
    | 'bundle-offset'
    | 'bundle-uploads-busy'
    | 'peer-bundle-limit'
    | 'bundle-missing'
    | 'bundle-corrupt'
    | 'bundle-unverified';

export class GitError extends CodedError<GitErrorCode> {}

/* What a caller goes on with when git cannot answer about a repository. A file system that did not answer says nothing about it, so that still throws. */
export function whenGitFails<T>(value: T): (error: unknown) => T {
    return (error) => {
        if (error instanceof GitError) {
            return value;
        }

        throw error;
    };
}

// Git refuses a control character in a ref name but keeps one in a subject, so a subject is the last field of its format and joined back.
export const FIELD = '\u001f';

/* `runGit` with stdout as the bytes git wrote, for content that is not known to be text. */
export async function runGitBytes(args: string[], cwd: string, options: GitOptions = {}): Promise<GitResult<Uint8Array>> {
    return await currentGit().run(args, cwd, options);
}

/* One git call in a directory, with its exit code kept: `check-ignore` answers 1 for "nothing
   matched", which is a result and not a failure. */
export async function runGit(args: string[], cwd: string, options: GitOptions = {}): Promise<GitResult> {
    const result = await runGitBytes(args, cwd, options);
    return { ...result, stdout: new TextDecoder().decode(result.stdout) };
}

export async function git(args: string[], cwd: string, env?: Record<string, string>): Promise<string | null> {
    const { code, stdout } = await runGit(args, cwd, { env });
    return code === 0 ? stdout : null;
}

// A status read is a question, not a change: without this git refreshes the index and takes its lock, which fails a commit running beside it.
export const READ_ONLY_GIT = { GIT_OPTIONAL_LOCKS: '0' };

/* Well past the slowest read of a huge checkout, so only a git that hangs meets it: everything that waits on that run would hang with it. */
export const READ_TIMEOUT_MS = 5 * 60_000;

/* A read that ran out of time throws, since null says git answered and found nothing. */
export async function readGit(args: string[], cwd: string, timeoutMs: number = READ_TIMEOUT_MS): Promise<string | null> {
    const { code, stdout, timedOut } = await runGit(args, cwd, { env: READ_ONLY_GIT, timeoutMs });

    if (timedOut === true) {
        throw new GitError('git-failed', `git ${args[0]} did not finish in ${cwd}`);
    }

    return code === 0 ? stdout : null;
}

/* What a git run over the whole checkout at `top` leaves out, relative to it: the machine's own state when the checkout holds the home. */
export type LeftOut = (top: string) => Promise<readonly string[]>;

export const LEAVE_NOTHING_OUT: LeftOut = async () => [];

/* Leaves out the machine's own state. */
export function machineStateIn(home: { stateWithin(folder: string): Promise<string[]> }): LeftOut {
    return (top) => home.stateWithin(top);
}

/* The pathspec tail of a git run over a whole checkout that leaves these paths out, relative to its top; nothing for none. */
export function leavingOut(paths: readonly string[], include: readonly string[] = []): string[] {
    if (paths.length === 0 && include.length === 0) {
        return [];
    }

    return ['--', ...include, ...paths.map((path) => `:(exclude,literal)${path}`)];
}

/* A git whose failure is the person's problem, not a result: what it wrote to stderr is the message. */
export async function gitOrThrow(args: string[], cwd: string, env?: Record<string, string>): Promise<string> {
    const { code, stdout, stderr } = await runGit(args, cwd, { env });
    if (code !== 0) {
        throw new GitError('git-failed', stderr.trim() || `git ${args[0]} failed`);
    }
    return stdout;
}

/* A checkout's own git folder and the one its repository shares; the same folder for a main checkout or a submodule. */
export interface GitDirs {
    readonly own: string;
    readonly common: string;
}

/* The git folders of the checkout at `root`, both absolute, as git answers now. */
export async function readGitDirs(root: string): Promise<GitDirs | null> {
    const printed = (await readGit(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], root))?.trim().split('\n');
    const [own, common] = (printed ?? []).map((line) => gitNative(line.trim()));

    return own && common ? { own, common } : null;
}

const gitDirsCache = new Map<string, GitDirs>();

/*
 * `readGitDirs`, remembered. A root keeps its folders while its own one is there, so git is asked once per root; a
 * worktree removed and made again under the same path asks again.
 */
export async function gitDirsOf(root: string): Promise<GitDirs | null> {
    const key = gitCacheKey(root);
    const cached = gitDirsCache.get(key);

    if (cached !== undefined && (await orUnseen(currentGit().fs.lstat(cached.own))) !== null) {
        return cached;
    }

    const dirs = await readGitDirs(root);

    if (dirs !== null) {
        gitDirsCache.set(key, dirs);
    }

    return dirs;
}

/* The top of the working tree `cwd` is in, as the path git itself reports, or null outside a repository. */
export async function repositoryRoot(cwd: string): Promise<string | null> {
    const top = (await readGit(['rev-parse', '--show-toplevel'], cwd))?.trim();
    return top ? gitNative(top) : null;
}

/*
 * Git names a root with every symlink resolved (`/private/tmp/x` for `/tmp/x` on macOS), while a client lays the
 * paths of a checkout over the folder as a person opened it. The root is spelled from `cwd` when it is that folder
 * or one above it; any other root stays as git named it.
 */
export async function rootAsAsked(cwd: string, root: string): Promise<string> {
    const real = await realOfGit(cwd);
    const paths = gitPaths();

    if (real === null || (real !== root && !gitBelow(root, real))) {
        return root;
    }

    const up = real === root ? 0 : paths.relative(root, real).split(paths.sep).length;
    const candidate = paths.resolve(cwd, ...Array<string>(up).fill('..'));

    return (await orUnseen(realOfGit(candidate))) === root ? candidate : root;
}

export async function toplevel(cwd: string): Promise<string> {
    const top = await repositoryRoot(cwd);
    if (top === null) {
        throw new GitError('not-a-repo', `${cwd} is not inside a git repository`);
    }
    return top;
}

/*
 * Whether git says that a folder is in no repository, or is not there to find one. Its exit code alone does not tell: it is
 * the same for a repository git refuses or cannot read.
 */
export async function isOutsideRepository(folder: string): Promise<boolean> {
    const { code, stderr } = await runGit(['rev-parse', '--git-dir'], folder, { env: { LC_ALL: 'C' } });

    return code !== 0 && (stderr === notStarted('git') || /not a git repository/i.test(stderr));
}

/*
 * A folder within its repository, both with every symlink resolved: a folder opened through one would lie
 * outside its own repository, and the same path under a worktree would then lead out of that worktree.
 */
export async function pathInRepo(folder: string): Promise<string> {
    const [root, real] = await Promise.all([toplevel(folder).then(realOfGit), realOfGit(folder)]);

    if (root === null || real === null || !gitWithin(root, real)) {
        throw new GitError('not-a-repo', `${folder} lies outside its git repository`);
    }

    return gitPaths().relative(root, real);
}

/* The object a revision names, or null when it names none. A revision may come from a client, so it never parses as an option. */
export async function verifyRev(rev: string, cwd: string): Promise<string | null> {
    return (await readGit(['rev-parse', '--verify', '--quiet', '--end-of-options', rev], cwd))?.trim() || null;
}

/* The commit a ref, tag or commit id names, or an error that says which name failed. */
export async function pinCommit(cwd: string, ref: string): Promise<string> {
    const commit = await verifyRev(`${ref}^{commit}`, cwd);

    if (commit === null) {
        throw new GitError('ref-not-found', `${ref} does not name a commit in this repository.`);
    }

    return commit;
}

/*
 * One command whose output is read while it runs, for the actions the panel takes: a push over a
 * slow link says where it is long before it is over. No shell anywhere, the arguments are a list.
 * `GIT_TERMINAL_PROMPT` keeps a credential prompt from stalling the daemon on a socket nobody can
 * type into, and `LC_ALL` keeps the words a summary reads for the ones git writes in C.
 */
export async function streamCommand(command: string, args: string[], cwd: string, options: StreamOptions = {}): Promise<GitResult> {
    return await currentGit().stream(command, args, cwd, options);
}

/*
 * A command that is ended once it runs past `timeoutMs`, for a one-shot agent CLI a person waits on.
 * The end is one SIGTERM to its group and never a SIGKILL: a stuck process gets no signal a person did
 * not press.
 */
export function streamWithTimeout(command: string, args: string[], cwd: string, timeoutMs: number, options: TimedOptions = {}): Promise<GitResult> {
    // An agent CLI the machine has, wherever the checkout it reads lies.
    return streamTimedOn(MACHINE_GIT, command, args, cwd, timeoutMs, options);
}

type TimedOptions = Pick<StreamOptions, 'onSpawn' | 'stdin' | 'env' | 'keepTail'>;

/* `streamWithTimeout` for a command that runs where `executor` does. */
export async function streamTimedOn(
    executor: GitExecutor,
    command: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    options: TimedOptions = {}
): Promise<GitResult> {
    let kill: (() => void) | null = null;
    const timer = setTimeout(() => kill?.(), timeoutMs);
    try {
        return await executor.stream(command, args, cwd, {
            ...options,
            onSpawn: (stop) => {
                kill = stop;
                options.onSpawn?.(stop);
            }
        });
    } finally {
        clearTimeout(timer);
    }
}

export function streamGit(args: string[], cwd: string, options: StreamOptions = {}): Promise<GitResult> {
    return streamCommand('git', args, cwd, options);
}
