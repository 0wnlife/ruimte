import { describe, expect, test } from 'bun:test';
import { Socket } from 'node:net';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import type { ServerFrame } from '@ruimte/contracts';
import { Dispatcher } from '../dispatcher.ts';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentProvider, EnvironmentState, EnvironmentTarget } from '../environments/provider.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { ClientConnection } from '../wire.ts';
import { environmentArea } from './environment.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

const LOCATION = { environment: 'box/container', instance: 'c1' };

/* Every program inside ends at once and prints what `stdout` says for its argv. */
function quietSpawn(stdout: (argv: string[]) => string) {
    return (options: ChatSpawnOptions): ChatProcess => {
        const text = stdout(options.command);
        const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
                controller.enqueue(new TextEncoder().encode(text));
                controller.close();
            }
        });

        return {
            pid: 1,
            stdin: { write: () => undefined, flush: () => undefined, end: () => queueMicrotask(() => options.onExit(0)) },
            stdout: body,
            kill: () => undefined
        } as unknown as ChatProcess;
    };
}

function setUp() {
    const state = { value: 'stopped' as EnvironmentState };
    const controls: Array<{ target: EnvironmentTarget; action: string }> = [];
    const provider: EnvironmentProvider = {
        id: 'box/container',
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        network: async () => 'host',
        detect: async () => true,
        status: async () => ({ state: state.value }),
        control: async (target, action) => {
            controls.push({ target, action });
            state.value = 'running';
        },
        exec: async () => ['box', 'exec', 'c1'],
        mounts: async () => [],
        instances: async () => [{ id: 'c1', title: 'web', detail: 'node:22' }]
    };
    const environments = new Environments({
        spawn: quietSpawn((argv) => {
            const script = argv.join(' ');

            if (script.includes('missing=')) {
                return '/home/dev\n\n/usr/bin\n';
            }

            return script.includes('pwd -P') ? '/home/dev\napp\0' : '';
        }),
        connect: () => new Socket(),
        folderOf: (projectId) => (projectId === 'in1' ? '/workspaces/app' : projectId === 'p1' ? '/tmp/p1' : null),
        located: () => [{ projectId: 'in1', location: LOCATION, folder: '/workspaces/app' }],
        startFs: async () =>
            Object.assign(new FakeProjectFs().seed({ '/workspaces/app/x': '' }), {
                ended: new Promise<string>(() => undefined),
                end: () => undefined,
                allow: async () => undefined
            }),
        projectsHolding: () => [],
        onMachine: () => [],
        machineEnv: {},
        log: () => undefined
    });

    environments.attach({ environments: () => [provider], onEnvironmentsChanged: () => () => undefined });

    const dispatcher = new Dispatcher();
    environmentArea({
        environments,
        folderOf: (projectId) => (projectId === 'in1' ? '/workspaces/app' : projectId === 'p1' ? '/tmp/p1' : null),
        holdersOf: () => []
    }).handlers?.(dispatcher);

    const frames: ServerFrame[] = [];
    const owner: ClientConnection = { id: 'owner', access: { reachability: 'loopback', sessionId: null }, send: (frame) => frames.push(frame) };
    const guest: ClientConnection = { id: 'guest', access: { reachability: 'lan', sessionId: 'session-1' }, send: (frame) => frames.push(frame) };
    const ask = async (client: ClientConnection, type: string, payload: unknown): Promise<ServerFrame> => {
        await dispatcher.handle(client, JSON.stringify({ id: type, type, payload }));

        return frames.at(-1)!;
    };

    return { ask, owner, guest, controls, state };
}

describe('the environment requests about an instance', () => {
    test('list instances and the folders inside one for the owner only', async () => {
        const { ask, owner, guest, state } = setUp();

        expect(await ask(owner, 'environment.list', {})).toMatchObject({
            ok: true,
            result: { environments: [{ id: 'box/container', instances: true }], fitting: [] }
        });
        expect(await ask(owner, 'environment.instances', { environment: 'box/container' })).toMatchObject({
            ok: true,
            result: { instances: [{ id: 'c1', title: 'web', detail: 'node:22' }] }
        });
        expect(await ask(guest, 'environment.instances', { environment: 'box/container' })).toMatchObject({ ok: false });

        // A stopped instance is never started to browse it.
        expect(await ask(owner, 'environment.browse', { ...LOCATION, path: '' })).toMatchObject({ ok: false, error: { code: 'environment-not-ready' } });
        state.value = 'running';
        expect(await ask(owner, 'environment.browse', { ...LOCATION, path: '' })).toMatchObject({
            ok: true,
            result: { path: '/home/dev', parent: '/home', folders: [{ name: 'app', path: '/home/dev/app' }], truncated: false }
        });
        expect(await ask(guest, 'environment.browse', { ...LOCATION, path: '' })).toMatchObject({ ok: false });
    });

    test('start an instance by a project inside and answer about it by its id, never by a location alone', async () => {
        const { ask, owner, guest, controls } = setUp();

        expect(await ask(owner, 'environment.control', { location: LOCATION, action: 'start' })).toMatchObject({ ok: false, error: { code: 'bad-request' } });
        expect(await ask(owner, 'environment.status', { location: LOCATION })).toMatchObject({ ok: false, error: { code: 'bad-request' } });
        expect(await ask(guest, 'environment.control', { projectId: 'in1', action: 'start' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(owner, 'environment.control', { projectId: 'in1', action: 'start' })).toMatchObject({
            ok: true,
            result: { projectId: 'in1', environment: 'box/container', state: 'starting', location: LOCATION }
        });
        await Bun.sleep(0);
        expect(controls[0]?.target).toMatchObject({ instance: 'c1' });
        expect(await ask(owner, 'environment.status', { projectId: 'in1' })).toMatchObject({
            ok: true,
            result: { projectId: 'in1', ready: true, location: LOCATION }
        });
    });

    test('refuse to bind a project that lives inside', async () => {
        const { ask, owner } = setUp();

        expect(await ask(owner, 'environment.bind', { projectId: 'in1', environment: null })).toMatchObject({
            ok: false,
            error: { code: 'environment-located' }
        });
    });
});
