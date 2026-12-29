import type { GitActionPhase, GitCloneResult } from '@ruimte/contracts';
import { orAbsent } from '../disk/fs-error.ts';
import { errorText } from '../error-text.ts';
import { currentGit, gitOnMachine, gitPaths } from './executor.ts';
import { removeRepoTree, repoKind } from './repo-files.ts';
import { GitError, streamCommand } from './run.ts';

/*
 * The remotes a clone may come from: HTTPS, SSH in both spellings and the git protocol. A local path,
 * `file://` and the `ext::` transport are left out, since a clone from another machine's client must
 * reach the network and never run a command or read a folder of this one.
 */
const REMOTE_URL = /^(https?:\/\/|ssh:\/\/|git:\/\/)[^\s]+$|^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/;

export function isRemoteUrl(url: string): boolean {
    return !url.startsWith('-') && REMOTE_URL.test(url);
}

interface CloneJob {
    hold(kill: () => void): void;
    readonly canceled: boolean;
}

interface CloneOptions {
    url: string;
    path: string;
    job: CloneJob;
    onProgress(phase: GitActionPhase, line: string): void;
    run?: typeof streamCommand;
}

async function emptyOrAbsent(path: string): Promise<'absent' | 'empty' | 'taken'> {
    const kind = await repoKind(path, false);
    if (kind === null) {
        return 'absent';
    }
    if (kind !== 'directory') {
        return 'taken';
    }
    return (await currentGit().fs.names(path, { whole: true })).length === 0 ? 'empty' : 'taken';
}

/*
 * Takes back what a clone left, through the file system git ran on: a program inside an environment may have put a link in
 * the place of the folder, or of one above it, that leads elsewhere on the machine.
 */
async function takeBack(path: string, before: 'absent' | 'empty'): Promise<void> {
    if (before === 'absent') {
        await removeRepoTree(path);
    } else if ((await repoKind(path, false)) === 'directory') {
        const names = (await orAbsent(currentGit().fs.names(path, { whole: true }))) ?? [];

        await Promise.all(names.map(({ name }) => removeRepoTree(gitPaths().join(path, name))));
    }
}

/*
 * `git clone` of a remote into a new folder, with its progress as it runs. SSH runs in batch mode
 * unless a person set their own command, so a key that needs a passphrase fails instead of waiting on
 * a terminal nobody sees. A clone that fails or is canceled leaves no half folder behind it, and a
 * folder that was there already (empty) is left as it was.
 */
export async function cloneRepository(options: CloneOptions): Promise<GitCloneResult> {
    const { url, job, onProgress } = options;
    if (!isRemoteUrl(url)) {
        throw new GitError('clone-refused', 'Only an HTTPS, SSH or git URL of a remote can be cloned');
    }
    const { basename, dirname, isAbsolute, resolve } = gitPaths();
    if (!isAbsolute(options.path)) {
        throw new GitError('clone-refused', 'The folder to clone into must be an absolute path');
    }
    const path = resolve(options.path);
    const parent = dirname(path);
    if ((await repoKind(parent)) !== 'directory') {
        throw new GitError('folder-missing', `${parent} is not a folder on this machine`);
    }
    const before = await emptyOrAbsent(path);
    if (before === 'taken') {
        throw new GitError('clone-refused', `${path} is already there and not empty`);
    }
    // Inside an environment the machine's own variables say nothing, and no terminal is there to type a passphrase into either.
    const env =
        !gitOnMachine() || (process.env.GIT_SSH_COMMAND === undefined && process.env.GIT_SSH === undefined)
            ? { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
            : undefined;
    onProgress('fetch', '');
    const result = await (options.run ?? streamCommand)('git', ['clone', '--progress', '--', url, basename(path)], parent, {
        onLine: (line) => onProgress('fetch', line),
        onSpawn: (kill) => job.hold(kill),
        ...(env === undefined ? {} : { env })
    });
    const output = `${result.stdout}${result.stderr}`.trim();
    if (result.code !== 0 || job.canceled) {
        const reason = job.canceled ? 'The clone was canceled.' : output.split('\n').findLast((line) => line.trim() !== '') || 'git clone failed';
        const message = await takeBack(path, before).then(
            () => reason,
            (e: unknown) => `${reason} (what it left at ${path} could not be removed: ${errorText(e)})`
        );
        onProgress('failed', message);
        throw new GitError('git-failed', message);
    }
    onProgress('done', `Cloned into ${path}`);
    return { path, output };
}
