import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { DeviceReference } from '@ruimte/contracts';
import type { ComputerUse } from '../computer/computer-use.ts';
import { workOn } from '../devices/inside-test-helpers.ts';
import { hostFs } from '../disk/host-fs.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import type { Environments } from '../environments/environments.ts';
import { NodeLifecycle } from '../node-lifecycle.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { devicePaths, insideRefusal, readyInsidePlaces, wireDevices } from './devices.ts';
import type { DaemonRuntime } from './runtime.ts';
import type { DaemonSeams } from './seams.ts';

const ADB = '/sdk/platform-tools/adb';
const PIXEL: DeviceReference = { platform: 'android', kind: 'simulator', name: 'Pixel 8', runtime: 'API 35', inside: { environment: 'dev' } };

const newHome = tempHomes('ruimte-wire-devices-');

function text(stdout: string, code = 0) {
    return { code, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

/* A container with adb and a running emulator, which shows the folder of every project of these tests. */
function container(): FakeProjectFs {
    return new FakeProjectFs({
        spawn: (argv) => {
            const line = argv.join(' ');
            if (line.includes('Debug Bridge') || line.includes('adb-version')) {
                return text(`adb=${ADB}\nadb-version=Android Debug Bridge version 1.0.41\navd-home=/home/dev/.android/avd\n`);
            }
            if (line.endsWith('devices -l')) {
                return text('emulator-5554 device model:sdk\n');
            }
            if (line.endsWith('emu avd name')) {
                return text('Pixel_8\nOK\n');
            }
            if (line.includes('getprop sys.boot_completed')) {
                return text('1\nsdk\n35\n');
            }
            return text('');
        }
    }).seed({ '/workspaces/web/a': '', '/workspaces/app/a': '', '/workspaces/docs/a': '' });
}

/* What a project runs in: the prefix its programs start with and what is there, the reason it is not ready, or this machine. */
type Runs = { pipe: string[]; guest: FakeProjectFs } | string | null;

function machineWith(
    runs: Record<string, Runs>,
    open: () => string[] = () => Object.keys(runs),
    folderOf: (projectId: string) => string = (projectId) => `/home/dev/${projectId}`
) {
    const listeners = { ready: new Set<(key: PlaceKey, ready: boolean) => void>(), move: new Set<(key: PlaceKey) => void>() };
    const environments = {
        work: {
            now: (projectId: string): FsLookup => {
                const run = runs[projectId] ?? null;
                if (run === null) {
                    return { kind: 'ready', fs: hostFs };
                }
                return typeof run === 'string'
                    ? { kind: 'not-ready', reason: run }
                    : { kind: 'ready', fs: workOn(run.guest, projectId, folderOf(projectId), `/workspaces/${projectId}`).fs };
            },
            onMove: (listener: (key: PlaceKey) => void) => {
                listeners.move.add(listener);
                return () => listeners.move.delete(listener);
            }
        },
        ready: {
            onReadyChange: (listener: (key: PlaceKey, ready: boolean) => void) => {
                listeners.ready.add(listener);
                return () => listeners.ready.delete(listener);
            }
        },
        placeNow: ({ owner }: { owner: { projectId: string } }) => {
            const run = runs[owner.projectId];
            return run && typeof run !== 'string'
                ? { kind: 'inside', placement: { environment: 'dev', title: 'Dev box', pipe: run.pipe, path: '/usr/bin' } }
                : { kind: 'machine' };
        }
    } as unknown as Environments;
    const projects = { openProjectIds: open, index: { folderOf } };

    return { environments, projects, listeners };
}

async function wired(machine: ReturnType<typeof machineWith>, ownHome?: string) {
    const home = ownHome ?? (await newHome());

    return wireDevices(
        { config: { home }, compiled: false, sourceDir: home } as unknown as DaemonRuntime,
        {} as ComputerUse,
        new NodeLifecycle(),
        new MachineHome(home),
        { visualLauncher: undefined } as unknown as Pick<DaemonSeams, 'visualLauncher'>,
        { ...machine, copies: { devicePrefix: 'ruimte-device-file-', hold: () => () => undefined } }
    ).devices;
}

describe('the paths a device of this machine is handed', () => {
    test('are read from a copy where a process inside has a say, never the state of the machine, and as they are elsewhere', async () => {
        const home = await newHome();
        await mkdir(join(home, 'kept'), { recursive: true });
        await writeFile(join(home, 'local.key'), 'KEY');
        const guest = new FakeProjectFs().seed({ '/workspaces/web/app.apk': 'APK' });
        const { fs } = workOn(guest, 'web', '/home/dev/web', '/workspaces/web');
        const toState = workOn(new FakeProjectFs().seed({ '/state/local.key': 'KEY' }), 'web', home, '/state').fs;
        const paths = devicePaths(
            {
                work: {
                    sharedAt: async (path) => (path.startsWith('/home/dev/web/') ? { fs, path } : path.startsWith(home) ? { fs: toState, path } : null)
                }
            },
            new MachineHome(home),
            'ruimte-device-file-'
        );

        const copy = await paths.copy('/home/dev/web/app.apk');
        expect(await readFile(copy!.path, 'utf8')).toBe('APK');
        expect(basename(dirname(copy!.path))).toStartWith('ruimte-device-file-');
        await copy!.remove();
        expect(await paths.copy('/home/dev/own/app.apk')).toBeNull();
        await expect(paths.copy(join(home, 'local.key'))).rejects.toMatchObject({ code: 'machine-state' });
        await expect(paths.refuse(join(home, 'local.key'))).rejects.toMatchObject({ code: 'machine-state' });
    });
});

describe('the places devices are looked for in', () => {
    test('are each there once, whatever the number of projects that run in them, and another container is another place', () => {
        const [shared, own] = [container(), container()];
        const { environments, projects } = machineWith({
            web: { pipe: ['exec', 'one'], guest: shared },
            app: { pipe: ['exec', 'one'], guest: shared },
            docs: { pipe: ['exec', 'two'], guest: own },
            here: null,
            stopped: 'Dev box is stopped'
        });

        const places = readyInsidePlaces(environments, projects, async () => undefined);

        expect(places.map((place) => place.projects())).toEqual([['web', 'app'], ['docs']]);
        expect(new Set(places.map((place) => place.key)).size).toBe(2);
    });

    test('ask which projects run there at every use, and take only the files those share', async () => {
        const guest = container();
        let open = ['web'];
        const { environments, projects } = machineWith({ web: { pipe: ['exec', 'one'], guest }, app: { pipe: ['exec', 'one'], guest } }, () => open);
        const [place] = readyInsidePlaces(environments, projects, async () => undefined);

        expect(place!.work().folder).toBe('/home/dev/web');
        await expect(place!.toInside('/home/dev/app/a.apk')).rejects.toThrow('is not shared with Dev box');
        open = ['web', 'app'];
        expect(await place!.toInside('/home/dev/app/a.apk')).toBe('/workspaces/app/a.apk');
        const only = insideOnlyFrom(projectKey('app'), ['workspaces', 'app.worktrees', 'fix', 'a.apk'])!;
        expect(await place!.toInside(only)).toBe('/workspaces/app.worktrees/fix/a.apk');

        open = [];
        expect(place!.projects()).toEqual([]);
        expect(() => place!.work()).toThrow('No project is open inside Dev box');
        expect(readyInsidePlaces(environments, projects, async () => undefined)).toEqual([]);
    });

    test('cannot be asked while the environment is not ready or the project is closed, and say why', () => {
        const { environments, projects } = machineWith(
            {
                web: { pipe: ['exec', 'one'], guest: container() },
                stopped: 'Dev box is stopped',
                here: null,
                closed: { pipe: ['exec', 'one'], guest: container() }
            },
            () => ['web', 'stopped']
        );

        expect(['web', 'stopped', 'here'].map((projectId) => insideRefusal(environments, projects, projectId))).toEqual([null, 'Dev box is stopped', null]);
        expect(insideRefusal(environments, projects, 'closed')).toContain('is not open on this machine');
    });
});

describe('the devices of the daemon', () => {
    test('a device inside has the clipboard the screen server beside Ruimte gives it', async () => {
        const devices = await wired(machineWith({ web: { pipe: ['exec', 'one'], guest: container() } }));

        const device = await devices.find(PIXEL, 'web');

        expect(device?.capabilities.tools).toContain('clipboard');
    });

    test('are never handed what the machine keeps for itself through a link that only leads there inside', async () => {
        const folder = await newHome();
        const home = join(folder, 'state');
        await mkdir(home);
        await writeFile(join(home, 'local.key'), 'KEY');
        const guest = container().seed({ '/workspaces/web/state/local.key': 'KEY' }).link('/workspaces/web/app.apk', '/workspaces/web/state/local.key');
        const devices = await wired(
            machineWith({ web: { pipe: ['exec', 'one'], guest } }, undefined, () => folder),
            home
        );
        const device = (await devices.find(PIXEL, 'web'))!;

        const install = devices.action({
            action: 'installApp',
            path: join(folder, 'app.apk'),
            backendId: device.backendId,
            platform: 'android',
            deviceId: device.deviceId
        });

        await expect(install).rejects.toMatchObject({ code: 'device-path-refused', message: expect.stringContaining('own state') });
        expect(guest.ran.some(({ argv }) => argv.includes('install'))).toBe(false);
    });

    test('are looked for again inside once the environment got ready anew or the project moved', async () => {
        const guest = container();
        const machine = machineWith({ web: { pipe: ['exec', 'one'], guest } });
        const devices = await wired(machine);
        const looks = (): number => guest.ran.filter(({ argv }) => argv.join(' ').includes('adb-version')).length;

        await devices.find(PIXEL, 'web');
        await devices.find(PIXEL, 'web');
        expect(looks()).toBe(1);

        machine.listeners.ready.forEach((listener) => listener(projectKey('web'), true));
        await devices.find(PIXEL, 'web');
        expect(looks()).toBe(2);

        machine.listeners.move.forEach((listener) => listener(projectKey('web')));
        await devices.find(PIXEL, 'web');
        expect(looks()).toBe(3);
    });
});
