import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendLaunch, ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { shareInside } from './boot.ts';
import { Environments, type EnvironmentAgents, type EnvironmentProvider, type EnvironmentState, type EnvironmentStatus } from './environments.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

interface Spawned {
    options: ChatSpawnOptions;
    written: string[];
    killed: string[];
}

/* What a program inside answers: text that ends it with that exit code, or `relay` for a guest that listens and stays. */
type Answer = { stdout: string; code?: number; atOnce?: boolean } | 'relay';

/* A spawn that runs nothing: each program inside answers what `reply` says for its argv. */
function fakeSpawn(reply: (argv: string[]) => Answer) {
    const spawned: Spawned[] = [];
    const spawn = (options: ChatSpawnOptions): ChatProcess => {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({
            start: (start) => {
                controller = start;
            }
        });
        const entry: Spawned = { options, written: [], killed: [] };
        const answer = reply(options.command);
        const encode = (text: string) => new TextEncoder().encode(text);

        spawned.push(entry);
        if (typeof answer === 'object' && answer.atOnce === true) {
            queueMicrotask(() => {
                controller.close();
                options.onExit(answer.code ?? 0);
            });
        } else if (answer === 'relay') {
            // A banner first, which the relay has to skip, then the guest's ready frame.
            queueMicrotask(() => controller.enqueue(encode('Welcome to the container\n{"c":-1,"t":"r"}\n')));
        }

        return {
            pid: 4000 + spawned.length,
            stdin: {
                write: (chunk: string) => entry.written.push(chunk),
                flush: () => undefined,
                end: () => {
                    if (typeof answer === 'object' && answer.atOnce !== true) {
                        controller.enqueue(encode(answer.stdout));
                        controller.close();
                        queueMicrotask(() => options.onExit(answer.code ?? 0));
                    }
                }
            },
            stdout,
            kill: (signal) => entry.killed.push(signal)
        };
    };

    return { spawn, spawned };
}

const PREFIX = ['docker', 'exec', '-i'];

function provider(state: { value: EnvironmentState }, overrides: Partial<EnvironmentProvider> = {}): EnvironmentProvider {
    return {
        id: 'docker/container',
        instance: 1,
        title: 'Docker',
        description: '',
        joinsArguments: false,
        actions: [],
        network: () => Promise.resolve('isolated'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: state.value }),
        control: (_target, action) => {
            state.value = action === 'stop' || action === 'remove' ? 'stopped' : 'running';

            return Promise.resolve();
        },
        exec: (_target, { tty }) => Promise.resolve(tty ? [...PREFIX, '-t', 'box'] : [...PREFIX, 'box']),
        mounts: (target) => Promise.resolve([{ host: target.folder, inside: '/workspaces/app' }]),
        ...overrides
    };
}

/* The script a program inside runs: the argument after `sh -c`, wherever the prefix ends. */
function scriptOf(argv: string[]): string {
    return argv[argv.indexOf('-c') + 1] ?? '';
}

function insideAnswers(missing = '', inside: { path?: string; found?: string; afterInstall?: string; network?: string } = {}): (argv: string[]) => Answer {
    let installed = false;

    return (argv) => {
        // The whole line, so a prefix that joins its arguments into one, as ssh does, answers the same.
        const script = argv.join(' ');

        if (script.includes('ruimte-relay')) {
            return 'relay';
        }
        if (script.includes('missing=')) {
            return { stdout: `/home/dev\n${missing}\n${inside.path ?? ''}\n${inside.found ?? ''}\n${inside.network ?? ''}` };
        }
        if (script.includes('eval "$2"')) {
            installed = true;
            return { stdout: '' };
        }
        if (script.includes('login_path=${1:-$PATH}')) {
            return { stdout: installed ? (inside.afterInstall ?? '') : (inside.found ?? '') };
        }
        if (script.includes('ruimte-env.XXXXXX')) {
            return { stdout: '/tmp/ruimte-env.abc' };
        }
        return { stdout: '' };
    };
}

let folder: string;
let folders: Map<string, string>;
let environments: Environments;
let fake: ReturnType<typeof fakeSpawn>;
const state = { value: 'running' as EnvironmentState };

function withProviders(...providers: EnvironmentProvider[]): void {
    environments.attach({ environments: () => providers, onEnvironmentsChanged: () => () => undefined });
}

function setUp(reply: (argv: string[]) => Answer): void {
    fake = fakeSpawn(reply);
    environments = new Environments({
        spawn: fake.spawn,
        connect: () => new Socket(),
        folderOf: (projectId) => folders.get(projectId) ?? null,
        machineEnv: { PATH: '/usr/bin', HOME: '/home/me' },
        log: () => undefined
    });
    withProviders(provider(state));
    environments.serving(4210);
}

/* Lets the queued programs inside, each a turn of promises after the one before, run. */
async function settled(): Promise<void> {
    for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
    }
}

function chatLaunch(cwd: string): BackendLaunch {
    return { cwd, command: ['claude'], env: {} } as unknown as BackendLaunch;
}

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
    folders = new Map([['p1', folder]]);
    state.value = 'running';
    setUp(insideAnswers());
});

afterEach(async () => {
    environments.dispose();
    await rm(folder, { recursive: true, force: true });
});

describe('a project with no binding', () => {
    test('runs on the machine, its chats too', () => {
        expect(environments.placeNow(folder)).toEqual({ kind: 'machine' });
        const spawned = environments.decorate(chatLaunch(folder)).spawn!({ command: ['claude'], cwd: folder, env: {}, onExit: () => undefined });

        expect(spawned.pid).toBeGreaterThan(0);
        expect(fake.spawned.at(-1)!.options.command).toEqual(['claude']);
    });

    test('a launch made before the project was bound still runs inside once it is', async () => {
        const decorated = environments.decorate(chatLaunch(folder));
        await environments.bind('p1', 'docker/container');

        decorated.spawn!({ command: ['claude'], cwd: folder, env: {}, onExit: () => undefined });

        expect(fake.spawned.at(-1)!.options.command.slice(0, 4)).toEqual([...PREFIX, 'box']);
    });
});

describe('a bound project', () => {
    test('is ready once it runs: its hooks inside and a relay that listens', async () => {
        const status = await environments.bind('p1', 'docker/container');

        expect(status).toMatchObject({ environment: 'docker/container', state: 'running', ready: true });
        const writes = fake.spawned.filter((spawn) => scriptOf(spawn.options.command).includes('cat > "$1"'));
        expect(writes.map((spawn) => spawn.options.command.at(-1))).toEqual(['/home/dev/.claude/settings.json', '/home/dev/.codex/hooks.json']);
        expect(JSON.parse(writes[0]!.written.join('')).hooks.Stop).toBeDefined();
        expect(fake.spawned.filter((spawn) => spawn.options.command.includes('ruimte-relay') && spawn.options.command.at(-1) === '4210')).toHaveLength(1);
    });

    test('is failed, with what is missing, when the inside lacks a tool Ruimte needs', async () => {
        environments.dispose();
        setUp(insideAnswers(' base64 node-or-bun'));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({
            state: 'failed',
            detail: 'Docker lacks what Ruimte needs inside: base64, node-or-bun'
        });
        // A refused start gives the real reason, not only that it is not ready.
        expect(environments.placeNow(folder)).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('lacks what Ruimte needs inside') });
    });

    test('is failed with what the guest said when its relay ends before it listens', async () => {
        environments.dispose();
        const answers = insideAnswers();
        setUp((argv) => (argv.includes('ruimte-relay') ? { stdout: '', code: 127, atOnce: true } : answers(argv)));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ state: 'failed', ready: false });
        expect((await environments.status('p1')).detail).toContain('ended with 127');
    });

    test('gets no relay on the host network, where its loopback is that of the machine', async () => {
        withProviders(provider(state, { network: () => Promise.resolve('host') }));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ ready: true });
        expect(fake.spawned.some((spawn) => spawn.options.command.includes('ruimte-relay'))).toBe(false);
    });

    test('is failed when it does not share the project folder', async () => {
        withProviders(provider(state, { mounts: () => Promise.resolve([{ host: '/elsewhere', inside: '/w' }]) }));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({
            state: 'failed',
            detail: `Docker does not share the project folder ${folder}`
        });
    });

    test('runs a folder inside at its path there', async () => {
        await environments.bind('p1', 'docker/container');

        expect(environments.placeNow(join(folder, 'src'))).toMatchObject({ kind: 'inside', cwd: '/workspaces/app/src' });
    });

    test('runs nothing on the machine while it is stopped', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(environments.placeNow(folder)).toMatchObject({ kind: 'blocked' });
        const decorated = environments.decorate(chatLaunch(folder));
        expect(() => decorated.spawn!({ command: ['claude'], cwd: folder, env: {}, onExit: () => undefined })).toThrow('not ready');
    });

    test('becomes ready when a person starts it', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(await environments.control('p1', 'start')).toMatchObject({ state: 'running', ready: true });
        expect(environments.placeNow(folder).kind).toBe('inside');
    });

    test('says why when a start fails, and stays blocked', async () => {
        withProviders(provider(state, { control: () => Promise.reject(new Error('image not found')) }));
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(await environments.control('p1', 'start')).toMatchObject({ state: 'failed', detail: 'image not found' });
        expect(environments.placeNow(folder).kind).toBe('blocked');
    });

    test('never turns ready from a refresh that began before a stop', async () => {
        const answered = Promise.withResolvers<{ state: EnvironmentState }>();
        let asked = 0;
        withProviders(
            provider(state, {
                // The first status hangs until the stop is under way, as a slow provider would.
                status: () => (++asked === 1 ? answered.promise : Promise.resolve({ state: state.value }))
            })
        );
        const announced: boolean[] = [];
        environments.onChange((status) => announced.push(status.ready));

        const binding = environments.bind('p1', 'docker/container');
        const stopping = environments.control('p1', 'stop');
        answered.resolve({ state: 'running' });
        await binding;

        expect(await stopping).toMatchObject({ state: 'stopped', ready: false });
        expect(announced).not.toContain(true);
        expect(environments.placeNow(folder).kind).toBe('blocked');
    });

    test('starts a chat CLI inside, its variables on stdin and none of the machine variables', async () => {
        await environments.bind('p1', 'docker/container');
        const decorated = environments.decorate(chatLaunch(folder));
        const before = fake.spawned.length;

        decorated.spawn!({
            command: ['claude', '--add-dir', join(folder, 'docs')],
            cwd: folder,
            env: { PATH: '/usr/bin', HOME: '/home/me', RUIMTE_CONTEXT_TOKEN: 'token' },
            onExit: () => undefined
        });

        const chat = fake.spawned[before]!;
        expect(chat.options.command.slice(0, 4)).toEqual([...PREFIX, 'box']);
        expect(chat.options.command.slice(-6)).toEqual(['stdin', expect.any(String), '/workspaces/app', 'claude', '--add-dir', '/workspaces/app/docs']);
        expect(chat.options.env).toEqual({ PATH: '/usr/bin', HOME: '/home/me' });
        expect(Buffer.from(chat.written[0]!.trim(), 'base64').toString()).toBe("export RUIMTE_CONTEXT_TOKEN='token'\n");
    });

    test('quotes the command into one argument for a prefix that joins its arguments, as ssh does', async () => {
        withProviders(provider(state, { joinsArguments: true, exec: () => Promise.resolve(['ssh', 'devbox']) }));
        await environments.bind('p1', 'docker/container');
        const before = fake.spawned.length;

        environments.decorate(chatLaunch(folder)).spawn!({ command: ['claude', "it's"], cwd: folder, env: {}, onExit: () => undefined });

        const command = fake.spawned[before]!.options.command;
        expect(command).toHaveLength(3);
        expect(command.slice(0, 2)).toEqual(['ssh', 'devbox']);
        expect(command[2]).toStartWith("'sh' '-c' ");
        expect(command[2]).toEndWith(`'claude' 'it'\\''s'`);
    });

    test('stops a chat inside as well as its exec client, and forgets its pid once it ends', async () => {
        await environments.bind('p1', 'docker/container');
        let ended = false;
        const chat = environments.decorate(chatLaunch(folder)).spawn!({
            command: ['claude'],
            cwd: folder,
            env: {},
            onExit: () => {
                ended = true;
            }
        });
        const exec = fake.spawned.at(-1)!;

        chat.kill('SIGTERM');
        expect(exec.killed).toEqual(['SIGTERM']);
        await settled();
        expect(fake.spawned.at(-1)!.options.command).toContain('ruimte-stop');

        exec.options.onExit(0);
        expect(ended).toBe(true);
        await settled();
        expect(fake.spawned.at(-1)!.options.command).toContain('ruimte-remove');
    });

    test('removes a pid file only after the stop that reads it', async () => {
        await environments.bind('p1', 'docker/container');
        const lookup = environments.placeNow(folder);

        if (lookup.kind !== 'inside') {
            throw new Error('not inside');
        }
        const terminal = await environments.terminal(lookup, 'node-2', {}, { kind: 'shell' });
        const before = fake.spawned.length;

        terminal.stop('HUP');
        terminal.ended();
        // Nothing runs beside the stop: the removal waits for it to end.
        await settled();
        const names = fake.spawned.slice(before).map((spawn) => spawn.options.command.find((arg) => arg === 'ruimte-stop' || arg === 'ruimte-remove'));

        expect(names).toEqual(['ruimte-stop', 'ruimte-remove']);
    });

    test('starts a terminal on the tty prefix, its variables in a file written first', async () => {
        await environments.bind('p1', 'docker/container');
        const lookup = environments.placeNow(folder);

        if (lookup.kind !== 'inside') {
            throw new Error('not inside');
        }
        const terminal = await environments.terminal(lookup, 'node-1', { RUIMTE_HOOK_TOKEN: 'tok' }, { kind: 'shell' });

        expect([terminal.shell, ...terminal.args.slice(0, 4)]).toEqual(['docker', 'exec', '-i', '-t', 'box']);
        expect(terminal.args.slice(-4)).toEqual([
            'ruimte',
            'file:/tmp/ruimte-env.abc',
            expect.stringMatching(/^\/tmp\/ruimte-node-1-[0-9a-f]{8}\.pid$/),
            '/workspaces/app'
        ]);
        const envWrite = fake.spawned.find((spawn) => scriptOf(spawn.options.command).includes('ruimte-env.XXXXXX'))!;
        expect(envWrite.written.join('')).toBe("export RUIMTE_HOOK_TOKEN='tok'\n");

        terminal.discard();
        expect(fake.spawned.at(-1)!.options.command.slice(-2)).toEqual(['ruimte-remove', '/tmp/ruimte-env.abc']);
    });

    test('runs on the machine again once a person unbinds it, with no false failure on the way', async () => {
        await environments.bind('p1', 'docker/container');
        const announced: string[] = [];
        environments.onChange((status) => announced.push(status.state));
        await environments.bind('p1', null);

        expect(environments.placeNow(folder)).toEqual({ kind: 'machine' });
        expect(announced).not.toContain('failed');
    });

    test('rebuilds and removes only through a provider that lists the action, as a control that moves the generation', async () => {
        const asked: string[] = [];
        const control: EnvironmentProvider['control'] = (_target, action) => {
            asked.push(action);
            state.value = action === 'remove' ? 'stopped' : 'running';

            return Promise.resolve();
        };
        withProviders(provider(state, { control }));
        await environments.bind('p1', 'docker/container');

        await expect(environments.control('p1', 'rebuild')).rejects.toThrow('Docker cannot rebuild itself');
        expect(environments.offers('p1', 'remove')).toBe(false);
        expect(environments.list()[0]?.actions).toEqual([]);

        withProviders(provider(state, { control, actions: ['rebuild', 'remove'] }));
        expect(environments.offers('p1', 'remove')).toBe(true);
        expect(environments.list()[0]?.actions).toEqual(['rebuild', 'remove']);
        const changes: string[] = [];
        environments.onChange((status) => changes.push(status.state));

        expect(await environments.control('p1', 'remove')).toMatchObject({ state: 'stopped', ready: false });
        expect(changes[0]).toBe('stopping');
        expect(environments.placeNow(folder).kind).toBe('blocked');
        expect(await environments.control('p1', 'rebuild')).toMatchObject({ state: 'running', ready: true });
        expect(changes).toContain('starting');
        expect(asked).toEqual(['remove', 'rebuild']);
    });

    test('never turns ready from a refresh that began before a rebuild', async () => {
        const rebuilt = Promise.withResolvers<void>();
        const status = Promise.withResolvers<{ state: EnvironmentState }>();
        let calls = 0;
        withProviders(
            provider(state, {
                actions: ['rebuild'],
                status: () => (++calls === 1 ? status.promise : Promise.resolve({ state: state.value })),
                control: () => rebuilt.promise
            })
        );
        const binding = environments.bind('p1', 'docker/container');
        const rebuilding = environments.control('p1', 'rebuild');

        status.resolve({ state: 'running' });
        expect(await binding).toMatchObject({ ready: false });
        expect(environments.placeNow(folder).kind).toBe('blocked');
        rebuilt.resolve();
        expect(await rebuilding).toMatchObject({ ready: true });
    });

    test('refuses a second start or stop while one is under way', async () => {
        const started = Promise.withResolvers<void>();
        withProviders(provider(state, { control: () => started.promise }));
        await environments.bind('p1', 'docker/container');
        const first = environments.control('p1', 'restart');

        await expect(environments.control('p1', 'stop')).rejects.toThrow('already starting or stopping');
        started.resolve();
        expect(await first).toMatchObject({ ready: true });
    });

    test('shares a project whose folder is a symlink, when the provider names the real path', async () => {
        const real = join(folder, 'real');
        const linked = join(folder, 'linked');
        await mkdir(real);
        await symlink(real, linked);
        folders.set('p1', linked);
        withProviders(provider(state, { mounts: () => Promise.resolve([{ host: real, inside: '/workspaces/app' }]) }));
        await environments.bind('p1', 'docker/container');

        expect(environments.placeNow(join(linked, 'src'))).toMatchObject({ kind: 'inside', cwd: '/workspaces/app/src' });
    });

    test('prepares again once its extension defined it anew', async () => {
        await environments.bind('p1', 'docker/container');
        const relays = () => fake.spawned.filter((spawn) => spawn.options.command.includes('ruimte-relay')).length;
        // As the extension host does when the extension restarts: the new definition, then the news of it.
        let changed: () => void = () => undefined;
        environments.attach({
            environments: () => [provider(state, { instance: 2 })],
            onEnvironmentsChanged: (listener) => {
                changed = listener;

                return () => undefined;
            }
        });
        changed();

        expect(environments.placeNow(folder).kind).toBe('blocked');
        expect(await environments.status('p1')).toMatchObject({ ready: true });
        expect(relays()).toBe(2);
    });

    test('says a terminal cannot start, with the reason, instead of failing its create', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(await environments.placeTerminal(folder, 'node-3', {}, { kind: 'shell' })).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('not ready')
        });
        expect(await environments.placeTerminal(join(folder, '..', 'elsewhere'), 'node-4', {}, { kind: 'shell' })).toEqual({ kind: 'machine' });
    });

    test('serves a start or stop only while its extension defines it', async () => {
        await environments.bind('p1', 'docker/container');
        expect(environments.serves('p1')).toBe(true);

        withProviders();
        expect(environments.serves('p1')).toBe(false);
    });

    test('is blocked, not on the machine, while its extension is not running', async () => {
        await environments.bind('p1', 'docker/container');
        withProviders();
        await environments.refresh('p1');

        expect(environments.placeNow(folder).kind).toBe('blocked');
    });

    test('follows the project to where it is now, and leaves its old folder alone', async () => {
        await environments.bind('p1', 'docker/container');
        const moved = join(folder, 'moved');
        folders.set('p1', moved);

        expect(environments.placeNow(folder)).toEqual({ kind: 'machine' });
        expect(environments.placeNow(moved).kind).not.toBe('machine');
    });
});

describe('a worktree', () => {
    async function worktreeOf(main: string, name: string): Promise<string> {
        const worktree = join(folder, 'worktrees', name);
        await mkdir(worktree, { recursive: true });
        await writeFile(join(worktree, '.git'), `gitdir: ${main}/.git/worktrees/${name}\n`);

        return worktree;
    }

    test('belongs to a project in a subfolder of its main checkout at the same place in it', async () => {
        const repo = join(folder, 'repo');
        folders.set('p1', join(repo, 'web'));
        await environments.bind('p1', 'docker/container');
        const worktree = await worktreeOf(repo, 'a');

        expect(environments.placeNow(join(worktree, 'web')).kind).toBe('blocked');
        expect(environments.placeNow(join(worktree, 'api'))).toEqual({ kind: 'machine' });
    });

    test('belongs to a project whose folder holds its main checkout', async () => {
        const outer = join(folder, 'outer');
        const repo = join(outer, 'repo');
        folders.set('p1', outer);
        await environments.bind('p1', 'docker/container');

        expect(environments.placeNow(await worktreeOf(repo, 'a')).kind).toBe('blocked');
    });

    test('of a repository with two projects goes to the one at the same place in it', async () => {
        const repo = join(folder, 'repo');
        folders.set('p1', repo);
        folders.set('p2', join(repo, 'web'));
        withProviders(provider(state), provider(state, { id: 'other/box', title: 'Other' }));
        await environments.bind('p1', 'docker/container');
        state.value = 'stopped';
        await environments.bind('p2', 'other/box');
        const worktree = await worktreeOf(repo, 'b');

        // The root of the worktree is the root project's, ready in Docker; its web folder is the web project's, still stopped.
        expect(environments.placeNow(worktree)).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('is not shared with Docker') });
        expect(environments.placeNow(join(worktree, 'web'))).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('Other') });
    });

    test('written with a relative gitdir is found against its own folder', async () => {
        const repo = join(folder, 'repo');
        folders.set('p1', repo);
        await environments.bind('p1', 'docker/container');
        const worktree = join(folder, 'worktrees', 'd');
        await mkdir(worktree, { recursive: true });
        await writeFile(join(worktree, '.git'), 'gitdir: ../../repo/.git/worktrees/d\n');

        expect(environments.placeNow(worktree).kind).toBe('blocked');
    });

    test('made after a first look is still found, since nothing is cached', async () => {
        const repo = join(folder, 'repo');
        folders.set('p1', repo);
        await environments.bind('p1', 'docker/container');
        const later = join(folder, 'worktrees', 'c');
        await mkdir(later, { recursive: true });

        expect(environments.placeNow(later)).toEqual({ kind: 'machine' });
        await worktreeOf(repo, 'c');
        expect(environments.placeNow(later).kind).toBe('blocked');
    });
});

function agents(accountFolders: string[] = []): EnvironmentAgents {
    return {
        clis: () => [
            {
                kind: 'claude',
                title: 'Claude Code',
                executable: 'claude',
                install: 'curl -fsSL https://claude.ai/install.sh | bash',
                home: { env: 'CLAUDE_CONFIG_DIR', folder: accountFolders[0] ?? null, loginEnv: ['ANTHROPIC_API_KEY'] }
            },
            { kind: 'grok', title: 'Grok', executable: 'grok', install: null, home: null }
        ],
        accountFolders: () => accountFolders.map((folder) => ({ kind: 'claude', folder }))
    };
}

function decodedEnv(chat: Spawned): string {
    return Buffer.from(chat.written[0]!.trim(), 'base64').toString();
}

describe('the agent CLIs inside', () => {
    test('a chat whose CLI is not inside does not start, and says how to install it', async () => {
        environments.useAgents(agents());
        await environments.bind('p1', 'docker/container');
        const decorated = environments.decorate(chatLaunch(folder));

        expect(() => decorated.spawn!({ command: ['/usr/local/bin/claude'], cwd: folder, env: {}, onExit: () => undefined })).toThrow(
            'Claude Code is not installed in Docker. Install it from Run, Environment.'
        );
        expect(await environments.status('p1')).toMatchObject({
            ready: true,
            clis: [
                { kind: 'claude', installed: false, installable: true },
                { kind: 'grok', installed: false, installable: false }
            ]
        });
    });

    test('a terminal agent whose CLI is not inside does not start either', async () => {
        environments.useAgents(agents());
        await environments.bind('p1', 'docker/container');

        expect(await environments.placeTerminal(folder, 'n1', {}, { kind: 'shell' }, 'claude')).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('Claude Code is not installed in Docker')
        });
        expect((await environments.placeTerminal(folder, 'n2', {}, { kind: 'shell' })).kind).toBe('inside');
    });

    test('a chat runs the CLI inside by its name, on the login PATH, signed in with the account folder the machine shares', async () => {
        const account = await mkdtemp(join(tmpdir(), 'ruimte-account-'));
        const shares: { host: string; inside: string }[][] = [];

        try {
            environments.dispose();
            setUp(insideAnswers('', { path: '/usr/bin:/home/dev/.local/bin', found: ' claude' }));
            withProviders(
                provider(state, {
                    status: (target) => {
                        shares.push([...target.shares]);
                        return Promise.resolve({ state: state.value });
                    },
                    // As a provider binds what the machine asks: each share at the path inside the machine chose.
                    mounts: (target) => Promise.resolve([{ host: target.folder, inside: '/workspaces/app' }, ...target.shares])
                })
            );
            environments.useAgents(agents([account]));
            await environments.bind('p1', 'docker/container');
            const before = fake.spawned.length;

            environments.decorate(chatLaunch(folder)).spawn!({
                command: ['/usr/local/bin/claude', '-p'],
                cwd: folder,
                env: { PATH: '/usr/bin', HOME: '/home/me', ANTHROPIC_API_KEY: 'sk-test' },
                onExit: () => undefined
            });

            const chat = fake.spawned[before]!;
            const inside = shareInside('claude', account);
            expect(inside).toMatch(/^\/ruimte\/accounts\/claude-[0-9a-f]{12}$/);
            expect(chat.options.command.slice(-2)).toEqual(['claude', '-p']);
            expect(decodedEnv(chat).split('\n').sort()).toEqual(
                ['', "export ANTHROPIC_API_KEY='sk-test'", `export CLAUDE_CONFIG_DIR='${inside}'`, "export PATH='/usr/bin:/home/dev/.local/bin'"].sort()
            );
            expect(shares.at(-1)).toEqual([{ host: account, inside }]);
            expect((await environments.status('p1')).detail).toBeUndefined();
        } finally {
            await rm(account, { recursive: true, force: true });
        }
    });

    test('says when the environment does not show the account folders, so the CLIs inside use their own sign-in', async () => {
        const account = await mkdtemp(join(tmpdir(), 'ruimte-account-'));

        try {
            environments.useAgents(agents([account, join(account, 'gone')]));
            const status = await environments.bind('p1', 'docker/container');

            expect(status.detail).toContain('use their own sign-in');
        } finally {
            await rm(account, { recursive: true, force: true });
        }
    });

    test('installs a CLI with its own install line and is ready with it once it is on the PATH', async () => {
        environments.dispose();
        setUp(insideAnswers('', { path: '/usr/bin', found: '', afterInstall: ' claude' }));
        environments.useAgents(agents());
        await environments.bind('p1', 'docker/container');
        const changes: EnvironmentStatus[] = [];
        environments.onChange((status) => changes.push(status));

        expect(environments.install('p1', 'claude')).toMatchObject({ ready: true, install: { kind: 'claude', state: 'installing' } });
        expect(() => environments.install('p1', 'claude')).toThrow('already being installed');
        await settled();

        const install = fake.spawned.find((spawn) => spawn.options.command.join(' ').includes('eval "$2"'))!;
        expect(install.options.command.slice(-2)).toEqual(['/usr/bin', 'curl -fsSL https://claude.ai/install.sh | bash']);
        expect(changes.at(-1)).toMatchObject({
            ready: true,
            clis: [
                { kind: 'claude', installed: true },
                { kind: 'grok', installed: false }
            ]
        });
        expect(changes.at(-1)!.install).toBeUndefined();
        expect(() => environments.decorate(chatLaunch(folder)).spawn!({ command: ['claude'], cwd: folder, env: {}, onExit: () => undefined })).not.toThrow();
    });

    test('says why an install failed, and keeps the CLI missing', async () => {
        environments.dispose();
        setUp((argv) => (argv.join(' ').includes('eval "$2"') ? { stdout: '', code: 1 } : insideAnswers('', { path: '/usr/bin' })(argv)));
        environments.useAgents(agents());
        await environments.bind('p1', 'docker/container');
        const changes: EnvironmentStatus[] = [];
        environments.onChange((status) => changes.push(status));

        environments.install('p1', 'claude');
        await settled();

        expect(changes.at(-1)).toMatchObject({ install: { kind: 'claude', state: 'failed' }, clis: [{ kind: 'claude', installed: false }, expect.anything()] });
        expect(() => environments.install('p1', 'grok')).toThrow('no way to install Grok');
        expect(() => environments.install('p1', 'grok')).toThrow('gives no install line that runs on Linux');
        expect(() => environments.install('p1', 'nobody')).toThrow('Ruimte drives no CLI nobody');
    });
});

describe('the relay of a network inside', () => {
    let second: string;

    /* Two bound projects, each reached through an exec of its own; `networks` says which network each prepare reports. */
    function setUpTwo(networks: Record<string, string>): void {
        environments.dispose();
        setUp((argv) => {
            const box = argv.find((arg) => arg.startsWith('box-')) ?? '';

            return insideAnswers('', { network: networks[box] ?? '' })(argv);
        });
        withProviders(provider(state, { exec: (target, { tty }) => Promise.resolve([...PREFIX, ...(tty ? ['-t'] : []), `box-${target.projectId}`]) }));
    }

    const relays = () => fake.spawned.filter((spawn) => spawn.options.command.includes('ruimte-relay'));

    beforeEach(async () => {
        second = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
        folders.set('p2', second);
    });

    afterEach(async () => {
        await rm(second, { recursive: true, force: true });
    });

    test('is one guest for two placements whose prepare reports the same network', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]', 'box-p2': 'boot/net:[1]' });

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ ready: true });
        expect(await environments.bind('p2', 'docker/container')).toMatchObject({ ready: true });
        expect(relays()).toHaveLength(1);
        expect(relays()[0]!.options.command).toContain('box-p1');
    });

    test('is one guest also when both placements prepare at once', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]', 'box-p2': 'boot/net:[1]' });

        const both = await Promise.all([environments.bind('p1', 'docker/container'), environments.bind('p2', 'docker/container')]);

        expect(both).toMatchObject([{ ready: true }, { ready: true }]);
        expect(relays()).toHaveLength(1);
    });

    test('is a guest each for placements in different networks', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]', 'box-p2': 'boot/net:[2]' });

        await environments.bind('p1', 'docker/container');
        await environments.bind('p2', 'docker/container');

        expect(relays()).toHaveLength(2);
    });

    test('is a guest each when prepare cannot tell the network', async () => {
        setUpTwo({});

        await environments.bind('p1', 'docker/container');
        await environments.bind('p2', 'docker/container');

        expect(relays()).toHaveLength(2);
    });

    test('stays for the other placement when one lets go, and ends with the last', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]', 'box-p2': 'boot/net:[1]' });
        await environments.bind('p1', 'docker/container');
        await environments.bind('p2', 'docker/container');
        const relay = relays()[0]!;

        await environments.bind('p1', null);

        expect(relay.killed).toEqual([]);
        expect(environments.placeNow(second)).toMatchObject({ kind: 'inside' });

        await environments.bind('p2', null);

        expect(relay.killed).toEqual(['SIGTERM']);
    });

    test('is joined again by a placement made anew while the other holds it', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]', 'box-p2': 'boot/net:[1]' });
        await environments.bind('p1', 'docker/container');
        await environments.bind('p2', 'docker/container');

        expect(await environments.control('p1', 'restart')).toMatchObject({ ready: true });
        expect(relays()).toHaveLength(1);
        expect(relays()[0]!.killed).toEqual([]);
    });

    test('fails every placement that holds it when it ends, and a later start makes a new one', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]', 'box-p2': 'boot/net:[1]' });
        await environments.bind('p1', 'docker/container');
        await environments.bind('p2', 'docker/container');
        const changes: EnvironmentStatus[] = [];
        environments.onChange((status) => changes.push(status));

        relays()[0]!.options.onExit(1);

        expect(changes).toMatchObject([
            { projectId: 'p1', state: 'failed', detail: expect.stringContaining('ended with 1') },
            { projectId: 'p2', state: 'failed', detail: expect.stringContaining('ended with 1') }
        ]);
        expect(environments.placeNow(folder).kind).toBe('blocked');
        expect(environments.placeNow(second).kind).toBe('blocked');

        expect(await environments.status('p1')).toMatchObject({ ready: true });
        expect(await environments.status('p2')).toMatchObject({ ready: true });
        expect(relays()).toHaveLength(2);
    });
});
