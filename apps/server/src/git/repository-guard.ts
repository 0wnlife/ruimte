import { copyFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import { bestEffort } from '../best-effort.ts';
import { realOfNearest, realOrNull } from '../disk/real-path.ts';
import { isTrustedGitFolder } from './bare-repository.ts';
import { hooksOfRepository, parseCommand, refusalOf, runsNothing, type GitCommand, type JudgedRepository } from './repository-commands.ts';
import { parseConfig, safeConfig, type ConfigEntry } from './repository-config.ts';

/*
 * Git on this machine in a repository that a process inside an environment can write. Such a process can have its
 * configuration name a command (`core.fsmonitor`, a filter, a hook), and git would run that here, as the person. So git
 * never reads that configuration: it gets the repository's own git folder with a shared folder (`GIT_COMMON_DIR`) of
 * Ruimte's beside it, which links to everything of the real one but its configuration and hooks, and holds a
 * configuration of the settings that name no command. Reads go on that way without a word. A command a person or an
 * agent starts is refused first when the repository names something it would have run.
 *
 * Nothing here asks git which repository a folder is in, and nothing is checked first and read again by git later: a
 * process inside may change the repository in between.
 */

/* Which folders processes inside environments can write, as one daemon knows it. */
export interface WritableFolders {
    /* Whether any project of this machine runs in an environment; without one nothing here does anything. */
    any(): boolean;
    /* Whether a real path lies in such a folder. */
    holds(path: string): boolean;
    /*
     * Where the worktrees of this machine are. The git folder of a worktree never lies there itself, so one that does was
     * put there by whoever works in it.
     */
    worktreeFolders(): readonly string[];
    /* A folder no environment shows, for the configurations git gets instead. */
    readonly scratch: string;
}

const guards = new Set<WritableFolders>();

/* Has every git of this process mind these folders, until the answer is called. */
export function guardRepositories(folders: WritableFolders): () => void {
    guards.add(folders);

    return () => {
        guards.delete(folders);
    };
}

/* A repository as its files say it is. */
interface Repository {
    own: string;
    common: string;
    /* The top of the checkout; null for a git folder without one. */
    work: string | null;
}

/* How to run a git command in place of the command itself. */
export type GuardedRun =
    | { kind: 'answered'; code: number; stderr: string }
    /* `done` always follows the run: what git wrote beside the links goes to the real folder, and the scratch folder goes. */
    | { kind: 'run'; args: string[]; env: Record<string, string>; done(): Promise<void> };

const REFUSED_CODE = 1;
const NOT_A_REPOSITORY = { kind: 'answered', code: 128, stderr: 'fatal: not a git repository (or any of the parent directories): .git' } as const;
const CONFIG_TIMEOUT_MS = 30_000;

// These run no command of a repository that is there already, and git finds its own way.
const WITHOUT_REPOSITORY = new Set(['check-ref-format', 'clone', 'init', 'version']);
// These answer or write the paths and settings of the real folder and run nothing, given the settings in `RAW_SETTINGS`.
const RAW = new Set(['config', 'remote', 'rev-parse']);

// What git may start for itself in a repository: nothing in a submodule, and nothing that outlives the folder it is given.
const SETTINGS: ReadonlyArray<readonly [string, string]> = [
    ['core.fsmonitor', 'false'],
    ['submodule.recurse', 'false'],
    ['push.recurseSubmodules', 'no'],
    ['diff.ignoreSubmodules', 'dirty'],
    ['diff.submodule', 'short'],
    ['status.submoduleSummary', 'false'],
    ['gc.auto', '0'],
    ['maintenance.auto', 'false']
];
const NO_HOOKS: readonly [string, string] = ['core.hooksPath', '/dev/null'];

// Not a folder on this machine, whose own hooks a push runs, and no helper an address names.
const PROTOCOLS = 'http:https:ssh:git';

function isRaw({ name, args }: GitCommand): boolean {
    return RAW.has(name) || (name === 'worktree' && args[0] !== 'add');
}

function settingsEnv(settings: ReadonlyArray<readonly [string, string]>, env: Record<string, string> | undefined): Record<string, string> {
    const given = Number.parseInt(env?.GIT_CONFIG_COUNT ?? process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
    const added: Record<string, string> = { GIT_CONFIG_COUNT: String(given + settings.length) };

    settings.forEach(([key, value], i) => {
        added[`GIT_CONFIG_KEY_${given + i}`] = key;
        added[`GIT_CONFIG_VALUE_${given + i}`] = value;
    });

    return added;
}

async function isFolder(path: string): Promise<boolean> {
    return (await stat(path).catch(() => null))?.isDirectory() === true;
}

/* The path a file of git's names, with or without a word in front, from the folder that file is in. */
async function pathIn(file: string, word: string): Promise<string | null> {
    const text = (await readFile(file, 'utf8').catch(() => '')).trim();

    return text.startsWith(word) && text.length > word.length ? await realOrNull(resolve(dirname(file), text.slice(word.length).trim())) : null;
}

async function repositoryAt(own: string, work: string | null): Promise<Repository> {
    return { own, common: (await pathIn(join(own, 'commondir'), '')) ?? own, work };
}

/* The repository a folder is in, found the way git does, or null outside one. */
async function repositoryOf(folder: string): Promise<Repository | null> {
    for (let current = folder; ; current = dirname(current)) {
        const git = join(current, '.git');
        const own = (await isFolder(git)) ? await realOrNull(git) : await pathIn(git, 'gitdir:');

        if (own !== null) {
            return await repositoryAt(own, current);
        }

        if ((await isFolder(join(current, 'objects'))) || (await lstat(join(current, 'commondir')).catch(() => null)) !== null) {
            if ((await lstat(join(current, 'HEAD')).catch(() => null)) !== null) {
                return await repositoryAt(current, null);
            }
        }

        if (dirname(current) === current) {
            return null;
        }
    }
}

async function guardOf(paths: readonly string[], gitFolders: readonly string[]): Promise<WritableFolders | null> {
    for (const guard of guards) {
        if (!guard.any()) {
            continue;
        }

        const worktrees = await Promise.all(guard.worktreeFolders().map((folder) => realOfNearest(folder)));

        if ([...paths, ...gitFolders].some((path) => guard.holds(path)) || gitFolders.some((path) => worktrees.some((folder) => isWithin(folder, path)))) {
            return guard;
        }
    }

    return null;
}

/* The settings that count in a repository, wherever they are set; only read, which runs nothing. */
async function readConfig({ own, common }: Repository): Promise<ConfigEntry[] | string> {
    const reading = Bun.spawn(['git', 'config', '--list', '-z', '--show-scope', '--includes'], {
        cwd: own,
        env: { ...process.env, GIT_DIR: own, GIT_COMMON_DIR: common, LC_ALL: 'C' },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        // An included file may be a pipe nobody writes to.
        timeout: CONFIG_TIMEOUT_MS,
        killSignal: 'SIGKILL'
    });
    const [stdout, stderr, code] = await Promise.all([new Response(reading.stdout).text(), new Response(reading.stderr).text(), reading.exited]);

    return code === 0 ? parseConfig(stdout) : stderr.trim() || 'its settings could not be read';
}

// The settings a read goes by, which are asked for many times a minute. An action reads them again.
const knownConfigs = new Map<string, { stamp: string; entries: ConfigEntry[] }>();

async function stampOf({ own, common }: Repository): Promise<string> {
    const files = [join(common, 'config'), join(own, 'config.worktree')];
    const stats = await Promise.all(files.map((file) => stat(file, { bigint: true }).catch(() => null)));

    return [common, ...stats.map((found) => (found === null ? '' : `${found.ino}:${found.size}:${found.mtimeNs}:${found.ctimeNs}`))].join('\0');
}

async function configOf(repository: Repository, fresh: boolean): Promise<ConfigEntry[] | string> {
    const stamp = await stampOf(repository);
    const known = knownConfigs.get(repository.own);

    if (!fresh && known?.stamp === stamp) {
        return known.entries;
    }

    const entries = await readConfig(repository);

    // A file it includes changes without the stamp.
    if (typeof entries === 'string' || entries.some(({ key }) => key.startsWith('include'))) {
        knownConfigs.delete(repository.own);
    } else {
        knownConfigs.set(repository.own, { stamp, entries });
    }

    return entries;
}

const OWN_ENTRIES = new Set(['config', 'config.worktree', 'config.lock', 'hooks']);
// Files git makes later on, for which a link has to stand already or they would end up in the scratch folder.
const LATER_FILES = ['packed-refs', 'shallow'];
const LATER_FOLDERS = ['logs', 'worktrees'];

interface SharedFolder {
    path: string;
    config: string;
}

/* A shared folder that stands for the real one, without its configuration and hooks. */
async function shareWithoutConfig(guard: WritableFolders, repository: Repository, entries: readonly ConfigEntry[], writes: boolean): Promise<SharedFolder> {
    await mkdir(guard.scratch, { recursive: true, mode: 0o700 });
    const path = await mkdtemp(join(guard.scratch, 'run-'));

    try {
        if (writes) {
            for (const name of LATER_FOLDERS) {
                await mkdir(join(repository.common, name), { recursive: true });
            }
        }

        const names = new Set([...(await readdir(repository.common)), ...LATER_FILES]);

        await Promise.all(
            [...names]
                .filter((name) => !OWN_ENTRIES.has(name))
                .map(async (name) => {
                    const target = join(repository.common, name);

                    try {
                        await symlink(target, join(path, name), (await isFolder(target)) ? 'junction' : 'file');
                    } catch (e) {
                        // Windows links files only for a person who may; `copyBack` returns what git changed in the copy.
                        if (process.platform !== 'win32') {
                            throw e;
                        }
                        await copyFile(target, join(path, name)).catch(() => undefined);
                    }
                })
        );
        const config = safeConfig(entries, repository.work === null);

        await writeFile(join(path, 'config'), config, { mode: 0o600 });

        return { path, config };
    } catch (e) {
        await rm(path, { recursive: true, force: true });

        throw e;
    }
}

/* Moves what git wrote beside the links to the real folder. */
async function copyBack(shared: SharedFolder, repository: Repository): Promise<void> {
    for (const entry of await readdir(shared.path, { withFileTypes: true })) {
        if (OWN_ENTRIES.has(entry.name) || entry.isSymbolicLink() || entry.name.endsWith('.lock')) {
            continue;
        }

        const from = join(shared.path, entry.name);
        const to = join(repository.common, entry.name);

        if (entry.isFile()) {
            const [written, there] = await Promise.all([readFile(from), readFile(to).catch(() => null)]);

            if (there === null || !written.equals(there)) {
                await copyFile(from, to);
            }
        } else if (entry.isDirectory()) {
            await cp(from, to, { recursive: true, force: true });
        }
    }
}

async function configFile(file: string, args: readonly string[]): Promise<string> {
    const running = Bun.spawn(['git', 'config', '--file', file, ...args], { cwd: dirname(file), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, code] = await Promise.all([new Response(running.stdout).text(), new Response(running.stderr).text(), running.exited]);

    // 5 is a setting that was not there to take away.
    if (code !== 0 && code !== 5) {
        throw new Error(stderr.trim() || `git config failed for ${file}`);
    }

    return stdout;
}

function valuesByKey(listed: string): Map<string, string[]> {
    const values = new Map<string, string[]>();

    for (const setting of listed.split('\0').filter((text) => text !== '')) {
        const newline = setting.indexOf('\n');
        const key = newline === -1 ? setting : setting.slice(0, newline);

        values.set(key, [...(values.get(key) ?? []), newline === -1 ? 'true' : setting.slice(newline + 1)]);
    }

    return values;
}

/* Writes the settings a command changed, such as the upstream of a branch it published, to the real configuration. */
async function replayConfig(shared: SharedFolder, repository: Repository): Promise<void> {
    const file = join(shared.path, 'config');

    if ((await readFile(file, 'utf8')) === shared.config) {
        return;
    }

    const before = join(shared.path, 'config.before');

    await writeFile(before, shared.config);
    const [old, now] = [valuesByKey(await configFile(before, ['--list', '-z'])), valuesByKey(await configFile(file, ['--list', '-z']))];
    const real = join(repository.common, 'config');

    for (const key of new Set([...old.keys(), ...now.keys()])) {
        const values = now.get(key) ?? [];

        if (JSON.stringify(values) === JSON.stringify(old.get(key) ?? [])) {
            continue;
        }

        await configFile(real, ['--unset-all', key]);

        for (const value of values) {
            await configFile(real, ['--add', key, value]);
        }
    }
}

/* The arguments without the ones that send git into a submodule, whose own settings it would go by there. */
function withoutSubmodules({ settings, name, args }: GitCommand): string[] {
    if (name === 'status' || name === 'diff') {
        const kept = args.filter((arg) => arg !== '--ignore-submodules=none');

        return [...settings, name, ...(kept.includes('--ignore-submodules=all') ? [] : ['--ignore-submodules=dirty']), ...kept];
    }

    return [...settings, name, ...(name === 'fetch' || name === 'pull' ? ['--no-recurse-submodules'] : []), ...args];
}

/* A bundle is read by the same rule as a repository on this disk, so only a fetch from one may use it. */
async function readsBundle({ name, args }: GitCommand): Promise<boolean> {
    if (name !== 'fetch') {
        return false;
    }

    const source = args.find((arg) => !arg.startsWith('-'));

    return source !== undefined && isAbsolute(source) && (await stat(source).catch(() => null))?.isFile() === true;
}

/* Runs git for this module itself in a repository, for what it has to know before a command. */
async function ask(
    guard: WritableFolders,
    repository: Repository,
    entries: readonly ConfigEntry[],
    args: string[],
    env: Record<string, string>
): Promise<string> {
    const { env: safe, done } = await inShared(guard, repository, entries, { settings: [], name: args[0]!, args: args.slice(1) }, env, false);

    try {
        const asking = Bun.spawn(['git', ...args], {
            cwd: repository.work ?? repository.own,
            env: { ...process.env, ...safe },
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe'
        });
        const [stdout, stderr, code] = await Promise.all([new Response(asking.stdout).text(), new Response(asking.stderr).text(), asking.exited]);

        if (code !== 0) {
            throw new Error(stderr.trim() || `git ${args[0]} failed`);
        }

        return stdout;
    } finally {
        await done();
    }
}

/* The submodules with a checkout of their own among what an index holds, relative to the top. */
async function checkedOutSubmodules(
    guard: WritableFolders,
    repository: Repository,
    entries: readonly ConfigEntry[],
    env: Record<string, string>
): Promise<string[]> {
    if (repository.work === null) {
        return [];
    }

    const listed = await ask(guard, repository, entries, ['ls-files', '--stage', '-z'], env);
    const paths = listed.split('\0').flatMap((line) => (line.startsWith('160000 ') ? [line.slice(line.indexOf('\t') + 1)] : []));
    const present = await Promise.all(paths.map(async (path) => (await lstat(join(repository.work!, path, '.git')).catch(() => null)) !== null));

    return [...new Set(paths.filter((_path, i) => present[i]))];
}

function judged(guard: WritableFolders, repository: Repository, entries: readonly ConfigEntry[]): JudgedRepository {
    return {
        entries,
        common: repository.common,
        top: repository.work ?? repository.own,
        holds: async (path) => guard.holds(await realOfNearest(path)),
        submodules: () => checkedOutSubmodules(guard, repository, entries, {})
    };
}

function baseEnv(repository: Repository): Record<string, string> {
    return { GIT_DIR: repository.own, ...(repository.work === null ? {} : { GIT_WORK_TREE: repository.work }) };
}

async function inShared(
    guard: WritableFolders,
    repository: Repository,
    entries: readonly ConfigEntry[],
    command: GitCommand,
    env: Record<string, string> | undefined,
    writes: boolean
): Promise<Extract<GuardedRun, { kind: 'run' }>> {
    const hooks = await hooksOfRepository(judged(guard, repository, entries));
    // The hooks of the shared folder are left out as it is; a folder the settings name has to be switched off.
    const settings = hooks === null || hooks === join(repository.common, 'hooks') ? SETTINGS : [...SETTINGS, NO_HOOKS];
    const shared = await shareWithoutConfig(guard, repository, entries, writes);

    return {
        kind: 'run',
        args: withoutSubmodules(command),
        env: {
            ...env,
            ...baseEnv(repository),
            GIT_COMMON_DIR: shared.path,
            GIT_ALLOW_PROTOCOL: (await readsBundle(command)) ? 'file' : PROTOCOLS,
            ...settingsEnv(settings, env)
        },
        done: async () => {
            try {
                if (writes) {
                    await copyBack(shared, repository);
                    await replayConfig(shared, repository);
                }
            } catch (e) {
                console.warn(`Writing what git changed in the settings of ${repository.common} failed:`, e);
            } finally {
                await bestEffort('Removing the folder of a git run', rm(shared.path, { recursive: true, force: true }));
            }
        }
    };
}

/* Git's own check before it removes a worktree without force, which it would do by the settings of the worktree. */
async function refuseRemoval(guard: WritableFolders, entries: readonly ConfigEntry[], path: string): Promise<GuardedRun | null> {
    const real = await realOrNull(path);
    const worktree = real === null ? null : await repositoryOf(real);

    if (real === null || worktree === null || worktree.work !== real) {
        return null;
    }

    if ((await checkedOutSubmodules(guard, worktree, entries, {})).length > 0) {
        return { kind: 'answered', code: 128, stderr: 'fatal: working trees containing submodules cannot be moved or removed' };
    }

    return (await ask(guard, worktree, entries, ['status', '--porcelain', '--ignore-submodules=dirty'], {})) === ''
        ? null
        : { kind: 'answered', code: 128, stderr: `fatal: '${path}' contains modified or untracked files, use --force to delete it` };
}

interface Found {
    guard: WritableFolders;
    repository: Repository;
}

async function guardedRepository(cwd: string): Promise<Found | 'none' | null> {
    if (![...guards].some((guard) => guard.any())) {
        return null;
    }

    const folder = await realOrNull(cwd);

    if (folder === null) {
        return null;
    }

    const repository = await repositoryOf(folder);

    if (repository === null) {
        return (await guardOf([folder], [])) === null ? null : 'none';
    }

    const guard = await guardOf([folder, ...(repository.work === null ? [] : [repository.work])], [repository.own, repository.common]);

    return guard === null ? null : { guard, repository };
}

/* Whether a process inside an environment can write a folder or the repository it is in, so nothing in it may name what runs here. */
export async function isWrittenInside(folder: string): Promise<boolean> {
    return (await guardedRepository(folder)) !== null;
}

/* Whether git takes a git folder it stands in for a repository under `safe.bareRepository=explicit`. */
async function trustsBare({ own, work }: Repository): Promise<boolean> {
    return work !== null || basename(own) === '.git' || own.includes(`${sep}.git${sep}`) || (await isTrustedGitFolder(own));
}

/*
 * How to run a git command in a folder: null as it is, when no process of an environment can write the repository there.
 * A git with an index of its own is Ruimte's, about its own checkpoints, and is never refused.
 */
export async function guardGit(args: readonly string[], cwd: string, env?: Record<string, string>): Promise<GuardedRun | null> {
    const command = parseCommand(args);

    if (WITHOUT_REPOSITORY.has(command.name)) {
        return null;
    }

    const found = await guardedRepository(cwd);

    if (found === null) {
        return null;
    }

    if (found === 'none') {
        // Settings are read outside a repository too, and reading them runs nothing.
        return command.name === 'config' ? null : NOT_A_REPOSITORY;
    }

    const { guard, repository } = found;

    if (!(await trustsBare(repository))) {
        return { kind: 'answered', code: 128, stderr: `fatal: cannot use bare repository '${repository.own}' (safe.bareRepository is 'explicit')` };
    }

    const ownIndex = env?.GIT_INDEX_FILE !== undefined;
    const reads = ownIndex || runsNothing(command);
    const raw: Extract<GuardedRun, { kind: 'run' }> = {
        kind: 'run',
        args: [...args],
        env: {
            ...env,
            ...baseEnv(repository),
            // A partial clone would fetch what it lacks by the settings of the repository.
            GIT_NO_LAZY_FETCH: '1',
            GIT_ALLOW_PROTOCOL: 'none',
            ...settingsEnv(command.name === 'config' || command.name === 'rev-parse' ? [] : [...SETTINGS, NO_HOOKS], env)
        },
        done: async () => undefined
    };
    const removes = command.name === 'worktree' && command.args[0] === 'remove';

    if (isRaw(command) && !removes) {
        return raw;
    }

    const entries = await configOf(repository, !reads);

    if (typeof entries === 'string') {
        return { kind: 'answered', code: 128, stderr: entries };
    }

    if (!reads && !removes) {
        const refused = await refusalOf(judged(guard, repository, entries), [command]);

        if (refused !== null) {
            return { kind: 'answered', code: REFUSED_CODE, stderr: refused };
        }
    }

    if (removes) {
        const path = command.args.at(-1)!;
        const kept = command.args.includes('--force') ? null : await refuseRemoval(guard, entries, path);

        return kept ?? { ...raw, args: command.args.includes('--force') ? raw.args : [...command.settings, 'worktree', 'remove', '--force', path] };
    }

    if (ownIndex && command.name === 'add') {
        const submodules = await checkedOutSubmodules(guard, repository, entries, env!);
        const excludes = submodules.map((path) => `:(exclude,literal)${path}`);

        if (submodules.length > 0 && command.args.includes('--pathspec-from-file=-')) {
            return { kind: 'answered', code: REFUSED_CODE, stderr: 'Ruimte adds no files by a list where submodules are checked out.' };
        }

        const separator = excludes.length === 0 || command.args.includes('--') ? [] : ['--'];

        return await inShared(guard, repository, entries, { ...command, args: [...command.args, ...separator, ...excludes] }, env, true);
    }

    return await inShared(guard, repository, entries, command, env, !reads || command.name === 'update-ref');
}

/* What a program that runs git itself, such as `gh`, gets so its git reads no settings of the repository either. */
export async function guardProgram(cwd: string, env?: Record<string, string>): Promise<GuardedRun | null> {
    const guarded = await guardGit(['log'], cwd, env);

    // Outside a repository there is nothing to keep it from, and what it is asked may need none.
    return guarded === NOT_A_REPOSITORY ? null : guarded;
}

/*
 * Why the repository a folder is in would have one of these git commands run something it names, or null. For work of
 * several steps, so it is refused before the first one changed anything.
 */
export async function repositoryRefusal(cwd: string, commands: ReadonlyArray<readonly string[]>): Promise<string | null> {
    const found = await guardedRepository(cwd);

    if (found === null || found === 'none') {
        return null;
    }

    const entries = await configOf(found.repository, true);

    return typeof entries === 'string' ? entries : await refusalOf(judged(found.guard, found.repository, entries), commands.map(parseCommand));
}
