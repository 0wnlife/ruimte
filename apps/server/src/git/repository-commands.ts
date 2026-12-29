import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { configuredHooks, runnable } from './hook-files.ts';
import { COMMIT_HOOKS, EVERY_WRITE } from './merge-hooks.ts';
import { commandsNamed, isOfRepository, isOn, type CommandUse, type ConfigEntry } from './repository-config.ts';

/* A git command without the settings in front of it (`-c key=value`). */
export interface GitCommand {
    settings: string[];
    name: string;
    args: string[];
}

export function parseCommand(args: readonly string[]): GitCommand {
    let at = 0;

    while (args[at] === '-c') {
        at += 2;
    }

    return { settings: args.slice(0, at), name: args[at] ?? '', args: args.slice(at + 1) };
}

/* What of a repository's own a git command would run. */
interface Reach {
    /* What a person is told to do in a terminal instead. */
    verb: string;
    hooks: readonly string[];
    uses: readonly CommandUse[];
    /* Whether git looks into the submodules, where it goes by the settings of each. */
    submodules: boolean;
}

const JOINS = ['pre-merge-commit', 'post-merge', ...COMMIT_HOOKS];
const REPLAYS = ['pre-rebase', 'post-checkout', 'post-rewrite', 'applypatch-msg', 'pre-applypatch', 'post-applypatch', ...COMMIT_HOOKS];

// Commands that only read, or write what no hook or setting of the repository has a say in once Ruimte switched those off.
const READS = new Set([
    'blame',
    'bundle',
    'cat-file',
    'check-attr',
    'check-ignore',
    'commit-tree',
    'config',
    'count-objects',
    'describe',
    'diff',
    'diff-files',
    'diff-index',
    'diff-tree',
    'for-each-ref',
    'grep',
    'hash-object',
    'log',
    'ls-files',
    'ls-tree',
    'merge-base',
    'merge-tree',
    'mktree',
    'name-rev',
    'reflog',
    'remote',
    'rev-list',
    'rev-parse',
    'shortlog',
    'show',
    'show-ref',
    'status',
    'symbolic-ref',
    'update-index',
    // Only refs of Ruimte's own.
    'update-ref',
    'var',
    'write-tree'
]);

function reach(verb: string, hooks: readonly string[], uses: readonly CommandUse[], submodules = true): Reach {
    return { verb, hooks: [...hooks, ...EVERY_WRITE], uses, submodules };
}

/* What a command would run, null for one that runs nothing of the repository, and `unknown` for one Ruimte cannot judge. */
function reachOf({ name, args }: GitCommand): Reach | null | 'unknown' {
    if (READS.has(name)) {
        return null;
    }

    switch (name) {
        case 'add':
            return reach('Stage', [], ['content']);
        case 'commit':
            return reach('Commit', COMMIT_HOOKS, ['content', 'sign']);
        case 'merge':
            return reach('Merge', JOINS, ['content', 'merge', 'sign']);
        case 'rebase':
            return reach('Rebase', REPLAYS, ['content', 'merge', 'sign']);
        case 'cherry-pick':
        case 'revert':
            return reach('Do this', COMMIT_HOOKS, ['content', 'merge', 'sign']);
        case 'pull':
            return reach('Pull', [...JOINS, ...REPLAYS], ['content', 'merge', 'sign', 'network']);
        case 'fetch':
            return reach('Fetch', [], ['network'], false);
        case 'push':
            return reach('Push', ['pre-push'], ['network', 'sign'], false);
        case 'checkout':
        case 'switch':
            return reach('Switch branches', ['post-checkout'], ['content', 'merge']);
        case 'restore':
        case 'reset':
        case 'rm':
        case 'read-tree':
            return reach('Do this', [], ['content']);
        case 'stash':
            return args[0] === 'list' ? null : reach('Do this', ['post-checkout'], ['content', 'merge']);
        case 'branch':
            return args.some((arg) => ['--move', '--delete', '-m', '-M', '-d', '-D'].includes(arg)) ? reach('Do this', [], [], false) : null;
        case 'worktree':
            if (args[0] === 'add') {
                return reach('Do this', ['post-checkout'], ['content'], false);
            }

            return args[0] === 'remove' ? { verb: 'Do this', hooks: [], uses: [], submodules: true } : null;
        default:
            return 'unknown';
    }
}

/* Whether a command runs nothing a repository names, given the settings Ruimte runs it with. */
export function runsNothing(command: GitCommand): boolean {
    return reachOf(command) === null;
}

/* What is known of a repository when a command is judged. */
export interface JudgedRepository {
    /* The settings that count in this checkout, a person's own included, in the order git reads them. */
    entries: readonly ConfigEntry[];
    common: string;
    /* Where git runs its hooks: the top of the checkout, or the repository itself without one. */
    top: string;
    /* Whether a process of the environment can write there. */
    holds(path: string): Promise<boolean>;
    /* The submodules checked out in it, asked only when one matters. */
    submodules(): Promise<readonly string[]>;
}

/* The folder of hooks the repository has a say in, or null when the person keeps one elsewhere for every repository. */
export async function hooksOfRepository({ entries, common, top, holds }: JudgedRepository): Promise<string | null> {
    const chosen = entries.findLast((entry) => entry.key === 'core.hookspath' && entry.scope !== 'command');

    if (chosen?.value === undefined || chosen.value === null || chosen.value === '') {
        return join(common, 'hooks');
    }

    const path = chosen.value.startsWith('~/') ? join(homedir(), chosen.value.slice(2)) : chosen.value;
    const folder = resolve(top, path);

    return isOfRepository(chosen) || !isAbsolute(path) || (await holds(folder)) ? folder : null;
}

async function hookNamed(repository: JudgedRepository, events: readonly string[]): Promise<string | null> {
    const folder = await hooksOfRepository(repository);

    for (const event of folder === null ? [] : events) {
        if (await runnable(join(folder!, event))) {
            return `runs a ${event} hook`;
        }
    }

    const own = repository.entries.filter((entry) => isOfRepository(entry) && entry.key.startsWith('hook.'));

    for (const [name, hook] of configuredHooks(own.map((entry) => `${entry.key}\n${entry.value ?? ''}`).join('\0'))) {
        // Its command or its event may come from the person's settings, so either one here makes it the repository's.
        if (hook.enabled && (hook.events.length === 0 || hook.events.some((event) => events.includes(event)))) {
            return `configures a hook (${name})`;
        }
    }

    return null;
}

function refusal(verb: string, says: string): string {
    return `This repository ${says}. A process in the environment of this project can change that, so Ruimte does not run it on this machine. ${verb} in a terminal of this project, where it runs inside.`;
}

const HOOKS_OFF = 'core.hooksPath=/dev/null';

/*
 * Why Ruimte runs none of these commands in a repository a process of an environment can write, or null when they run
 * nothing the repository names. What it cannot judge counts as a command.
 */
export async function refusalOf(repository: JudgedRepository, commands: readonly GitCommand[]): Promise<string | null> {
    for (const command of commands) {
        const reached = reachOf(command);

        if (reached === null) {
            continue;
        }

        if (reached === 'unknown') {
            return refusal('Do this', `may name commands that git ${command.name} runs`);
        }

        const uses = new Set(reached.uses);

        if (
            !command.args.some((arg) => arg === '--gpg-sign' || arg.startsWith('-S')) &&
            !isOn(repository.entries, command.name === 'push' ? 'push.gpgsign' : 'commit.gpgsign')
        ) {
            uses.delete('sign');
        }

        const named = commandsNamed(repository.entries, uses)[0];

        if (named !== undefined) {
            return refusal(reached.verb, named);
        }

        const hook = command.settings.includes(HOOKS_OFF) ? null : await hookNamed(repository, reached.hooks);

        if (hook !== null) {
            return refusal(reached.verb, hook);
        }

        if (reached.submodules && (await repository.submodules()).length > 0) {
            return refusal(reached.verb, 'has submodules checked out, and the settings of each can name commands');
        }
    }

    return null;
}
