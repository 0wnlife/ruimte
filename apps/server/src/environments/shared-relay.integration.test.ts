import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, createServer, type Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Environments } from './environments.ts';
import type { InsideLocation } from './location.ts';
import type { EnvironmentProvider } from './provider.ts';

/*
 * A folder bound to an environment and a project living in an instance of it, both reaching the same network through
 * execs of their own (`env RUIMTE_TEST_EXEC=<which>`, so "inside" is this machine), with the real prepare script and
 * the real relay guest. They share one guest: a second on the same loopback port would fail with the address in use.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-shared-relay-')));
const insideHome = join(base, 'inside-home');
const folder = join(base, 'bound');
const insidePath = join(base, 'inside');
const BOX: InsideLocation = { environment: 'test/box', instance: 'box' };

function provider(): EnvironmentProvider {
    return {
        id: 'test/box',
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        instances: () => Promise.resolve([{ id: BOX.instance, title: BOX.instance }]),
        network: () => Promise.resolve('isolated'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: 'running' }),
        control: () => Promise.resolve(),
        exec: (target) => Promise.resolve(['env', `RUIMTE_TEST_EXEC=${target.instance === undefined ? 'folder' : 'instance'}`]),
        mounts: (target) => Promise.resolve(target.instance === undefined ? [{ host: target.folder, inside: target.folder }] : [])
    };
}

/* A port nothing listens on now. */
async function freePort(): Promise<number> {
    const server = createServer();

    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();

    await new Promise<void>((done) => server.close(() => done()));
    if (address === null || typeof address === 'string') {
        throw new Error('no port');
    }

    return address.port;
}

let environments: Environments | undefined;
let machine: Server | undefined;

afterAll(async () => {
    environments?.dispose();
    machine?.close();
    await rm(base, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux' || (Bun.which('node') === null && Bun.which('bun') === null))('one network inside', () => {
    test('has one relay for a bound folder and a project living there, which carries both', async () => {
        await mkdir(insideHome, { recursive: true });
        await mkdir(folder, { recursive: true });
        await mkdir(insidePath, { recursive: true });
        // The machine's side: an echo on a port of its own, since "inside" is this machine and the guest takes `port`.
        machine = createServer((socket) => socket.pipe(socket));
        await new Promise<void>((done) => machine!.listen(0, '127.0.0.1', done));
        const machinePort = (machine.address() as { port: number }).port;
        const port = await freePort();

        environments = new Environments({
            connect: () => connect(machinePort, '127.0.0.1'),
            folderOf: (projectId) => (projectId === 'bound' ? folder : projectId === 'inside' ? insidePath : null),
            located: () => [{ projectId: 'inside', location: BOX, folder: insidePath }],
            projectsHolding: () => [],
            onMachine: () => [],
            machineEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome, SHELL: '/bin/sh' },
            log: () => undefined
        });
        environments.attach({ environments: () => [provider()], onEnvironmentsChanged: () => () => undefined });
        environments.serving(port);

        expect(await environments.bind('bound', 'test/box')).toMatchObject({ ready: true });
        expect(await environments.status('inside')).toMatchObject({ ready: true });

        // Either one letting go leaves the other's way back to the machine in place.
        await environments.bind('bound', null);
        expect(await environments.status('inside')).toMatchObject({ ready: true });

        const client = new Socket();
        const echoed = new Promise<string>((done) => client.once('data', (data) => done(data.toString())));

        client.connect(port, '127.0.0.1', () => client.write('through the relay'));
        expect(await echoed).toBe('through the relay');
        client.destroy();
    });
});
