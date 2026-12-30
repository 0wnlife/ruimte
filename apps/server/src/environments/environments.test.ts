import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendLaunch, ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { ANSWER_TIMEOUT_MS, MAX_ENVIRONMENT_DETAIL, MAX_WORKTREES_INSIDE } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { provideInsideFolders, startRefusal } from '../disk/machine-start.ts';
import { projectKey } from '../disk/place-key.ts';
import { UnknownEnvironment } from '../disk/project-environment.ts';
import { Dispatcher } from '../dispatcher.ts';
import { environmentArea } from '../handlers/environment.ts';
import { askOnce, OWNER } from '../handlers/test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { EnvironmentBindings } from './bindings.ts';
import { shareInside, WRITE_HOOKS_SCRIPT } from './boot.ts';
import type { StartFileGuest } from './bound-files.ts';
import type { WorktreeWithWork } from './discard-check.ts';
import { Environments, type TerminalPlace } from './environments.ts';
import { INSTALL_TIMEOUT_MS } from './installs.ts';
import type { PlaceLookup } from './placement.ts';
import type { EnvironmentAgents, EnvironmentProvider, EnvironmentState, EnvironmentStatus } from './provider.ts';
import { CHAT_ID_VARIABLE } from './start-owner.ts';
import { fakeSpawn, insideAnswers, INSTALL_LINE, noWork, PREFIX, provider, scriptOf, type Answer, type Spawned } from './test-helpers.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

// Just within the deadline of getting ready, which leaves a terminal's create less than one program inside may take.
const READY_AFTER_MS = ANSWER_TIMEOUT_MS - 6_000;

let folder: string;
let folders: Map<string, string>;
// Which projects hold a node; the chat of `chatLaunch` is p1's.
let holders: Map<string, string[]>;
let logged: string[];
let environments: Environments;
// Never opens, so only what a test asks of the files inside meets one.
let startFs: StartFileGuest;
let fake: ReturnType<typeof fakeSpawn>;
const state = { value: 'running' as EnvironmentState };

function withProviders(...providers: EnvironmentProvider[]): void {
    environments.attach({ environments: () => providers, onEnvironmentsChanged: () => () => undefined });
}

function setUp(reply: (argv: string[]) => Answer, path?: string, insideWork = noWork()): void {
    startFs = () => new Promise<never>(() => undefined);
    fake = fakeSpawn(reply);
    environments = new Environments({
        path,
        spawn: fake.spawn,
        connect: () => new Socket(),
        folderOf: (projectId) => folders.get(projectId) ?? null,
        projectsHolding: (nodeId) => holders.get(nodeId) ?? [],
        insideWork,
        startFs: (started) => startFs(started),
        machineEnv: { PATH: '/usr/bin', HOME: '/home/me' },
        log: (message) => logged.push(message)
    });
    withProviders(provider(state));
    environments.serving(4210);
}

/* Lets the programs inside that are queued run until `condition` holds, with no clock involved. */
async function until(condition: () => boolean): Promise<void> {
    for (let turn = 0; turn < 500 && !condition(); turn++) {
        await stat(folder);
    }
    expect(condition()).toBe(true);
}

/* Which of Ruimte's own programs ran inside since `from`, by the name each passes as `$0`. */
function stopsSince(from: number): string[][] {
    return fake.spawned
        .slice(from)
        .map(({ options }) => options.command)
        .filter((command) => command.includes('ruimte-stop'))
        .map((command) => command.slice(command.indexOf('ruimte-stop') + 1));
}

function placeOf(cwd = folder, projectId = 'p1'): PlaceLookup {
    return environments.placeNow({ owner: { kind: 'project', projectId }, cwd });
}

function chatLaunch(cwd: string, chatId = 'chat-1'): BackendLaunch {
    return { cwd, command: ['claude'], env: { [CHAT_ID_VARIABLE]: chatId } } as unknown as BackendLaunch;
}

function startChat(launch: BackendLaunch, options: Partial<ChatSpawnOptions> = {}): ChatProcess {
    return launch.spawn!({ command: ['claude'], cwd: launch.cwd, env: {}, onExit: () => undefined, ...options });
}

async function discard(action: 'rebuild' | 'remove'): Promise<EnvironmentStatus> {
    return await environments.discard(await environments.checkDiscard('p1'), action);
}

function placeTerminal(
    sessionId: string,
    more: {
        cwd?: string;
        projectId?: string;
        agent?: string;
        onlyIn?: string | null;
        base?: Record<string, string>;
        approved?: Record<string, string>;
        lateVariables?: () => Promise<Record<string, string>>;
    } = {}
): Promise<TerminalPlace> {
    return environments.placeTerminal({
        owner: { kind: 'project', projectId: more.projectId ?? 'p1' },
        cwd: more.cwd ?? folder,
        sessionId,
        run: { kind: 'shell' },
        agent: more.agent,
        onlyIn: more.onlyIn,
        variables: { base: more.base ?? {}, ...(more.approved === undefined ? {} : { approved: more.approved }) },
        lateVariables: more.lateVariables
    });
}

async function insideTerminal(sessionId: string, base: Record<string, string> = {}): Promise<Extract<TerminalPlace, { kind: 'inside' }>['terminal']> {
    const place = await placeTerminal(sessionId, { base });

    if (place.kind !== 'inside') {
        throw new Error('not inside');
    }

    return place.terminal;
}

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
    folders = new Map([['p1', folder]]);
    holders = new Map([['chat-1', ['p1']]]);
    logged = [];
    state.value = 'running';
    setUp(insideAnswers());
});

afterEach(async () => {
    jest.useRealTimers();
    environments.dispose();
    await rm(folder, { recursive: true, force: true });
});

describe('a project with no binding', () => {
    test('runs on the machine, its chats too', () => {
        expect(placeOf()).toEqual({ kind: 'machine' });
        const spawned = startChat(environments.chats.ofProcess(chatLaunch(folder)));

        expect(spawned.pid).toBeGreaterThan(0);
        expect(fake.spawned.at(-1)!.options.command).toEqual(['claude']);
    });

    test('a launch made before the project was bound still runs inside once it is', async () => {
        const decorated = environments.chats.ofProcess(chatLaunch(folder));
        await environments.bind('p1', 'docker/container');

        startChat(decorated);

        expect(fake.spawned.at(-1)!.options.command.slice(0, 4)).toEqual([...PREFIX, 'box']);
    });
});

describe('a bound project', () => {
    test('is ready once it runs: its hooks inside and a relay that listens', async () => {
        const status = await environments.bind('p1', 'docker/container');

        expect(status).toMatchObject({ environment: 'docker/container', state: 'running', ready: true });
        const writes = fake.spawned.filter((spawn) => scriptOf(spawn.options.command).includes(WRITE_HOOKS_SCRIPT));
        expect(writes.map((spawn) => spawn.options.command.at(-1))).toEqual(['/home/dev/.claude/settings.json', '/home/dev/.codex/hooks.json']);
        expect(JSON.parse(Buffer.from(writes[0]!.written.join('').split('\n')[1]!, 'base64').toString()).hooks.Stop).toBeDefined();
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
        expect(placeOf()).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('lacks what Ruimte needs inside') });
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

    test.each(['copy', undefined] as const)(
        'is failed when the project folder is only a copy, also through a link, and not when that is said of nothing (%p)',
        async (as) => {
            const linked = join(folder, 'linked');
            const real = join(folder, 'real');
            await mkdir(real);
            await symlink(real, linked);
            folders.set('p1', linked);
            withProviders(provider(state, { mounts: () => Promise.resolve([{ host: real, inside: '/workspaces/app', ...(as === undefined ? {} : { as }) }]) }));

            expect(await environments.bind('p1', 'docker/container')).toMatchObject(
                as === undefined ? { ready: true } : { state: 'failed', ready: false, detail: expect.stringContaining('has only a copy of') }
            );
        }
    );

    test('is failed when the repository its folder is a part of is only a copy', async () => {
        const part = join(folder, 'part');
        await mkdir(join(folder, '.git'));
        await mkdir(part);
        folders.set('p1', part);
        withProviders(
            provider(state, {
                mounts: () =>
                    Promise.resolve([
                        { host: folder, inside: '/w', as: 'copy' },
                        { host: part, inside: '/w/part' }
                    ])
            })
        );

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({
            ready: false,
            detail: expect.stringContaining(`a copy of ${join(folder, '.git')}`)
        });
    });

    test('runs a folder inside at its path there', async () => {
        await mkdir(join(folder, 'src'));
        await environments.bind('p1', 'docker/container');

        expect(placeOf(join(folder, 'src'))).toMatchObject({ kind: 'inside', cwd: '/workspaces/app/src' });
    });

    test('runs nothing on the machine while it is stopped', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(placeOf()).toMatchObject({ kind: 'blocked' });
        const decorated = environments.chats.ofProcess(chatLaunch(folder));
        expect(() => startChat(decorated)).toThrow('not ready');
    });

    test('becomes ready when a person starts it', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(await environments.control('p1', 'start')).toMatchObject({ state: 'running', ready: true });
        expect(placeOf().kind).toBe('inside');
    });

    test('says why when a start fails, and stays blocked', async () => {
        withProviders(provider(state, { control: () => Promise.reject(new Error('image not found')) }));
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(await environments.control('p1', 'start')).toMatchObject({ state: 'failed', detail: 'image not found' });
        expect(placeOf().kind).toBe('blocked');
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
        expect(placeOf().kind).toBe('blocked');
    });

    test('starts a chat CLI inside, its variables on stdin and none of the machine variables', async () => {
        await environments.bind('p1', 'docker/container');
        const decorated = environments.chats.ofProcess(chatLaunch(folder));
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

        startChat(environments.chats.ofProcess(chatLaunch(folder)), { command: ['claude', "it's"] });

        const command = fake.spawned[before]!.options.command;
        expect(command).toHaveLength(3);
        expect(command.slice(0, 2)).toEqual(['ssh', 'devbox']);
        expect(command[2]).toStartWith("'sh' '-c' ");
        expect(command[2]).toEndWith(`'claude' 'it'\\''s'`);
    });

    test('stops a chat inside before its exec client, which may be the only way in', async () => {
        await environments.bind('p1', 'docker/container');
        let ended = false;
        const chat = startChat(environments.chats.ofProcess(chatLaunch(folder)), {
            onExit: () => {
                ended = true;
            }
        });
        const from = fake.spawned.length;
        const exec = fake.spawned.at(-1)!;

        chat.kill('SIGTERM');
        expect(exec.killed).toEqual([]);
        await until(() => exec.killed.length > 0);

        expect(exec.killed).toEqual(['SIGTERM']);
        expect(stopsSince(from)).toEqual([[expect.stringMatching(/^\/tmp\/ruimte-chat-[0-9a-f]{8}\.pid$/), 'stop', '2000']]);

        exec.options.onExit(0);
        expect(ended).toBe(true);
    });

    test('kills a chat inside at once when it is killed here', async () => {
        await environments.bind('p1', 'docker/container');
        const chat = startChat(environments.chats.ofProcess(chatLaunch(folder)));
        const from = fake.spawned.length;

        chat.kill('SIGKILL');
        await until(() => stopsSince(from).length > 0);

        expect(stopsSince(from)[0]!.slice(1)).toEqual(['stop', '0']);
    });

    test('looks after a chat inside whose exec client ended by itself, as on a lost connection', async () => {
        await environments.bind('p1', 'docker/container');
        startChat(environments.chats.ofProcess(chatLaunch(folder)));
        const from = fake.spawned.length;

        fake.spawned.at(-1)!.options.onExit(255);
        await until(() => stopsSince(from).length > 0);

        expect(stopsSince(from)[0]![1]).toBe('ended');
    });

    test('starts a terminal on the tty prefix, its variables in a file written first', async () => {
        await environments.bind('p1', 'docker/container');
        const terminal = await insideTerminal('node-1', { RUIMTE_HOOK_TOKEN: 'tok' });

        expect([terminal.shell, ...terminal.args.slice(0, 4)]).toEqual(['docker', 'exec', '-i', '-t', 'box']);
        expect(terminal.args.slice(-4)).toEqual([
            'ruimte',
            'file:/tmp/ruimte-env.abc',
            expect.stringMatching(/^\/tmp\/ruimte-node-1-[0-9a-f]{8}\.pid$/),
            '/workspaces/app'
        ]);
        const envWrite = fake.spawned.find((spawn) => scriptOf(spawn.options.command).includes('ruimte-env.XXXXXX'))!;
        expect(envWrite.written.join('')).toBe("export RUIMTE_HOOK_TOKEN='tok'\n");

        // One that never starts leaves no file with its token behind.
        const from = fake.spawned.length;
        terminal.discard();
        await until(() => stopsSince(from).length > 0);
        expect(stopsSince(from)[0]!.at(-1)).toBe('/tmp/ruimte-env.abc');
    });

    test('takes the variables of a terminal away that was placed only after its create gave up', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');
        environments.dispose();
        const wrote = Promise.withResolvers<void>();
        const answers = insideAnswers();
        const answered = Promise.withResolvers<{ state: EnvironmentState }>();
        setUp((argv) => (scriptOf(argv).includes('ruimte-env.XXXXXX') ? { stdout: '/tmp/ruimte-env.late', after: wrote.promise } : answers(argv)));
        let asked = 0;
        withProviders(provider(state, { status: () => (++asked === 1 ? Promise.resolve({ state: 'stopped' }) : answered.promise) }));
        await environments.bind('p1', 'docker/container');
        jest.useFakeTimers();

        const placing = placeTerminal('node-9');
        await until(() => asked === 2);
        // Ready just within its own deadline, which leaves the terminal too little of the one for the whole create.
        jest.advanceTimersByTime(READY_AFTER_MS);
        answered.resolve({ state: 'running' });
        await until(() => fake.spawned.some((spawn) => scriptOf(spawn.options.command).includes('ruimte-env.XXXXXX')));
        jest.advanceTimersByTime(ANSWER_TIMEOUT_MS - READY_AFTER_MS);

        expect(await placing).toMatchObject({ kind: 'blocked', reason: expect.stringContaining('did not get ready in time') });
        const from = fake.spawned.length;
        wrote.resolve();
        await until(() => stopsSince(from).length > 0);
        expect(stopsSince(from)[0]!.at(-1)).toBe('/tmp/ruimte-env.late');
    });

    test('runs on the machine again once a person unbinds it, with no false failure on the way', async () => {
        await environments.bind('p1', 'docker/container');
        const announced: string[] = [];
        environments.onChange((status) => announced.push(status.state));
        await environments.bind('p1', null);

        expect(placeOf()).toEqual({ kind: 'machine' });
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

        await expect(discard('rebuild')).rejects.toThrow('Docker cannot rebuild itself');
        expect(environments.offers('p1', 'remove')).toBe(false);
        expect(environments.list()[0]?.actions).toEqual([]);

        withProviders(provider(state, { control, actions: ['rebuild', 'remove'] }));
        expect(environments.offers('p1', 'remove')).toBe(true);
        expect(environments.list()[0]?.actions).toEqual(['rebuild', 'remove']);
        const changes: string[] = [];
        environments.onChange((status) => changes.push(status.state));

        expect(await discard('remove')).toMatchObject({ state: 'stopped', ready: false });
        expect(changes).toContain('stopping');
        expect(placeOf().kind).toBe('blocked');
        await expect(discard('rebuild')).rejects.toMatchObject({ code: 'environment-unchecked', message: expect.stringContaining('Start it first') });
        await environments.control('p1', 'start');
        expect(await discard('rebuild')).toMatchObject({ state: 'running', ready: true });
        expect(changes).toContain('starting');
        expect(asked).toEqual(['remove', 'start', 'rebuild']);
    });

    test('never turns ready from a refresh that began before a rebuild', async () => {
        const rebuilt = Promise.withResolvers<void>();
        const status = Promise.withResolvers<{ state: EnvironmentState }>();
        let slow = false;
        withProviders(
            provider(state, {
                actions: ['rebuild'],
                status: () => (slow ? status.promise : Promise.resolve({ state: state.value })),
                control: () => rebuilt.promise
            })
        );
        await environments.bind('p1', 'docker/container');
        const checked = await environments.checkDiscard('p1');

        slow = true;
        const late = environments.status('p1');

        slow = false;
        const rebuilding = environments.discard(checked, 'rebuild');

        status.resolve({ state: 'running' });
        expect(await late).toMatchObject({ ready: false });
        expect(placeOf().kind).toBe('blocked');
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
        await mkdir(join(real, 'src'));
        await symlink(real, linked);
        folders.set('p1', linked);
        withProviders(provider(state, { mounts: () => Promise.resolve([{ host: real, inside: '/workspaces/app' }]) }));
        await environments.bind('p1', 'docker/container');

        expect(placeOf(join(linked, 'src'))).toMatchObject({ kind: 'inside', cwd: '/workspaces/app/src' });
    });

    test('what a process inside can write is the project and all its environment showed, also while that is stopped', async () => {
        const beside = join(folder, 'beside');
        const project = join(folder, 'project');
        await mkdir(beside);
        await mkdir(project);
        folders.set('p1', project);
        withProviders(
            provider(state, {
                mounts: () =>
                    Promise.resolve([
                        { host: project, inside: '/workspaces/app' },
                        { host: beside, inside: '/workspaces/beside' }
                    ])
            })
        );
        expect([environments.hasBound(), environments.insideFolders()]).toEqual([false, []]);

        await environments.bind('p1', 'docker/container');
        await environments.control('p1', 'stop');
        expect(new Set(environments.insideFolders())).toEqual(new Set([project, beside]));

        await environments.bind('p1', null);
        expect([environments.hasBound(), environments.insideFolders()]).toEqual([false, []]);
    });

    test('a folder counts as soon as the provider names it, also when the environment never gets ready', async () => {
        const beside = join(folder, 'beside');
        await mkdir(beside);
        setUp(insideAnswers('base64'));
        const grew: (string[] | null)[] = [];
        environments.onInsideGrew(() => grew.push(environments.insideFolders()));
        const mounts = (host: string) => () =>
            Promise.resolve([
                { host: folder, inside: '/workspaces/app' },
                { host, inside: '/workspaces/beside' }
            ]);
        withProviders(provider(state, { mounts: mounts(beside) }));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ state: 'failed' });
        expect(environments.insideFolders()).toContain(beside);
        // Once for the binding and once for the folders it showed.
        expect(grew).toHaveLength(2);
        expect(grew[1]).toContain(beside);
    });

    test('a folder mounted through a link of the project stays refused once that link leads elsewhere', async () => {
        const root = await realpath(folder);
        const [project, first, second] = [join(root, 'project'), join(root, 'first'), join(root, 'second')];
        const link = join(project, 'shared');
        await Promise.all([project, first, second].map((path) => mkdir(path)));
        await symlink(first, link);
        folders.set('p1', project);
        // Never gets ready, so nothing after the answer about the mounts has a say in it.
        setUp(insideAnswers('base64'));
        withProviders(
            provider(state, {
                mounts: () =>
                    Promise.resolve([
                        { host: project, inside: '/workspaces/app' },
                        { host: link, inside: '/workspaces/shared' }
                    ])
            })
        );
        await environments.bind('p1', 'docker/container');
        await rm(link);
        await symlink(second, link);
        const minded = provideInsideFolders({ folders: () => environments.insideFolders(), worktreeFolders: () => [] });

        try {
            expect(await startRefusal(first)).toContain(first);
            // What a next start of the environment would mount.
            expect(await startRefusal(second)).toContain(second);
        } finally {
            minded();
        }
    });

    test('a folder that could not be written down counts all the same, and is written at the next try', async () => {
        const path = join(folder, 'environments.json');
        const beside = join(folder, 'beside');
        await mkdir(beside);
        setUp(insideAnswers(), path);
        let grew = 0;
        environments.onInsideGrew(() => grew++);
        let asked = 0;
        withProviders(
            provider(state, {
                mounts: async () => {
                    // A folder in the place of the file fails the write on every system.
                    await rm(path, { recursive: true });
                    if (++asked === 1) {
                        await mkdir(path);
                    }

                    return [
                        { host: folder, inside: '/workspaces/app' },
                        { host: beside, inside: '/workspaces/beside' }
                    ];
                }
            })
        );

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ state: 'failed' });
        expect(environments.insideFolders()).toContain(beside);
        // Once for the binding and once for the folders it showed.
        expect(grew).toBe(2);

        expect(await environments.refresh('p1')).toMatchObject({ ready: true });
        expect(new EnvironmentBindings(path).foldersOf('p1')).toContain(beside);
    });

    test('a binding that cannot be written down is not made', async () => {
        const path = join(folder, 'environments.json');
        const bindings = new EnvironmentBindings(path);
        bindings.set('p1', 'docker/container');
        await rm(path);
        await mkdir(path);

        expect(() => bindings.set('p1', null)).toThrow();
        expect(() => bindings.set('p2', 'docker/container')).toThrow();
        expect([bindings.of('p1'), bindings.of('p2')]).toEqual(['docker/container', null]);
    });

    test('keeps the folders of the environment before when a project moves to another', async () => {
        const [first, second] = [join(folder, 'first'), join(folder, 'second')];
        await mkdir(first);
        await mkdir(second);
        const showing = (id: string, host: string) =>
            provider(state, {
                id,
                mounts: () =>
                    Promise.resolve([
                        { host: folder, inside: '/workspaces/app' },
                        { host, inside: '/beside' }
                    ])
            });
        withProviders(showing('docker/container', first), showing('podman/container', second));
        await environments.bind('p1', 'docker/container');
        await environments.bind('p1', 'podman/container');
        expect(environments.insideFolders()).toEqual(expect.arrayContaining([first, second]));

        await environments.bind('p1', null);
        expect(environments.insideFolders()).toEqual([]);
    });

    test('a copy or a read-only mount is no folder a process inside can write, the project itself always is', async () => {
        const [copied, readOnly] = [join(folder, 'copied'), join(folder, 'read-only')];
        await mkdir(copied);
        await mkdir(readOnly);
        withProviders(
            provider(state, {
                mounts: () =>
                    Promise.resolve([
                        { host: folder, inside: '/workspaces/app' },
                        { host: copied, inside: '/copied', as: 'copy' },
                        { host: readOnly, inside: '/read-only', as: 'read-only' }
                    ])
            })
        );
        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ ready: true });
        expect(new Set(environments.insideFolders())).toEqual(new Set([folder]));
    });

    test('the next daemon knows what an environment showed before that answered it once', () => {
        const path = join(folder, 'environments.json');
        const bindings = new EnvironmentBindings(path);
        bindings.set('p1', 'docker/container');
        bindings.showed('p1', ['/work/app', '/work/beside']);
        bindings.save();
        expect(new EnvironmentBindings(path).foldersOf('p1')).toEqual(['/work/app', '/work/beside']);

        bindings.set('p1', null);
        expect(new EnvironmentBindings(path).foldersOf('p1')).toEqual([]);
        // What a late answer of the environment says of a project that left it binds nothing again.
        bindings.showed('p1', ['/work/app']);
        bindings.save();
        expect(new EnvironmentBindings(path).projects()).toEqual([]);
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

        expect(placeOf().kind).toBe('blocked');
        expect(await environments.status('p1')).toMatchObject({ ready: true });
        expect(relays()).toBe(2);
    });

    test('says a terminal cannot start, with the reason, instead of failing its create', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(await placeTerminal('node-3')).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('not ready')
        });
        expect(await placeTerminal('node-4', { projectId: 'p2' })).toEqual({ kind: 'machine' });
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

        expect(placeOf().kind).toBe('blocked');
    });

    test('reads the settings of a CLI again when they changed meanwhile, and leaves them alone when that goes on', async () => {
        environments.dispose();
        const answers = insideAnswers();
        setUp((argv) => (scriptOf(argv) === WRITE_HOOKS_SCRIPT && argv.at(-1)!.includes('.claude') ? { stdout: 'changed' } : answers(argv)));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ ready: true });
        const writes = fake.spawned.filter(
            (spawn) => scriptOf(spawn.options.command) === WRITE_HOOKS_SCRIPT && spawn.options.command.at(-1)!.includes('.claude')
        );
        expect(writes).toHaveLength(3);
        expect(logged.join('\n')).toContain('kept changing');
    });

    test('is failed when a program inside writes without end, and that program is killed', async () => {
        environments.dispose();
        const answers = insideAnswers();
        setUp((argv) => (argv.join(' ').includes('missing=') ? { stdout: 'x'.repeat(1024 * 1024 + 1) } : answers(argv)));

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ state: 'failed', detail: expect.stringContaining('wrote more than') });
        expect(fake.spawned.find((spawn) => spawn.options.command.join(' ').includes('missing='))!.killed).toEqual(['SIGKILL']);
    });

    test('cuts a long reason to what the wire carries and keeps its end, where the cause is', async () => {
        await environments.bind('p1', 'docker/container');
        withProviders(provider(state, { control: () => Promise.reject(new Error(`${'layer '.repeat(2_000)}exit 7`)) }));

        const { detail } = await environments.control('p1', 'restart');

        expect(detail).toHaveLength(MAX_ENVIRONMENT_DETAIL);
        expect(detail).toStartWith('...');
        expect(detail).toEndWith('exit 7');
    });

    test('stays ready when the environment it had before answers late', async () => {
        const answered = Promise.withResolvers<{ state: EnvironmentState }>();
        withProviders(provider(state, { status: () => answered.promise }), provider(state, { id: 'other/box', title: 'Other' }));
        const first = environments.bind('p1', 'docker/container');
        expect(await environments.bind('p1', 'other/box')).toMatchObject({ ready: true });

        answered.resolve({ state: 'stopped' });
        await first;

        expect(placeOf().kind).toBe('inside');
        expect(environments.ready.isReady(projectKey('p1'))).toBe(true);
    });

    test('goes on when it is bound elsewhere during a start, whose end is no news about it', async () => {
        const started = Promise.withResolvers<void>();
        withProviders(provider(state, { control: () => started.promise }), provider(state, { id: 'other/box', title: 'Other' }));
        await environments.bind('p1', 'docker/container');
        const announced: EnvironmentStatus[] = [];
        const starting = environments.control('p1', 'restart');

        expect(await environments.bind('p1', 'other/box')).toMatchObject({ environment: 'other/box', ready: true });
        expect(environments.isControlling('p1')).toBe(false);
        environments.onChange((status) => announced.push(status));
        started.reject(new Error('gone wrong'));

        expect(await starting).toMatchObject({ environment: 'other/box', ready: true });
        expect(announced.map((status) => status.state)).not.toContain('failed');
        expect(placeOf().kind).toBe('inside');
    });

    test('says a start or stop is under way, so a client offers no second one', async () => {
        const started = Promise.withResolvers<void>();
        withProviders(provider(state, { control: () => started.promise }));
        await environments.bind('p1', 'docker/container');
        const starting = environments.control('p1', 'restart');

        expect(await environments.status('p1')).toMatchObject({ busy: true });
        started.resolve();
        expect((await starting).busy).toBeUndefined();
    });

    test('tells it is ready once all is there, and that it is not before the way back is let go of', async () => {
        const relay = () => fake.spawned.find((spawn) => spawn.options.command.includes('ruimte-relay'));
        const heard: [string, boolean, string[] | undefined][] = [];
        environments.ready.onReadyChange((key, ready) => heard.push([key, ready, relay()?.killed.slice()]));

        await environments.bind('p1', 'docker/container');
        await environments.bind('p1', null);

        expect(heard).toEqual([
            [projectKey('p1'), true, []],
            [projectKey('p1'), false, []]
        ]);
        expect(relay()!.killed).toEqual(['SIGTERM']);
    });
});

describe('what a program of a project finds around it', () => {
    test('is this machine for a project that is bound to nothing', async () => {
        expect(await environments.surroundingsOf('p1')).toEqual({ kind: 'machine', network: 'machine' });
    });

    test('is the home folder and the network inside, asked for anew when nothing knows it is ready', async () => {
        setUp(insideAnswers('', { network: 'net:[42]' }));
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');
        expect(await environments.surroundingsOf('p1')).toEqual({ kind: 'not-ready', reason: expect.stringContaining('not ready') });

        state.value = 'running';
        expect(await environments.surroundingsOf('p1')).toEqual({ kind: 'inside', network: 'net:[42]', home: '/home/dev' });
    });

    test('is asked of the provider again for who knows better, though it still passes for ready', async () => {
        await environments.bind('p1', 'docker/container');
        state.value = 'stopped';

        expect(await environments.surroundingsOf('p1')).toMatchObject({ kind: 'inside' });
        expect(await environments.surroundingsOf('p1', { anew: true })).toMatchObject({ kind: 'not-ready' });
    });

    test('comes with the way to its files, of one place and once both are ready', async () => {
        expect(await environments.readyWorkOf('p1')).toMatchObject({ kind: 'ready', surroundings: { kind: 'machine' }, fs: hostFs });
        await environments.bind('p1', 'docker/container');
        const files = spyOn(environments.work, 'of').mockResolvedValue({ kind: 'not-ready', reason: 'no way to the files' });
        expect(await environments.readyWorkOf('p1')).toEqual({ kind: 'not-ready', reason: 'no way to the files' });

        const fs = new FakeProjectFs();
        files.mockImplementationOnce(async () => {
            // A person unlinks the project between the two questions.
            void environments.bind('p1', null);

            return { kind: 'ready', fs };
        });
        files.mockResolvedValue({ kind: 'ready', fs: hostFs });
        expect(await environments.readyWorkOf('p1')).toMatchObject({ kind: 'ready', surroundings: { kind: 'machine' }, fs: hostFs });
    });

    test('is the network of this machine where the environment shares it', async () => {
        withProviders(provider(state, { network: () => Promise.resolve('host') }));
        await environments.bind('p1', 'docker/container');

        expect(await environments.surroundingsOf('p1')).toMatchObject({ kind: 'inside', network: 'machine' });
    });

    test('is one network for one way in when the environment does not say which it is', async () => {
        folders.set('p2', folder);
        await environments.bind('p1', 'docker/container');
        await environments.bind('p2', 'docker/container');
        const [first, second] = await Promise.all([environments.surroundingsOf('p1'), environments.surroundingsOf('p2')]);

        expect(first).toMatchObject({ kind: 'inside', network: expect.stringContaining('box') });
        expect(second).toEqual(first);
    });

    test('cannot be told while the bindings do not read', async () => {
        const path = join(folder, 'environments.json');
        await Bun.write(path, 'no json');
        setUp(insideAnswers(), path);

        expect(await environments.surroundingsOf('p1')).toMatchObject({ kind: 'not-ready' });
        // Not the machine either, or an approval given meanwhile would count there.
        expect(environments.environmentOf('p1')).toBeInstanceOf(UnknownEnvironment);
        expect(environments.environmentOf('p1')).toBe(environments.environmentOf('p2'));
    });
});

describe('the environment an approval counts for', () => {
    test('is that of the project, ready or not', async () => {
        expect(environments.environmentOf('p1')).toBeNull();
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');

        expect(environments.environmentOf('p1')).toBe('docker/container');
    });

    test('is the only one a terminal that names it starts in', async () => {
        expect(await placeTerminal('n1', { onlyIn: null })).toEqual({ kind: 'machine' });
        expect(await placeTerminal('n1', { onlyIn: 'docker/container' })).toMatchObject({ kind: 'blocked' });
        await environments.bind('p1', 'docker/container');

        expect(await placeTerminal('n1', { onlyIn: null })).toMatchObject({ kind: 'blocked' });
        expect(await placeTerminal('n1', { onlyIn: 'docker/other' })).toMatchObject({ kind: 'blocked' });
        expect(await placeTerminal('n1', { onlyIn: 'docker/container' })).toMatchObject({ kind: 'inside' });
    });

    test('stays that of an agent that runs on while its project moves, until it starts again', async () => {
        await environments.bind('p1', 'docker/container');
        const chat = environments.chats.ofProcess(chatLaunch(folder));
        startChat(chat);
        await placeTerminal('n1');
        expect(environments.environmentOfAgent('n2')).toBeNull();
        await environments.bind('p1', null);

        expect(environments.environmentOfAgent('chat-1')).toBe('docker/container');
        expect(environments.environmentOfAgent('n1')).toBe('docker/container');

        expect(() => startChat(chat)).not.toThrow();
        await placeTerminal('n1');
        expect(environments.environmentOfAgent('chat-1')).toBeNull();
        expect(environments.environmentOfAgent('n1')).toBeNull();
    });
});

describe('who a start belongs to', () => {
    test('decides where it runs, whatever folder it starts in', async () => {
        const nested = join(folder, 'nested');
        await mkdir(nested);
        folders.set('p2', nested);
        await environments.bind('p1', 'docker/container');

        expect(placeOf(nested, 'p2')).toEqual({ kind: 'machine' });
        expect(placeOf(nested, 'p1')).toMatchObject({ kind: 'inside', cwd: '/workspaces/app/nested' });
    });

    test('is unknown for a chat no project holds, which starts only where no project may run inside', async () => {
        const stray = environments.chats.ofProcess(chatLaunch(folder, 'stray'));

        expect(startChat(stray).pid).toBeGreaterThan(0);
        await environments.bind('p1', 'docker/container');
        expect(() => startChat(stray)).toThrow('cannot tell which project');
    });

    test('goes no further than here: the CLI never sees the id of its chat', () => {
        expect(environments.chats.ofProcess(chatLaunch(folder)).env).toEqual({});
    });
});

describe('a folder that exists only inside', () => {
    const FIX = insideOnlyFrom(projectKey('p1'), ['workspaces', 'app.worktrees', 'fix']);

    test('has its terminals there, which tell of it by the path it goes by here', async () => {
        await environments.bind('p1', 'docker/container');
        const place = await placeTerminal('node-1', { cwd: FIX });

        if (place.kind !== 'inside') {
            throw new Error('not inside');
        }

        expect(place.terminal.args.at(-1)).toBe('/workspaces/app.worktrees/fix');
        expect(place.terminal.hostPath('/workspaces/app.worktrees/fix/src')).toBe(join(FIX, 'src'));
        expect(place.terminal.hostPath('/workspaces/app/src')).toBe(join(folder, 'src'));
    });

    test('has its chats there, whose exec client starts in a folder the machine does have', async () => {
        await environments.bind('p1', 'docker/container');

        startChat(environments.chats.ofProcess(chatLaunch(FIX)), { command: ['claude', '--add-dir', join(FIX, 'docs')] });

        const { options } = fake.spawned.at(-1)!;
        expect(options.cwd).toBe(homedir());
        expect(options.command.slice(-4)).toEqual(['/workspaces/app.worktrees/fix', 'claude', '--add-dir', '/workspaces/app.worktrees/fix/docs']);
    });

    test('is told to an agent by its path inside', async () => {
        await environments.bind('p1', 'docker/container');
        const launch = environments.chats.ofProtocol(chatLaunch(FIX));

        expect(launch.cwd).toBe('/workspaces/app.worktrees/fix');
        startChat(launch);
        expect(fake.spawned.at(-1)!.options.command.at(-2)).toBe('/workspaces/app.worktrees/fix');
    });

    test('starts nothing for another project, nor on the machine', async () => {
        folders.set('p2', folder);
        await environments.bind('p2', 'docker/container');

        expect(placeOf(FIX, 'p2')).toMatchObject({ kind: 'blocked' });
        expect(placeOf(FIX, 'p1')).toMatchObject({ kind: 'blocked' });
    });
});

describe('a chat whose agent is told its folder', () => {
    test('is refused where the folder has another path inside, with what to do about it', async () => {
        await environments.bind('p1', 'docker/container');

        expect(() => startChat(environments.chats.ofProtocol(chatLaunch(folder)))).toThrow(`has it at /workspaces/app. Mount it at ${folder} there too`);
    });

    test('runs where the folder has the same path, without the folders beside it that do not', async () => {
        withProviders(
            provider(state, {
                mounts: () =>
                    Promise.resolve([
                        { host: folder, inside: folder },
                        { host: '/srv/docs', inside: '/docs' }
                    ])
            })
        );
        await environments.bind('p1', 'docker/container');
        const launch = environments.chats.ofProtocol({ ...chatLaunch(folder), folders: [join(folder, 'more'), '/srv/docs', '/srv/other'] });

        startChat(launch);

        expect(launch.folders).toEqual([join(folder, 'more')]);
        expect(fake.spawned.at(-1)!.options.command.slice(0, 4)).toEqual([...PREFIX, 'box']);
    });

    test('is left as it is on the machine', () => {
        const launch = environments.chats.ofProtocol({ ...chatLaunch(folder), folders: ['/srv/docs'] });

        startChat(launch);

        expect(launch.folders).toEqual(['/srv/docs']);
        expect(fake.spawned.at(-1)!.options.command).toEqual(['claude']);
    });
});

describe('a chat that runs in the daemon', () => {
    test('may go on until its project is bound, ready or not', async () => {
        const { check } = environments.chats.inDaemon(chatLaunch(folder));

        expect(check).not.toThrow();
        await environments.bind('p1', 'docker/container');
        expect(check).toThrow('runs its commands on this machine, while this project runs in Docker');
        await environments.bind('p1', null);
        expect(check).not.toThrow();
    });

    test('may not where its project cannot be told and one may run inside', async () => {
        const { check } = environments.chats.inDaemon(chatLaunch(folder, 'stray'));

        expect(check).not.toThrow();
        await environments.bind('p1', 'docker/container');
        expect(check).toThrow('cannot run here');
    });
});

describe('a terminal on its way inside', () => {
    test('gets a first line that was made for it as it is, and its exec client nothing of the launch', async () => {
        await environments.bind('p1', 'docker/container');
        const line = `codex '/not/a/host/path' "it's" ${'x'.repeat(2000)}`;
        const before = fake.spawned.length;

        const place = await placeTerminal('n1', {
            approved: { PATH: '/app/bin', DOCKER_HOST: 'tcp://elsewhere' },
            lateVariables: () => Promise.resolve({ RUIMTE_START_LINE: line })
        });

        const script = fake.spawned
            .slice(before)
            .find((spawn) => scriptOf(spawn.options.command).includes('ruimte-env.XXXXXX'))!
            .written.join('');
        expect(script).toContain(`export RUIMTE_START_LINE='${line.replaceAll("'", `'\\''`)}'\n`);
        expect(script).toContain("export DOCKER_HOST='tcp://elsewhere'\n");
        expect(place.kind === 'inside' ? place.terminal.env : null).toMatchObject({ PATH: '/usr/bin', HOME: '/home/me', TERM: 'xterm-256color' });
        expect(place.kind === 'inside' ? place.terminal.env.DOCKER_HOST : 'none').toBeUndefined();
    });

    test('takes no first line where it cannot start', async () => {
        state.value = 'stopped';
        await environments.bind('p1', 'docker/container');
        const lateVariables = jest.fn(() => Promise.resolve({}));

        expect((await placeTerminal('n1', { lateVariables })).kind).toBe('blocked');
        expect(lateVariables).not.toHaveBeenCalled();
    });

    test('keeps the way back to the machine open while it is placed', async () => {
        await environments.bind('p1', 'docker/container');
        const relay = fake.spawned.find((spawn) => spawn.options.command.includes('ruimte-relay'))!;
        const gate = Promise.withResolvers<Record<string, string>>();
        const asked = Promise.withResolvers<void>();
        const placing = placeTerminal('n1', {
            lateVariables: () => {
                asked.resolve();

                return gate.promise;
            }
        });
        await asked.promise;

        await environments.bind('p1', null);
        expect(relay.killed).toEqual([]);
        gate.resolve({});
        const place = await placing;
        if (place.kind !== 'inside') {
            throw new Error('not inside');
        }
        await place.terminal.ended();
        await until(() => relay.killed.length > 0);
    });

    test('lets go of the way back when it cannot be placed', async () => {
        await environments.bind('p1', 'docker/container');
        const relay = fake.spawned.find((spawn) => spawn.options.command.includes('ruimte-relay'))!;

        expect(await placeTerminal('n1', { lateVariables: () => Promise.reject(new Error('no line')) })).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('no line')
        });
        await environments.bind('p1', null);
        await until(() => relay.killed.length > 0);
    });
});

describe('a chat that keeps its history on the machine', () => {
    test('does not start in a bound project, ready or not, and says why', async () => {
        const launch = environments.chats.ofMachine(chatLaunch(folder));

        startChat(launch);
        expect(fake.spawned.at(-1)!.options.command).toEqual(['claude']);
        await environments.bind('p1', 'docker/container');
        expect(() => startChat(launch)).toThrow('keeps its settings and history on this machine, while this project runs in Docker');
        state.value = 'stopped';
        await environments.refresh('p1');
        expect(() => startChat(launch)).toThrow('keeps its settings and history on this machine');
    });
});

test('tells which launch started its CLI inside', async () => {
    withProviders(provider(state, { mounts: () => Promise.resolve([{ host: folder, inside: folder }]) }));
    const launch = environments.chats.ofProtocol(chatLaunch(folder));

    startChat(launch);
    expect(environments.chats.startedInside(launch.spawn)).toBe(false);
    await environments.bind('p1', 'docker/container');
    startChat(launch);
    expect(environments.chats.startedInside(launch.spawn)).toBe(true);
    await environments.bind('p1', null);
    startChat(launch);
    expect(environments.chats.startedInside(launch.spawn)).toBe(false);
});

function agents(accountFolders: string[] = []): EnvironmentAgents {
    return {
        clis: () => [
            {
                kind: 'claude',
                title: 'Claude Code',
                executable: 'claude',
                home: { env: 'CLAUDE_CONFIG_DIR', folder: accountFolders[0] ?? null, loginEnv: ['ANTHROPIC_API_KEY'] }
            },
            { kind: 'grok', title: 'Grok', executable: 'grok', home: null }
        ],
        installLine: (kind) => (kind === 'claude' ? INSTALL_LINE : null),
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
        const decorated = environments.chats.ofProcess(chatLaunch(folder));

        expect(() => startChat(decorated, { command: ['/usr/local/bin/claude'] })).toThrow(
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

        expect(await placeTerminal('n1', { agent: 'claude' })).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('Claude Code is not installed in Docker')
        });
        expect((await placeTerminal('n2')).kind).toBe('inside');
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

            environments.chats.ofProcess(chatLaunch(folder)).spawn!({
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

    describe('with the accounts as a copy inside', () => {
        const answers = { path: '/usr/bin', found: ' claude' };
        let account: string;

        beforeEach(async () => {
            account = await mkdtemp(join(tmpdir(), 'ruimte-account-'));
        });

        afterEach(async () => {
            await rm(account, { recursive: true, force: true });
        });

        /* The daemon after a restart, with one environment that has the accounts as a copy and one that shows them. */
        function start(copied: () => Promise<void> = () => Promise.resolve()): void {
            const showing = (id: string, as?: 'copy') =>
                provider(state, {
                    id,
                    actions: ['rebuild', 'remove'],
                    mounts: async (target) => {
                        await (as === undefined ? undefined : copied());

                        return [
                            { host: target.folder, inside: '/workspaces/app' },
                            ...target.shares.map((share) => ({ ...share, ...(as === undefined ? {} : { as }) }))
                        ];
                    }
                });

            environments.dispose();
            setUp(insideAnswers('', answers), join(folder, 'environments.json'));
            withProviders(showing('docker/container', 'copy'), showing('docker/mounted'));
            environments.useAgents(agents([account]));
        }

        test('says so in every state, also after a restart, and not of another environment', async () => {
            start();
            expect(await environments.bind('p1', 'docker/container')).toMatchObject({ ready: true, accountsCopied: true });

            // A removal is offered of a stopped one, which shows nothing any more.
            state.value = 'stopped';
            start();
            expect(await environments.status('p1')).toMatchObject({ state: 'stopped', accountsCopied: true });

            state.value = 'running';
            expect((await environments.bind('p1', 'docker/mounted')).accountsCopied).toBeUndefined();
        });

        test.each([null, 'docker/mounted'])('still says so of a stopped one after the project was bound to %p and back', async (elsewhere) => {
            start();
            await environments.bind('p1', 'docker/container');
            await environments.bind('p1', elsewhere);
            state.value = 'stopped';
            start();

            expect(environments.bindingOf('p1')).toBe(elsewhere);
            expect((await environments.status('p1')).accountsCopied).toBeUndefined();
            expect(await environments.bind('p1', 'docker/container')).toMatchObject({ state: 'stopped', accountsCopied: true });
        });

        test('keeps an answer that lands after a bind elsewhere for the environment that was asked', async () => {
            const asked = Promise.withResolvers<void>();
            const shown = Promise.withResolvers<void>();

            start(() => {
                asked.resolve();

                return shown.promise;
            });
            const first = environments.bind('p1', 'docker/container');

            await asked.promise;

            expect(await environments.bind('p1', 'docker/mounted')).toMatchObject({ ready: true });
            shown.resolve();
            await first;

            expect((await environments.status('p1')).accountsCopied).toBeUndefined();
            state.value = 'stopped';
            expect((await environments.status('p1')).accountsCopied).toBeUndefined();
            expect(await environments.bind('p1', 'docker/container')).toMatchObject({ state: 'stopped', accountsCopied: true });
        });

        test('answers a control with the status it announces', async () => {
            start();
            await environments.bind('p1', 'docker/container');
            const announced: EnvironmentStatus[] = [];
            const dispatcher = new Dispatcher();

            environmentArea({ environments, folderOf: () => folder, holdersOf: () => [] }).handlers?.(dispatcher);
            environments.onChange((status) => announced.push(status));
            const reply = await askOnce(dispatcher, { id: 'a', access: OWNER }, 'environment.manage', {
                projectId: 'p1',
                environment: 'docker/container',
                action: 'rebuild'
            });

            const busy = announced.find((status) => status.busy === true);

            expect(busy).toMatchObject({ accountsCopied: true });
            expect(reply).toMatchObject({ ok: true, result: busy });
            await environments.status('p1');
        });
    });

    describe('with worktrees that exist only inside', () => {
        const key = projectKey('p1');
        const fix = insideOnlyFrom(key, ['workspaces', 'app.worktrees', 'fix']);
        const side = insideOnlyFrom(key, ['workspaces', 'app.worktrees', 'side']);
        // The folder of the project is made for each test.
        const folderOfFirst = 'the project folder';

        /* The daemon after a restart. */
        const inside: Parameters<typeof insideAnswers>[1] = {};
        const start = (failing = false): void => {
            environments.dispose();
            inside.standing = 'stands';
            setUp(
                (argv) => insideAnswers('', inside)(argv),
                join(folder, 'environments.json'),
                noWork({ worktreesInside: async () => ({ looked: [fix], withWork: [] }) })
            );
            withProviders(
                provider(state, {
                    id: 'docker/container',
                    actions: ['rebuild', 'remove'],
                    control: () => (failing ? Promise.reject(new Error('no space left')) : Promise.resolve())
                }),
                provider(state, { id: 'docker/other' })
            );
        };

        test('names them in every state, also after a restart, and not of another environment', async () => {
            start();
            await environments.bind('p1', 'docker/container');
            await environments.work.listedWorktrees(key, folder, [fix, join(folder, 'nested')]);
            await environments.work.listedWorktrees(key, join(folder, 'api'), [side]);
            expect((await environments.status('p1')).worktreesInside).toEqual([fix, side]);

            // One that a person removed is not named any more, and the other repository keeps its own.
            inside.standing = 'gone';
            await environments.work.listedWorktrees(key, folder, []);

            state.value = 'stopped';
            start();
            expect(await environments.status('p1')).toMatchObject({ state: 'stopped', worktreesInside: [side] });

            expect((await environments.bind('p1', 'docker/other')).worktreesInside).toBeUndefined();
            expect((await environments.bind('p1', 'docker/container')).worktreesInside).toEqual([side]);
        });

        test('keeps one git does not list any more while it stands there, which refuses a rebuild, and forgets it once it is gone', async () => {
            const inside: Parameters<typeof insideAnswers>[1] = { standing: 'stands' };

            environments.dispose();
            setUp((argv) => insideAnswers('', inside)(argv), join(folder, 'environments.json'));
            withProviders(provider(state, { actions: ['rebuild'] }));
            await environments.bind('p1', 'docker/container');
            await environments.work.listedWorktrees(key, folder, [fix]);

            // As after a `git worktree prune` on the machine, also when nobody may look or the container does not answer.
            for (const standing of ['stands', 'unknown'] as const) {
                inside.standing = standing;
                await environments.work.listedWorktrees(key, folder, []);
                expect((await environments.status('p1')).worktreesInside).toEqual([fix]);
                await expect(discard('rebuild')).rejects.toMatchObject({
                    code: 'environment-unchecked',
                    message: expect.stringContaining('/workspaces/app.worktrees/fix')
                });
            }

            inside.standing = 'gone';
            await environments.work.listedWorktrees(key, folder, []);
            expect((await environments.status('p1')).worktreesInside).toBeUndefined();
            await discard('rebuild');
        });

        test('knows that there may be more than it keeps for as long as one git does not list stands there', async () => {
            const inside: Parameters<typeof insideAnswers>[1] = { standing: 'stands' };
            const many = Array.from({ length: MAX_WORKTREES_INSIDE + 5 }, (_, index) => insideOnlyFrom(key, ['made', `fix-${index}`]));
            const past = (): Promise<unknown> => environments.work.worktreeElsewhere(folder, `/made/fix-${MAX_WORKTREES_INSIDE + 1}`, null);

            environments.dispose();
            setUp((argv) => insideAnswers('', inside)(argv));
            await environments.bind('p1', 'docker/container');
            await environments.work.listedWorktrees(key, folder, many);
            await environments.work.listedWorktrees(key, folder, []);
            expect(await past()).not.toBeNull();
            inside.standing = 'gone';
            await environments.work.listedWorktrees(key, folder, []);
            expect(await past()).toBeNull();
        });

        test('does not remember one nobody may look at, which refuses no rebuild', async () => {
            environments.dispose();
            setUp(insideAnswers('', { standing: 'unknown' }));
            withProviders(provider(state, { actions: ['rebuild'] }));
            await environments.bind('p1', 'docker/container');
            // As the locked worktree of this machine is, below a folder that is closed to the user inside.
            expect([...(await environments.work.listedWorktrees(key, folder, [fix])).values()]).toEqual(['unknown']);
            expect((await environments.status('p1')).worktreesInside).toBeUndefined();
            await discard('rebuild');
        });

        test('tells one the container did not answer for from one nobody may look at, and keeps what it knew', async () => {
            let fails = false;

            environments.dispose();
            setUp((argv) => (fails && argv.includes('ruimte-standing') ? { stdout: '', code: 1 } : insideAnswers()(argv)));
            await environments.bind('p1', 'docker/container');
            await environments.work.listedWorktrees(key, folder, [fix]);
            fails = true;
            expect(await environments.work.listedWorktrees(key, folder, [fix, insideOnlyFrom(key, ['new'])])).toEqual(new Map());
            expect((await environments.status('p1')).worktreesInside).toEqual([fix]);
        });

        test('takes no answer of a container it left while that was asked', async () => {
            let leaving: Promise<unknown> | null = null;

            environments.dispose();
            setUp((argv) => {
                if (argv.includes('ruimte-standing')) {
                    leaving = environments.bind('p1', null);
                }

                return insideAnswers()(argv);
            });
            await environments.bind('p1', 'docker/container');
            expect(await environments.work.listedWorktrees(key, folder, [fix])).toEqual(new Map());
            await leaving;
            expect((await environments.bind('p1', 'docker/container')).worktreesInside).toBeUndefined();
        });

        test.each([
            ['rebuild', [[folderOfFirst, [fix], true]]],
            ['remove', []]
        ] as const)('has git forget the ones that went, once and in the environment that is there after a %s', async (action, expected) => {
            const forgotten: unknown[] = [];

            environments.dispose();
            setUp(
                insideAnswers('', { standing: 'stands' }),
                undefined,
                noWork({
                    worktreesInside: async () => ({ looked: [fix], withWork: [] }),
                    forgetGone: async (projectId, repository, paths) => {
                        // What throws here is only logged.
                        forgotten.push([repository === folder ? folderOfFirst : repository, paths, (await environments.status(projectId)).ready]);
                    }
                })
            );
            withProviders(provider(state, { actions: ['rebuild', 'remove'] }));
            await environments.bind('p1', 'docker/container');
            await environments.work.listedWorktrees(key, folder, [fix]);
            await discard(action);
            expect(forgotten).toEqual([...expected]);
            await environments.refresh('p1');
            expect(forgotten).toHaveLength(expected.length);
        });

        test('forgets them once a rebuild took them, and not when it failed', async () => {
            start(true);
            await environments.bind('p1', 'docker/container');
            await environments.work.listedWorktrees(key, folder, [fix]);
            await discard('rebuild').catch(() => null);
            expect((await environments.status('p1')).worktreesInside).toEqual([fix]);

            start();
            await environments.status('p1');
            await discard('rebuild');
            expect((await environments.status('p1')).worktreesInside).toBeUndefined();
        });
    });

    test('is not rebuilt or removed while work inside would be lost, whoever checked before, and says so before a person is asked', async () => {
        let work: WorktreeWithWork[] = [];
        let inTurn = false;
        const asked: string[] = [];

        environments.dispose();
        setUp(
            insideAnswers(),
            undefined,
            noWork({ worktreesInside: async () => ({ looked: work.map(({ path }) => path), withWork: work }), hasAgentInTurn: () => inTurn })
        );
        withProviders(
            provider(state, {
                actions: ['rebuild'],
                control: async (_target, action) => {
                    asked.push(action);
                }
            })
        );
        await environments.bind('p1', 'docker/container');
        expect((await environments.beforeDiscard('p1')).discardRefused).toBeUndefined();

        const checked = await environments.checkDiscard('p1');

        // Started after the check.
        inTurn = true;
        expect(() => environments.discard(checked, 'rebuild')).toThrow('middle of a turn');
        inTurn = false;
        work = [{ path: '/w/fix', changed: 1, untracked: 0, commits: 0, operation: null }];
        await expect(discard('rebuild')).rejects.toMatchObject({ code: 'environment-holds-work' });
        expect((await environments.beforeDiscard('p1')).discardRefused).toContain('/w/fix (1 uncommitted file)');
        expect(asked).toEqual([]);
        work = [];
        await discard('rebuild');
        expect(asked).toEqual(['rebuild']);
    });

    test('takes the worktrees of every project in the container along, by name before and from what is known after', async () => {
        const second = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
        const at = (projectId: string): string => insideOnlyFrom(projectKey(projectId), ['w', projectId]);

        folders.set('p2', second);
        environments.dispose();
        setUp(insideAnswers(), undefined, noWork({ worktreesInside: async (projectId) => ({ looked: [at(projectId)], withWork: [] }) }));
        withProviders(provider(state, { actions: ['rebuild'], mounts: async (target) => [{ host: target.folder, inside: `/w/${target.projectId}` }] }));
        for (const projectId of ['p1', 'p2']) {
            await environments.bind(projectId, 'docker/container');
            await environments.work.listedWorktrees(projectKey(projectId), folders.get(projectId)!, [at(projectId)]);
        }
        expect((await environments.beforeDiscard('p1')).worktreesInside).toEqual([at('p1'), at('p2')]);
        await discard('rebuild');
        expect((await environments.status('p2')).worktreesInside).toBeUndefined();
        await rm(second, { recursive: true, force: true });
    });

    describe('with another project in the same container', () => {
        const rebuilt = { value: Promise.withResolvers<void>() };
        let second: string;

        beforeEach(async () => {
            second = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
            folders.set('p2', second);
            rebuilt.value = Promise.withResolvers<void>();
            environments.dispose();
            setUp(insideAnswers('', { container: 'boot/mnt:[1]' }), join(folder, 'environments.json'));
            withProviders(provider(state, { actions: ['rebuild'], control: () => rebuilt.value.promise }));
            await environments.bind('p1', 'docker/container');
            await environments.bind('p2', 'docker/container');
        });

        afterEach(async () => {
            await rm(second, { recursive: true, force: true });
        });

        test('that one starts nothing and takes no control of its own until the rebuild ended, and is ready again after it', async () => {
            const checked = await environments.checkDiscard('p1');
            const other = await environments.checkDiscard('p2');
            const rebuilding = environments.discard(checked, 'rebuild');

            expect(placeOf(second, 'p2')).toEqual({ kind: 'blocked', reason: 'Docker is not ready: it is being rebuilt. Try again once that is done.' });
            expect(await environments.status('p2')).toMatchObject({ busy: true, ready: false });
            expect(environments.isControlling('p2')).toBe(true);
            await expect(environments.control('p2', 'stop')).rejects.toThrow('already starting or stopping');
            expect(() => environments.discard(other, 'rebuild')).toThrow();
            rebuilt.value.resolve();
            expect(await rebuilding).toMatchObject({ ready: true });
            expect(await environments.status('p2')).toMatchObject({ ready: true });
            expect(environments.isControlling('p2')).toBe(false);
        });

        test('a rebuild does not begin while that one is being started or stopped', async () => {
            const checked = await environments.checkDiscard('p1');
            const starting = environments.control('p2', 'restart');

            expect(() => environments.discard(checked, 'rebuild')).toThrow('for another project in it');
            rebuilt.value.resolve();
            await starting;
        });

        test('one that is deleted, or whose folder is missing, is not in the way, and only the missing one comes back in it', async () => {
            const inside: Parameters<typeof insideAnswers>[1] = { standing: 'stands' };

            environments.dispose();
            setUp((argv) => insideAnswers('', inside)(argv));
            withProviders(provider(state, { actions: ['rebuild'] }));
            await environments.bind('p1', 'docker/container');
            await environments.bind('p2', 'docker/container');
            await environments.work.listedWorktrees(projectKey('p2'), second, [insideOnlyFrom(projectKey('p2'), ['w', 'fix'])]);
            inside.standing = 'gone';
            folders.delete('p2');
            expect((await environments.checkDiscard('p1')).together).toEqual([{ projectId: 'p1', environment: 'docker/container' }]);
            expect(environments.bindingOf('p2')).toBe('docker/container');

            environments.forget('p2');
            expect(environments.bindingOf('p2')).toBeNull();
            folders.set('p2', second);
            expect(await environments.bind('p2', 'docker/container')).not.toHaveProperty('worktreesInside');
        });

        test('one whose container cannot be told apart stays ready and keeps its worktrees', async () => {
            const at = insideOnlyFrom(projectKey('p2'), ['w', 'fix']);

            environments.dispose();
            setUp(insideAnswers(), undefined, noWork({ worktreesInside: async () => ({ looked: [at], withWork: [] }) }));
            withProviders(
                provider(state, { actions: ['rebuild'], control: () => rebuilt.value.promise }),
                provider(state, { id: 'ssh/host', exec: async () => ['ssh', 'host'] })
            );
            await environments.bind('p1', 'docker/container');
            await environments.bind('p2', 'ssh/host');
            await environments.work.listedWorktrees(projectKey('p2'), second, [at]);

            const rebuilding = environments.discard(await environments.checkDiscard('p1'), 'rebuild');

            expect(placeOf(second, 'p2').kind).toBe('inside');
            expect(environments.isControlling('p2')).toBe(false);
            rebuilt.value.resolve();
            await rebuilding;
            expect((await environments.status('p2')).worktreesInside).toEqual([at]);
        });

        test('what stands in the container is asked there, and refuses a rebuild when git of no project looked at it', async () => {
            environments.dispose();
            setUp(insideAnswers('', { container: 'boot/mnt:[1]', standing: 'stands' }));
            withProviders(provider(state, { actions: ['rebuild'] }));
            await environments.bind('p1', 'docker/container');
            await environments.bind('p2', 'docker/container');
            await environments.work.listedWorktrees(projectKey('p2'), second, [insideOnlyFrom(projectKey('p2'), ['w', 'fix'])]);
            await environments.bind('p2', null);
            folders.delete('p2');

            expect((await environments.beforeDiscard('p1')).discardRefused).toContain('/w/fix');
        });
    });

    test('says why within the wait of a request when the environment itself never answers before a rebuild', async () => {
        await environments.bind('p1', 'docker/container');
        withProviders(provider(state, { status: () => new Promise(() => undefined) }));
        jest.useFakeTimers();
        const asking = environments.beforeDiscard('p1');

        jest.advanceTimersByTime(15_000);
        expect(await asking).toMatchObject({ state: 'unknown', discardRefused: expect.stringContaining('Docker did not answer within 15 seconds') });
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
});

describe('installing a CLI inside', () => {
    let changes: EnvironmentStatus[];

    /* A ready environment without the CLI, whose installer answers `installer`. */
    async function ready(
        installer: Answer,
        inside: Parameters<typeof insideAnswers>[1] = { path: '/usr/bin' },
        onStop: () => Answer = () => ({ stdout: 'gone' })
    ): Promise<void> {
        const answers = insideAnswers('', inside);
        environments.dispose();
        setUp((argv) =>
            argv.at(-1)?.includes(INSTALL_LINE) === true ? installer : argv.includes('ruimte-stop') && argv.includes('stop') ? onStop() : answers(argv)
        );
        environments.useAgents(agents());
        await environments.bind('p1', 'docker/container');
        changes = [];
        environments.onChange((status) => changes.push(status));
    }

    function installers(): Spawned[] {
        return fake.spawned.filter((spawn) => spawn.options.command.at(-1) === INSTALL_LINE);
    }

    async function installed(): Promise<EnvironmentStatus> {
        await until(() => changes.length > 0 && changes.at(-1)?.install?.state !== 'installing');

        return changes.at(-1)!;
    }

    test('runs its own install line and has the CLI once the login PATH finds it, also in a folder the installer added', async () => {
        environments.dispose();
        setUp(insideAnswers('', { path: '/usr/bin', afterInstall: { path: '/usr/bin:/home/dev/.claude/bin', found: ' claude' } }));
        environments.useAgents(agents());
        await environments.bind('p1', 'docker/container');
        changes = [];
        environments.onChange((status) => changes.push(status));

        expect(environments.install('p1', 'claude')).toMatchObject({ ready: true, install: { kind: 'claude', state: 'installing' } });
        expect(() => environments.install('p1', 'claude')).toThrow(
            expect.objectContaining({ code: 'environment-busy', message: expect.stringContaining('already being installed') })
        );
        const last = await installed();

        expect(decodedEnv(installers()[0]!)).toContain("export PATH='/usr/bin'");
        expect(last).toMatchObject({
            ready: true,
            clis: [
                { kind: 'claude', installed: true },
                { kind: 'grok', installed: false }
            ]
        });
        expect(last.install).toBeUndefined();
        startChat(environments.chats.ofProcess(chatLaunch(folder)));
        expect(decodedEnv(fake.spawned.at(-1)!)).toContain("export PATH='/usr/bin:/home/dev/.claude/bin'");
    });

    test('refuses a CLI it cannot install, with why', async () => {
        await ready({ stdout: '' });

        const codeOf = (kind: string): unknown => {
            try {
                return environments.install('p1', kind);
            } catch (e) {
                return (e as { code?: string }).code;
            }
        };

        expect(() => environments.install('p1', 'grok')).toThrow('gives no install line that runs on Linux');
        expect(() => environments.install('p1', 'nobody')).toThrow('Ruimte drives no CLI nobody');
        // A client goes by the code, and only one of them is helped by a start.
        expect([codeOf('grok'), codeOf('nobody')]).toEqual(['environment-cli-not-installable', 'environment-cli-unknown']);
        state.value = 'stopped';
        await environments.status('p1');
        expect(() => environments.install('p1', 'claude')).toThrow('not ready');
        expect(codeOf('claude')).toBe('environment-not-ready');
    });

    test('says why it failed within what the wire carries, without the draws of a progress bar', async () => {
        const bar = Array.from({ length: 2000 }, (_, i) => `${i} of 2000`).join('\r');
        await ready({ stdout: '', stderr: `${bar}\n${'x'.repeat(6000)}\nno space left\n`, code: 1 });

        environments.install('p1', 'claude');
        const { install, clis } = await installed();

        expect(install?.state).toBe('failed');
        expect(install?.detail).toHaveLength(MAX_ENVIRONMENT_DETAIL);
        expect(install?.detail).toEndWith('x no space left');
        expect(clis?.[0]).toMatchObject({ kind: 'claude', installed: false });

        await ready({ stdout: '', stderr: `${bar}\r\nno space left\r\n`, code: 1 });
        environments.install('p1', 'claude');
        expect((await installed()).install?.detail).toBe('The installer of Claude Code ended with 1: 1999 of 2000 no space left');
    });

    test('says what the installer said when it ended well without the CLI, as a pipe does whose curl failed', async () => {
        await ready({ stdout: '', stderr: 'curl: (6) Could not resolve host: claude.ai\n' });

        environments.install('p1', 'claude');

        expect((await installed()).install).toEqual({
            kind: 'claude',
            state: 'failed',
            detail: 'The installer ended, but claude is not on the PATH inside Docker: curl: (6) Could not resolve host: claude.ai'
        });
    });

    test('is stopped inside when it takes too long, before it counts as failed', async () => {
        await ready({ stdout: '', after: new Promise<void>(() => undefined) });
        jest.useFakeTimers();
        const from = fake.spawned.length;

        environments.install('p1', 'claude');
        jest.advanceTimersByTime(INSTALL_TIMEOUT_MS);
        const last = await installed();

        expect(stopsSince(from).map(([pidFile, mode]) => [pidFile, mode])).toEqual([[installers()[0]!.options.command.at(-5)!, 'stop']]);
        expect(installers()[0]!.killed).toEqual(['SIGKILL']);
        expect(last.install).toMatchObject({ state: 'failed', detail: 'The installer of Claude Code did not end within 10 minutes' });
    });

    test.each([
        ['gone', 'The installer of Claude Code did not end within 10 minutes'],
        ['left', 'The installer of Claude Code did not end within 10 minutes. Something it started may still run inside']
    ])('tells the timeout and not the exit its own stop causes, once the stop answered %s', async (answer, detail) => {
        const ended = Promise.withResolvers<void>();
        const answered = Promise.withResolvers<void>();
        await ready({ stdout: '', code: 143, after: ended.promise }, undefined, () => {
            // The TERM inside ends the shell, and with it the exec client, long before the stop looked after what is left.
            ended.resolve();

            return { stdout: answer, after: answered.promise };
        });
        jest.useFakeTimers();

        environments.install('p1', 'claude');
        const exited = Promise.withResolvers<void>();
        const { onExit } = installers()[0]!.options;
        installers()[0]!.options.onExit = (code) => {
            onExit(code);
            exited.resolve();
        };
        jest.advanceTimersByTime(INSTALL_TIMEOUT_MS);
        await exited.promise;
        jest.useRealTimers();
        await new Promise((resolve) => setImmediate(resolve));
        expect(await environments.status('p1')).toMatchObject({ install: { state: 'installing' } });

        answered.resolve();
        await until(() => changes.at(-1)?.install?.state === 'failed');
        expect(changes.filter((status) => status.install?.state === 'failed').map((status) => status.install?.detail)).toEqual([detail]);
    });

    test('goes on while a status of the environment fails, and is told once it is ready again', async () => {
        const ended = Promise.withResolvers<void>();
        await ready({ stdout: '', stderr: 'no space left', code: 1, after: ended.promise });
        const from = fake.spawned.length;
        environments.install('p1', 'claude');

        withProviders(provider(state, { status: () => Promise.reject(new Error('Docker did not answer')) }));
        expect(await environments.status('p1')).toMatchObject({ state: 'failed', detail: 'Docker did not answer' });
        withProviders(provider(state));
        expect(await environments.status('p1')).toMatchObject({ ready: true, install: { kind: 'claude', state: 'installing' } });
        expect(stopsSince(from)).toEqual([]);

        ended.resolve();
        expect((await installed()).install).toMatchObject({ state: 'failed', detail: expect.stringContaining('no space left') });
    });

    test.each([
        ['the project is bound again', () => environments.bind('p1', null)],
        ['a person stops the environment', () => environments.control('p1', 'stop')],
        ['the daemon ends', () => Promise.resolve(environments.dispose())]
    ])('is stopped inside when %s', async (_when, act) => {
        await ready({ stdout: '', after: new Promise<void>(() => undefined) });
        const from = fake.spawned.length;

        environments.install('p1', 'claude');
        await act();
        await until(() => installers()[0]!.killed.length > 0);

        expect(stopsSince(from).map(([, mode]) => mode)).toEqual(['stop']);
        expect(changes.at(-1)?.install?.state).not.toBe('failed');
    });

    test('one that ends after a restart leaves the install that runs since alone', async () => {
        const first = Promise.withResolvers<void>();
        await ready({ stdout: '', after: first.promise });
        environments.install('p1', 'claude');
        await environments.control('p1', 'restart');
        environments.install('p1', 'claude');
        const from = fake.spawned.length;

        first.resolve();
        await installed();

        // Both ended, and only the second one looked for the CLIs and told how it went.
        expect(installers()).toHaveLength(2);
        expect(fake.spawned.slice(from).filter((spawn) => scriptOf(spawn.options.command).includes('ruimte-path='))).toHaveLength(1);
        expect(changes.filter((status) => status.install?.state === 'failed')).toHaveLength(1);
    });

    test('gives the CLI to an environment that was made ready again while it ran', async () => {
        const ended = Promise.withResolvers<void>();
        const inside = { path: '/usr/bin', found: '' };
        await ready({ stdout: '', after: ended.promise }, inside);
        environments.install('p1', 'claude');
        // The extension defines it again, so its placement is another one, made before the installer ended.
        withProviders(provider(state, { instance: 2 }));
        expect(await environments.status('p1')).toMatchObject({ install: { state: 'installing' }, clis: [{ installed: false }, expect.anything()] });

        inside.found = ' claude';
        ended.resolve();
        const last = await installed();

        expect(last).toMatchObject({ ready: true, clis: [{ kind: 'claude', installed: true }, expect.anything()] });
        expect(last.install).toBeUndefined();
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
        expect(placeOf(second, 'p2')).toMatchObject({ kind: 'inside' });

        await environments.bind('p2', null);

        expect(relay.killed).toEqual(['SIGTERM']);
    });

    test('stays for a process inside after its project was bound elsewhere, and ends with that process', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]' });
        await environments.bind('p1', 'docker/container');
        startChat(environments.chats.ofProcess(chatLaunch(folder)));
        const chat = fake.spawned.at(-1)!;
        const terminal = await insideTerminal('node-1');
        const relay = relays()[0]!;

        await environments.bind('p1', null);
        expect(relay.killed).toEqual([]);

        chat.options.onExit(0);
        await until(() => stopsSince(0).length === 1);
        expect(relay.killed).toEqual([]);

        await terminal.ended();
        expect(relay.killed).toEqual(['SIGTERM']);
    });

    test('is joined again by a project that is bound back while a process of before holds it, also in a network not known', async () => {
        setUpTwo({});
        await environments.bind('p1', 'docker/container');
        startChat(environments.chats.ofProcess(chatLaunch(folder)));
        await environments.bind('p1', null);

        expect(await environments.bind('p1', 'docker/container')).toMatchObject({ ready: true });
        expect(relays()).toHaveLength(1);
    });

    test('ends with the machine, whoever still holds it', async () => {
        setUpTwo({ 'box-p1': 'boot/net:[1]' });
        await environments.bind('p1', 'docker/container');
        startChat(environments.chats.ofProcess(chatLaunch(folder)));

        environments.dispose();

        expect(relays()[0]!.killed).toEqual(['SIGTERM']);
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
        expect(placeOf().kind).toBe('blocked');
        expect(placeOf(second, 'p2').kind).toBe('blocked');

        expect(await environments.status('p1')).toMatchObject({ ready: true });
        expect(await environments.status('p2')).toMatchObject({ ready: true });
        expect(relays()).toHaveLength(2);
    });
});
