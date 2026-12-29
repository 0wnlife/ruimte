import { describe, expect, test } from 'bun:test';
import type { ComputerUse } from '../computer/computer-use.ts';
import type { InsideDevicePlace } from '../devices/inside-place.ts';
import { INSIDE_KEY } from '../devices/inside-test-helpers.ts';
import { MachineHome } from '../disk/machine-home.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { Environments } from '../environments/environments.ts';
import { insideWorktreeRoot } from '../environments/location.ts';
import { NodeLifecycle } from '../node-lifecycle.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { readyInsidePlaces, wireDevices } from './devices.ts';
import type { DaemonRuntime } from './runtime.ts';
import type { DaemonSeams } from './seams.ts';

const LOCATION = { environment: 'dev', instance: 'box', title: 'Dev box' };
const ADB = '/sdk/platform-tools/adb';

const newHome = tempHomes('ruimte-wire-devices-');

function text(stdout: string, code = 0) {
    return { code, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

/* An instance with adb and a running emulator, whose projects sit in subfolders of one repository. */
function instance(): FakeProjectFs {
    return new FakeProjectFs({
        place: placeInside(LOCATION),
        spawn: (argv) => {
            const line = argv.join(' ');
            if (argv[0] === 'git') {
                return text('/workspaces/repo\n');
            }
            if (line.includes('Debug Bridge') || line.includes('adb-version')) {
                return text(`adb=${ADB}\nadb-version=Android Debug Bridge version 1.0.41\navd-home=/home/dev/.android/avd\n`);
            }
            if (line.endsWith('devices -l')) {
                return text('emulator-5554 device model:sdk\n');
            }
            if (line.endsWith('emu avd name')) {
                return text('Pixel_8\nOK\n');
            }
            return text(line.includes('getprop sys.boot_completed') ? '1\nsdk\n35\n' : '');
        }
    }).seed({ '/workspaces/repo/web/a': '', '/workspaces/repo/app/a': '' });
}

function placesOf(fs: FakeProjectFs, open: Set<string>) {
    const environments = {
        files: {
            readyAt: () => true,
            fsAt: () => fs,
            worktreeRootOf: (_place: PlaceKey, path: string) => insideWorktreeRoot(path)
        },
        ready: { onReadyChange: () => () => undefined },
        placeNow: () => ({ kind: 'inside', placement: { path: '/usr/bin' } })
    } as unknown as Environments;
    const projects = {
        openProjectIds: () => [...open],
        locatedProjects: () => [
            { projectId: 'web', location: LOCATION, folder: '/workspaces/repo/web' },
            { projectId: 'app', location: LOCATION, folder: '/workspaces/repo/app' }
        ]
    };
    return { environments, projects };
}

describe('the instances devices are looked for in', () => {
    test('are each there once, with the folders and worktrees of the projects open at the moment of asking', async () => {
        const open = new Set(['web']);
        const { environments, projects } = placesOf(instance(), open);

        const places: InsideDevicePlace[] = readyInsidePlaces(environments, projects);
        expect(places.map((place) => [place.key, place.folders()])).toEqual([[INSIDE_KEY, ['/workspaces/repo/web']]]);

        open.add('app');
        expect(await places[0]!.roots()).toEqual([
            '/workspaces/repo/web',
            '/workspaces/repo/app',
            '/workspaces/repo/worktree/web',
            '/workspaces/worktree/repo',
            '/workspaces/repo/worktree/app'
        ]);
        open.clear();
        expect(places[0]!.folders()).toEqual([]);
        expect(readyInsidePlaces(environments, projects)).toEqual([]);
    });
});

test('a device inside has the clipboard the screen server beside Ruimte gives it', async () => {
    const home = await newHome();
    const { devices } = wireDevices(
        { config: { home }, compiled: false, sourceDir: home } as unknown as DaemonRuntime,
        {} as ComputerUse,
        new NodeLifecycle(),
        new MachineHome(home),
        { visualLauncher: undefined } as unknown as Pick<DaemonSeams, 'visualLauncher'>,
        placesOf(instance(), new Set(['web']))
    );

    const device = await devices.find(
        { platform: 'android', kind: 'simulator', name: 'Pixel 8', runtime: 'API 35', inside: { environment: 'dev', instance: 'box' } },
        INSIDE_KEY
    );

    expect(device?.capabilities.tools).toContain('clipboard');
});
