import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { MergeHook, WorktreeMergeStrategy } from '@ruimte/contracts';
import { configuredHooks, runnable } from './hook-files.ts';
import { GitError, git, runGit } from './run.ts';

/* The hooks a merge would run and a digest of what they are, which a confirm reads again to see that nothing changed. */
export interface MergeHooks {
    hooks: MergeHook[];
    digest: string;
}

/* The events of the git commands a checkout of the merge runs, as `worktree-merge.ts` runs them. */
interface HookedCheckout {
    cwd: string;
    events: readonly string[];
}

export const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'];
// Every command that moves a ref or writes the index fires these, a merge that git takes back included.
export const EVERY_WRITE = ['reference-transaction', 'post-index-change'];

/*
 * The hook events of an agent's merge, per checkout, read off what git fires for each command `worktree-merge.ts`
 * runs: the commit of the worktree's loose work, then a merge commit, a squash and its commit, or a rebase in the
 * worktree and a fast-forward of the target. A conflict taken back fires no event beyond these.
 */
export function mergeHookEvents(strategy: WorktreeMergeStrategy, commitsWork: boolean): { worktree: string[]; target: string[] } {
    const worktree = commitsWork ? [...COMMIT_HOOKS, ...EVERY_WRITE] : [];

    switch (strategy) {
        case 'merge':
            return { worktree, target: ['pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-merge', ...EVERY_WRITE] };
        case 'squash':
            return { worktree, target: ['post-merge', ...COMMIT_HOOKS, ...EVERY_WRITE] };
        case 'rebase':
            return {
                worktree: [...new Set([...worktree, 'pre-rebase', 'post-checkout', 'prepare-commit-msg', 'post-commit', 'post-rewrite', ...EVERY_WRITE])],
                target: ['post-merge', ...EVERY_WRITE]
            };
    }
}

async function hooksFolderOf(cwd: string): Promise<string> {
    // `--git-path` follows `core.hooksPath` and a linked worktree's common folder, and answers relative to `cwd`.
    const folder = (await git(['rev-parse', '--git-path', 'hooks'], cwd))?.trim();

    if (!folder) {
        throw new GitError('git-failed', `Ruimte could not read where the hooks of ${cwd} are, so nothing was merged.`);
    }

    return resolve(cwd, folder);
}

interface Found {
    hook: MergeHook;
    // What the digest stands for: the file's bytes, or the configured command.
    content: string;
}

async function hooksIn(checkout: HookedCheckout, found: Map<string, Found>): Promise<void> {
    if (checkout.events.length === 0) {
        return;
    }

    const folder = await hooksFolderOf(checkout.cwd);

    for (const event of checkout.events) {
        const path = join(folder, event);

        if (!(await runnable(path))) {
            continue;
        }

        const key = `file\0${path}`;

        if (!found.has(key)) {
            const bytes = await readFile(path);

            found.set(key, { hook: { name: event, events: [event], path }, content: createHash('sha256').update(bytes).digest('hex') });
        }
    }

    const configured = await runGit(['config', '-z', '--get-regexp', '^hook\\.'], checkout.cwd);

    // Exit 1 is no hook configured. Any other failure would let a merge run hooks nobody was shown.
    if (configured.code > 1) {
        throw new GitError('git-failed', `Ruimte could not read which hooks the configuration of ${checkout.cwd} names, so nothing was merged.`);
    }

    for (const [name, hook] of configuredHooks(configured.stdout)) {
        const events = hook.events.filter((event) => checkout.events.includes(event));

        // Git refuses to run an event whose configured hook has no command, so such a hook runs nothing.
        if (!hook.enabled || hook.command === undefined || events.length === 0) {
            continue;
        }

        const key = `config\0${name}\0${hook.command}`;
        const known = found.get(key);

        if (known === undefined) {
            found.set(key, { hook: { name, events, command: hook.command }, content: hook.command });
        } else {
            known.hook.events = [...new Set([...known.hook.events, ...events])];
        }
    }
}

/* Reads the hooks the checkouts of a merge would run, in a fixed order, so the same hooks give the same digest. */
export async function readMergeHooks(checkouts: readonly HookedCheckout[]): Promise<MergeHooks> {
    const found = new Map<string, Found>();

    for (const checkout of checkouts) {
        await hooksIn(checkout, found);
    }

    const sorted = [...found.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, entry]) => entry);
    const digest = createHash('sha256')
        .update(JSON.stringify(sorted.map(({ hook, content }) => [hook.name, hook.path ?? null, hook.command ?? null, [...hook.events].sort(), content])))
        .digest('hex');

    return { hooks: sorted.map(({ hook }) => hook), digest };
}
