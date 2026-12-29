import { orAbsent } from '../disk/fs-error.ts';
import { currentGit, type GitResult } from './executor.ts';
import { GitError, streamTimedOn } from './run.ts';

// `gh` talks to the network, and a login prompt that cannot be answered would wait for ever.
const GH_TIMEOUT_MS = 30_000;
const GH_ENV = { GH_PROMPT_DISABLED: '1', NO_COLOR: '1' };

export interface GhResult extends GitResult {
    /* Set by a `gh` that ran inside an environment, whose installation and sign-in are not the machine's. */
    inside?: true;
}

/* Runs `gh` with these arguments in a folder; a seam so tests hand in answers. */
export type GhRunner = (args: string[], cwd: string, options?: { keepTail?: number }) => Promise<GhResult>;

/* `gh` where git runs, since it reads the checkout's remotes with that git and has the sign-in of that place. */
export const runGh: GhRunner = async (args, cwd, options = {}) => {
    const executor = currentGit();
    const inside = executor.fs.place.kind !== 'machine';

    // A folder that is gone would otherwise read as a `gh` that cannot start.
    if ((await orAbsent(executor.fs.stat(cwd))) === null) {
        throw new GitError('folder-missing', `That folder no longer exists ${whereOf(inside)}.`);
    }

    const result = await streamTimedOn(executor, 'gh', args, cwd, GH_TIMEOUT_MS, { env: GH_ENV, ...options });

    return inside ? { ...result, inside } : result;
};

function whereOf(inside: boolean): string {
    return inside ? 'inside the environment of this project' : 'on this machine';
}

/* A failed `gh` as an error a client can tell apart. Never reads a token: gh holds the login. */
export function ghError(result: GhResult): GitError {
    const text = result.stderr.trim();
    const where = whereOf(result.inside === true);

    if (result.code === 128 && /could not be started/.test(text)) {
        return new GitError('gh-missing', `The GitHub CLI (gh) is not installed ${where}.`);
    }
    if (/gh auth login|not logged in|authentication required|HTTP 401/i.test(text)) {
        return new GitError('gh-unauthenticated', `gh is not signed in ${where}. Run \`gh auth login\` there.`);
    }
    return new GitError('gh-failed', text === '' ? 'gh failed' : text);
}

export async function ghOutput(run: GhRunner, args: string[], cwd: string): Promise<string> {
    const result = await run(args, cwd);
    if (result.code !== 0) {
        throw ghError(result);
    }
    return result.stdout;
}
