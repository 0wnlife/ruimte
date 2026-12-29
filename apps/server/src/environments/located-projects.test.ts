import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackendLaunch } from '@adecore/agents/chat';
import { hostFs } from '../disk/host-fs.ts';
import { instanceKey } from '../disk/place-key.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { settle } from '../testing/settle.ts';
import { Environments, type EnvironmentsOptions, type TerminalPlace } from './environments.ts';
import type { StartGuestFsOptions } from './guest-client.ts';
import { LocationNotReady } from './location.ts';
import type { PlacedStart } from './place-resolver.ts';
import type { PlaceLookup } from './placement.ts';
import type { EnvironmentProvider, EnvironmentState, EnvironmentStatus, EnvironmentTarget } from './provider.ts';
import { CHAT_ID_VARIABLE } from './start-owner.ts';
import { fakeSpawn, insideAnswers, provider, scriptOf, type Answer } from './test-helpers.ts';
import type { LocatedProject } from './units.ts';

const location = { environment: 'docker/container', instance: 'box' };
const BOX = instanceKey('docker/container', 'box');

class FakeGuest extends FakeProjectFs {
    readonly allowed: string[][] = [];
    private readonly ending = Promise.withResolvers<string>();
    readonly ended = this.ending.promise;
    ends = 0;

    end(): void {
        this.ends += 1;
        this.ending.resolve('it was ended');
    }

    endBy(reason: string): void {
        this.ending.resolve(reason);
    }

    async allow(roots: readonly string[]): Promise<void> {
        this.allowed.push([...roots]);
    }
}

let state: { value: EnvironmentState };
let located: LocatedProject[];
let guests: { options: StartGuestFsOptions; fs: FakeGuest }[];
let targets: EnvironmentTarget[];
let fake: ReturnType<typeof fakeSpawn>;
let environments: Environments;

function withProviders(...providers: EnvironmentProvider[]): void {
    environments.attach({ environments: () => providers, onEnvironmentsChanged: () => () => undefined });
}

/* A chat or a node named `<kind>-<project>` is held by that project; `folder1` is a folder of the machine. */
function setUp(reply: (argv: string[]) => Answer = insideAnswers(), options: Partial<EnvironmentsOptions> = {}): void {
    fake = fakeSpawn(reply);
    environments = new Environments({
        spawn: fake.spawn,
        connect: () => new Socket(),
        folderOf: (projectId) => located.find((project) => project.projectId === projectId)?.folder ?? (projectId === 'folder1' ? tmpdir() : null),
        located: () => located,
        projectsHolding: (nodeId) => (/^(?:node|chat)-/.test(nodeId) ? [nodeId.replace(/^(?:node|chat)-/, '')] : []),
        startFs: async (started) => {
            const fs = new FakeGuest({ place: started.place }).seed({ '/workspaces/app/README.md': '', '/workspaces/web/README.md': '' });

            guests.push({ options: started, fs });

            return fs;
        },
        machineEnv: { PATH: '/usr/bin', HOME: '/home/me' },
        log: () => undefined,
        ...options
    });
    withProviders(
        provider(state, {
            status: (target) => {
                targets.push(target);

                return Promise.resolve({ state: state.value });
            },
            control: (target, action) => {
                targets.push(target);
                state.value = action === 'stop' ? 'stopped' : 'running';

                return Promise.resolve();
            },
            mounts: () => Promise.resolve([]),
            // No relay, so nothing here waits for the machine's port.
            network: () => Promise.resolve('host'),
            instances: () => Promise.resolve([{ id: 'box', title: 'box' }])
        })
    );
}

function startOf(projectId: string, cwd: string): PlacedStart {
    return { owner: { kind: 'project', projectId }, cwd };
}

function placeOf(projectId: string, cwd: string): PlaceLookup {
    return environments.placeNow(startOf(projectId, cwd));
}

function placeTerminal(nodeId: string, cwd: string): Promise<TerminalPlace> {
    return environments.placeTerminal({
        owner: environments.ownerOf(nodeId),
        cwd,
        sessionId: nodeId,
        run: { kind: 'shell' },
        variables: { base: {} }
    });
}

function chatLaunch(chatId: string, cwd = '/workspaces/app'): BackendLaunch {
    return { cwd, command: ['claude'], env: { [CHAT_ID_VARIABLE]: chatId } } as unknown as BackendLaunch;
}

function startChat(launch: BackendLaunch): void {
    launch.spawn!({ command: ['claude'], cwd: launch.cwd, env: {}, onExit: () => undefined });
}

beforeEach(() => {
    state = { value: 'running' };
    located = [{ projectId: 'in1', location, folder: '/workspaces/app' }];
    guests = [];
    targets = [];
    setUp();
});

afterEach(() => {
    environments.dispose();
});

describe('a project that lives inside an instance', () => {
    test('a project that comes back to an instance has what that shows count again, and says so once', async () => {
        const mounts = () => Promise.resolve([{ host: '/no/such/shown', inside: '/shown' }]);
        withProviders(provider(state, { mounts, network: () => Promise.resolve('host') }));
        await environments.status('in1');
        environments.projectsChanged();
        const grew: (string[] | null)[] = [];
        environments.onInsideGrew(() => grew.push(environments.insideFolders()));

        environments.projectsChanged();
        const living = located;
        located = [];
        environments.projectsChanged();
        expect([environments.insideFolders(), grew]).toEqual([[], []]);

        located = living;
        environments.projectsChanged();
        environments.projectsChanged();
        expect(grew).toEqual([['/no/such/shown']]);
    });

    test('what its instance shows of this machine counts as written inside, right after a restart too, and its own path does not', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-instance-mounts-')));

        try {
            const [shown, copied] = [join(root, 'shown'), join(root, 'copied')];
            const mountsPath = join(root, 'environment-mounts.json');
            await mkdir(shown);
            await mkdir(copied);
            setUp(insideAnswers(), { mountsPath, path: join(root, 'environments.json') });
            const mounts = () =>
                Promise.resolve([
                    { host: shown, inside: '/shown' },
                    { host: copied, inside: '/copied', as: 'copy' as const }
                ]);
            withProviders(provider(state, { mounts, network: () => Promise.resolve('host') }));
            const grew: (string[] | null)[] = [];
            environments.onInsideGrew(() => grew.push(environments.insideFolders()));
            await environments.status('in1');
            expect([environments.mayWriteHere(), environments.insideFolders()]).toEqual([true, [shown]]);
            expect(grew).toEqual([[shown]]);

            environments.dispose();
            setUp(insideAnswers(), { mountsPath });
            expect([environments.mayWriteHere(), environments.insideFolders()]).toEqual([true, [shown]]);

            located = [];
            expect(environments.insideFolders()).toEqual([]);

            environments.dispose();
            await writeFile(mountsPath, 'no json');
            setUp(insideAnswers(), { mountsPath });
            expect([environments.mayWriteHere(), environments.insideFolders()]).toEqual([true, null]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test('says that the accounts are inside as a copy, also of a stopped instance after a restart', async () => {
        const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-instance-copies-')));

        try {
            const options = { mountsPath: join(root, 'environment-mounts.json') };
            const start = (as?: 'copy'): void => {
                environments.dispose();
                setUp(insideAnswers(), options);
                const mounts = (target: EnvironmentTarget) =>
                    Promise.resolve(target.shares.map((share) => ({ ...share, ...(as === undefined ? {} : { as }) })));

                withProviders(provider(state, { mounts, network: () => Promise.resolve('host') }));
                environments.useAgents({ clis: () => [], installLine: () => null, accountFolders: () => [{ kind: 'claude', folder: root }] });
            };

            start('copy');
            expect(await environments.status('in1')).toMatchObject({ ready: true, accountsCopied: true });

            state.value = 'stopped';
            start('copy');
            expect(await environments.status('in1')).toMatchObject({ state: 'stopped', accountsCopied: true });

            state.value = 'running';
            start();
            expect((await environments.status('in1')).accountsCopied).toBeUndefined();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test('runs its processes inside at its own path, its exec client on the machine', async () => {
        expect(await environments.status('in1')).toMatchObject({ projectId: 'in1', environment: 'docker/container', ready: true, location });
        expect(targets.at(-1)).toMatchObject({ instance: 'box', folder: '/workspaces/app', projectId: 'in1' });
        expect(placeOf('in1', '/workspaces/app/src')).toMatchObject({
            kind: 'inside',
            cwd: '/workspaces/app/src',
            lives: { hostCwd: process.cwd() }
        });

        startChat(environments.chats.ofProcess(chatLaunch('chat-in1')));
        const chat = fake.spawned.at(-1)!;

        expect(chat.options.cwd).toBe(process.cwd());
        expect(chat.options.command).toContain('/workspaces/app');
    });

    test('shares one relay with a folder bound to the same instance, reached through another exec', async () => {
        const answers = insideAnswers('', { network: 'boot/net:[7]' });
        setUp(answers);
        withProviders(
            provider(state, {
                // The folder's placement and the instance's reach the same network through different execs.
                exec: (target) => Promise.resolve(target.instance === undefined ? ['folder-exec', target.folder] : ['instance-exec', 'box']),
                mounts: (target) => Promise.resolve(target.instance === undefined ? [{ host: target.folder, inside: '/workspaces/app' }] : []),
                instances: () => Promise.resolve([{ id: 'box', title: 'box' }])
            })
        );
        environments.serving(4210);
        const relays = () => fake.spawned.filter((spawn) => spawn.options.command.includes('ruimte-relay'));

        expect(await environments.bind('folder1', 'docker/container')).toMatchObject({ ready: true });
        expect(await environments.status('in1')).toMatchObject({ ready: true });
        expect(relays()).toHaveLength(1);

        environments.dispose();
        expect(relays()[0]!.killed).toEqual(['SIGTERM']);
    });

    test('places a terminal by the project of its node, never by a folder on the machine', async () => {
        const placed = await placeTerminal('node-in1', '/workspaces/app');

        expect(placed.kind).toBe('inside');
        expect(placed.kind === 'inside' ? placed.terminal.hostCwd : null).toBe(process.cwd());
        // Its paths are its own there, so the cwd it reports is not mapped back.
        expect(placed.kind === 'inside' ? placed.terminal.hostPath : undefined).toBeNull();
        // The same path for a node of a project on the machine runs here.
        expect(await placeTerminal('node-folder1', '/workspaces/app')).toEqual({ kind: 'machine' });
    });

    test('reaches its files through one file guest per instance, jailed to its projects', async () => {
        located.push({ projectId: 'in2', location, folder: '/workspaces/web' });
        const statuses: EnvironmentStatus[] = [];
        environments.onChange((status) => statuses.push(status));

        await environments.status('in1');
        await environments.status('in2');

        expect(guests).toHaveLength(1);
        expect(guests[0]!.options.place).toEqual({ kind: 'environment', id: BOX, life: 1 });
        expect(guests[0]!.options.roots).toEqual(['/workspaces/app', '/workspaces/worktree/app', '/workspaces/web', '/workspaces/worktree/web']);
        expect(environments.files.fsFor('in1')).toBe(guests[0]!.fs);
        expect(environments.files.fsFor('in2')).toBe(guests[0]!.fs);
        expect(environments.files.readyAt(location)).toBe(true);
        // Both projects hear their instance got ready.
        expect(statuses.filter((status) => status.ready).map((status) => status.projectId)).toEqual(expect.arrayContaining(['in1', 'in2']));

        await environments.files.admit(location, '/workspaces/api');
        expect(guests[0]!.fs.allowed).toEqual([['/workspaces/api', '/workspaces/worktree/api']]);
    });

    test('puts the worktrees of a folder the user inside cannot write beside under its home, for the jail and every process', async () => {
        const answers = insideAnswers();
        setUp((argv) => (scriptOf(argv).includes('ls -A') ? { stdout: 'refused\nrefused\n' } : answers(argv)));
        located.push({ projectId: 'in2', location, folder: '/workspaces/web' });

        await environments.status('in1');

        expect(guests[0]!.options.roots).toEqual(['/workspaces/app', '/home/dev/worktree/app', '/workspaces/web', '/home/dev/worktree/web']);
        expect(environments.files.worktreeRootOf(BOX, '/workspaces/app')).toBe('/home/dev/worktree/app');
        expect(placeOf('in1', '/workspaces/app')).toMatchObject({
            kind: 'inside',
            lives: { folders: ['/workspaces/app', '/home/dev/worktree/app'] }
        });

        await environments.files.admit(location, '/workspaces/api');
        expect(guests[0]!.fs.allowed[0]).toEqual(['/workspaces/api', '/home/dev/worktree/api']);
    });

    test('keeps the worktree root it decided across a restart', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
        const worktreesPath = join(dir, 'environment-worktrees.json');
        const probes: string[][] = [];
        const make = (answer: string) => {
            const answers = insideAnswers();
            setUp(
                (argv) => {
                    if (scriptOf(argv).includes('ls -A')) {
                        probes.push(argv);

                        return { stdout: `${answer}\n` };
                    }

                    return answers(argv);
                },
                { worktreesPath }
            );
        };

        try {
            make('refused');
            await environments.status('in1');
            environments.dispose();
            make('writable');
            await environments.status('in1');

            expect(probes).toHaveLength(1);
            expect(guests.at(-1)!.options.roots).toEqual(['/workspaces/app', '/home/dev/worktree/app']);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test('refuses its files and its starts with the reason while it is not ready, and never starts it', async () => {
        state.value = 'stopped';

        expect(await environments.status('in1')).toMatchObject({ state: 'stopped', ready: false });
        expect(environments.files.readyAt(location)).toBe(false);
        expect(() => environments.files.fsFor('in1')).toThrow(LocationNotReady);
        expect(placeOf('in1', '/workspaces/app')).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('lives in Docker')
        });
        expect(guests).toHaveLength(0);
        expect(targets.every((target) => target.instance === 'box')).toBe(true);
        expect(environments.files.fsFor('nowhere')).toBe(hostFs);
    });

    test('makes a running instance ready when a project opens there, before anything asked its status, and never starts a stopped one', async () => {
        await environments.files.admit(location, '/workspaces/api');

        expect(environments.files.readyAt(location)).toBe(true);
        expect(guests[0]!.fs.allowed[0]).toEqual(['/workspaces/api', '/workspaces/worktree/api']);

        environments.dispose();
        guests = [];
        setUp();
        state.value = 'stopped';
        const refused = await environments.files.admit(location, '/workspaces/api').catch((e: unknown) => e);

        expect(refused).toBeInstanceOf(LocationNotReady);
        // Said once: what is not ready and what to do.
        expect((refused as Error).message).toBe('This project lives in Docker, which is not ready. Start it first.');
        expect(guests).toHaveLength(0);
        // Nothing controlled it: a start would have turned it running.
        expect(state.value).toBe('stopped');
        state.value = 'running';
    });

    test('prepares a running instance in the background for the project list, and hears it ready', async () => {
        const heard: string[] = [];
        environments.files.onReadyChange((key) => heard.push(key));

        environments.files.prepareAt(location);
        for (let i = 0; i < 50 && !environments.files.readyAt(location); i++) {
            await new Promise((done) => setImmediate(done));
        }

        expect(heard).toContain(BOX);
    });

    test('a folder that is not inside keeps only its own project from running', async () => {
        located.push({ projectId: 'gone', location, folder: '/workspaces/gone' });

        expect(await environments.status('gone')).toMatchObject({ ready: false, detail: expect.stringContaining('/workspaces/gone is not inside') });
        expect(await environments.status('in1')).toMatchObject({ ready: true });
        expect(placeOf('gone', '/workspaces/gone').kind).toBe('blocked');
    });

    test('is bound by where it lives', async () => {
        expect(environments.bindingOf('in1')).toBe('docker/container');
        await expect(environments.bind('in1', null)).rejects.toThrow('lives inside');
    });

    test('a stopped instance starts by a project registered there, and its news names only that project', async () => {
        state.value = 'stopped';
        const heard: string[] = [];
        environments.onChange((status) => heard.push(status.projectId));

        const status = await environments.control('in1', 'start');

        expect(status).toMatchObject({ projectId: 'in1', ready: true, location });
        expect(targets[0]).toMatchObject({ instance: 'box', projectId: 'in1' });
        expect(heard.length).toBeGreaterThan(0);
        expect(heard.every((projectId) => projectId === 'in1')).toBe(true);
    });

    test('a file guest that ends takes the instance out of ready until a start asks again', async () => {
        const changed: string[] = [];
        environments.files.onReadyChange((key) => changed.push(key));
        await environments.status('in1');
        const statuses: EnvironmentStatus[] = [];
        environments.onChange((status) => statuses.push(status));

        guests[0]!.fs.endBy('the container stopped');
        await settle();

        expect(environments.files.readyAt(location)).toBe(false);
        expect(statuses).toContainEqual(
            expect.objectContaining({ projectId: 'in1', state: 'failed', detail: expect.stringContaining('the container stopped') })
        );
        expect(changed).toEqual([BOX, BOX]);
        expect((await environments.place(startOf('in1', '/workspaces/app'))).kind).toBe('inside');
        expect(guests).toHaveLength(2);
    });

    test('lists the folders inside for a picker', async () => {
        environments.dispose();
        setUp((argv) => {
            if (argv.join(' ').includes('pwd -P')) {
                return { stdout: '/home/dev\nzeta\0app\0.config\0' };
            }

            return insideAnswers()(argv);
        });

        expect(await environments.files.browse(location, '')).toEqual({
            path: '/home/dev',
            parent: '/home',
            folders: [
                { name: '.config', path: '/home/dev/.config' },
                { name: 'app', path: '/home/dev/app' },
                { name: 'zeta', path: '/home/dev/zeta' }
            ],
            truncated: false
        });
        await expect(environments.files.browse(location, 'relative')).rejects.toThrow('not an absolute path');
        expect(await environments.instances('docker/container')).toEqual([{ id: 'box', title: 'box' }]);
    });

    test('a chat of it is refused with the reason while its instance is not ready, and never runs on the machine', async () => {
        state.value = 'stopped';
        await environments.status('in1');
        const before = fake.spawned.length;

        expect(await environments.place(startOf('in1', '/workspaces/app'))).toMatchObject({ kind: 'blocked' });
        expect(() => startChat(environments.chats.ofProcess(chatLaunch('chat-in1')))).toThrow('lives in Docker, which is not ready');
        expect(() => startChat(environments.chats.ofProtocol(chatLaunch('chat-in1')))).toThrow('lives in Docker, which is not ready');
        expect(fake.spawned).toHaveLength(before);
    });

    test('a chat whose agent is told its folder runs inside, where that folder is its own', async () => {
        await environments.status('in1');
        startChat(environments.chats.ofProtocol(chatLaunch('chat-in1')));

        expect(fake.spawned.at(-1)!.options.command).toContain('/workspaces/app');
        expect(fake.spawned.at(-1)!.options.cwd).toBe(process.cwd());
    });

    test('a chat that runs in the daemon cannot work for it, ready or not', async () => {
        const { check } = environments.chats.inDaemon(chatLaunch('chat-in1'));

        expect(check).toThrow('while this project runs in Docker');
        await environments.status('in1');
        expect(check).toThrow('while this project runs in Docker');
    });

    test('a start whose project cannot be told is refused, and one that names a project not read yet waits for that project', async () => {
        expect(environments.placeNow({ owner: environments.ownerOf('stray'), cwd: '/workspaces/app' })).toMatchObject({ kind: 'blocked' });
        expect(() => startChat(environments.chats.ofProcess(chatLaunch('stray')))).toThrow('cannot tell which project');

        setUp(insideAnswers(), { folderOf: () => null, projectsHolding: () => [] });

        expect(environments.ownerOf('stray', 'in1')).toEqual({ kind: 'project', projectId: 'in1' });
        expect(environments.placeNow({ owner: environments.ownerOf('stray', 'in1'), cwd: '/workspaces/app' })).toMatchObject({
            kind: 'blocked',
            reason: expect.stringContaining('lives in Docker')
        });
    });

    test('runs inside also when the file of the bindings cannot be read, which says nothing about where it lives', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'ruimte-environments-'));
        const path = join(dir, 'environments.json');

        try {
            await Bun.write(path, '{ broken');
            setUp(insideAnswers(), { path });
            await environments.status('in1');

            expect(placeOf('in1', '/workspaces/app').kind).toBe('inside');
            expect(placeOf('folder1', tmpdir()).kind).toBe('blocked');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});

describe('the folder of an agent as another place has it', () => {
    test('is its own path only in its own place', async () => {
        await environments.status('in1');

        expect(environments.folderAt(startOf('in1', '/workspaces/app'), BOX)).toEqual({ kind: 'at', path: '/workspaces/app' });
        expect(environments.folderAt(startOf('in1', '/workspaces/app'), null)).toEqual({ kind: 'elsewhere' });
        expect(environments.folderAt(startOf('folder1', '/workspaces/app'), null)).toEqual({ kind: 'at', path: '/workspaces/app' });
        expect(environments.folderAt(startOf('folder1', '/workspaces/app'), BOX)).toEqual({ kind: 'elsewhere' });
        expect(environments.folderAt(startOf('in1', '/workspaces/app'), instanceKey('docker/container', 'other'))).toEqual({ kind: 'elsewhere' });
    });

    test('is found through a mount, both ways', async () => {
        const shared = join(tmpdir(), 'shared');

        withProviders(
            provider(state, {
                network: () => Promise.resolve('host'),
                mounts: () => Promise.resolve([{ host: shared, inside: '/workspaces/shared' }]),
                instances: () => Promise.resolve([{ id: 'box', title: 'box' }])
            })
        );
        await environments.status('in1');

        expect(environments.folderAt(startOf('folder1', join(shared, 'src')), BOX)).toEqual({ kind: 'at', path: '/workspaces/shared/src' });
        expect(environments.folderAt(startOf('in1', '/workspaces/shared/src'), null)).toEqual({ kind: 'at', path: join(shared, 'src') });
    });

    test('cannot be told while the instance is not ready, or for an agent of no known project', () => {
        expect(environments.folderAt(startOf('folder1', tmpdir()), BOX)).toEqual({ kind: 'unknown' });
        expect(environments.folderAt({ owner: { kind: 'unknown' }, cwd: tmpdir() }, null)).toEqual({ kind: 'unknown' });
    });
});
