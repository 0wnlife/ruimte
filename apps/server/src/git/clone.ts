import type { GitActionPhase, GitCloneResult } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { orAbsent } from '../disk/fs-error.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { currentGit, gitInside, gitOnMachine } from './executor.ts';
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

async function emptyOrAbsent(fs: ProjectFs, path: string): Promise<'absent' | 'empty' | 'taken'> {
    const found = await orAbsent(fs.lstat(path));
    if (found === null) {
        return 'absent';
    }
    if (found.kind !== 'directory') {
        return 'taken';
    }
    return (await fs.names(path)).length === 0 ? 'empty' : 'taken';
}

/* Gone, whatever it is; what was never made is nothing to remove. */
async function removeTree(fs: ProjectFs, path: string): Promise<void> {
    if ((await fs.lstat(path).catch(() => null)) === null) {
        return;
    }
    await bestEffort('half a clone', fs.deleteTree(path));
}

/*
 * `git clone` of a remote into a new folder, with its progress as it runs. SSH runs in batch mode
 * unless a person set their own command, so a key that needs a passphrase fails instead of waiting on
 * a terminal nobody sees. A clone that fails or is canceled leaves no half folder behind it, and a
 * folder that was there already (empty) is left as it was. It runs with the git in effect (`onGit`) and on its files:
 * for a project inside an environment, git clones there, into a path inside, with that environment's own keys.
 */
export async function cloneRepository(options: CloneOptions): Promise<GitCloneResult> {
    const { url, job, onProgress } = options;
    if (!isRemoteUrl(url)) {
        throw new GitError('clone-refused', 'Only an HTTPS, SSH or git URL of a remote can be cloned');
    }
    const fs = currentGit().fs;
    const where = gitInside() ? 'inside its environment' : 'on this machine';
    if (!fs.path.isAbsolute(options.path)) {
        throw new GitError('clone-refused', 'The folder to clone into must be an absolute path');
    }
    const path = fs.path.resolve(options.path);
    const parent = fs.path.dirname(path);
    if ((await fs.stat(parent).catch(() => null))?.kind !== 'directory') {
        throw new GitError('folder-missing', `${parent} is not a folder ${where}`);
    }
    const before = await emptyOrAbsent(fs, path);
    if (before === 'taken') {
        throw new GitError('clone-refused', `${path} is already there and not empty`);
    }
    // Inside an environment the machine's own variables say nothing, and no terminal is there to type a passphrase into either.
    const env =
        !gitOnMachine() || (process.env.GIT_SSH_COMMAND === undefined && process.env.GIT_SSH === undefined)
            ? { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
            : undefined;
    onProgress('fetch', '');
    const result = await (options.run ?? streamCommand)('git', ['clone', '--progress', '--', url, fs.path.basename(path)], parent, {
        onLine: (line) => onProgress('fetch', line),
        onSpawn: (kill) => job.hold(kill),
        ...(env === undefined ? {} : { env })
    });
    const output = `${result.stdout}${result.stderr}`.trim();
    if (result.code !== 0 || job.canceled) {
        if (before === 'absent') {
            await removeTree(fs, path);
        } else {
            const left = await fs.names(path).catch(() => []);
            await Promise.all(left.map((entry) => removeTree(fs, fs.path.join(path, entry.name))));
        }
        const message = job.canceled ? 'The clone was canceled.' : output.split('\n').findLast((line) => line.trim() !== '') || 'git clone failed';
        onProgress('failed', message);
        throw new GitError('git-failed', message);
    }
    onProgress('done', `Cloned into ${path}`);
    return { path, output };
}
