import { describe, expect, test } from 'bun:test';
import type { SpawnOptions, SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { RecordingBackend, SIMULATOR } from './device-test-helpers.ts';
import { DEVICE_TOOLS_SCRIPT, InsideDevices, parseAvds, parseDeviceTools, type InsideDevicePlace } from './inside-devices.ts';
import { DeviceManager } from './manager.ts';

const FOLDER = '/workspaces/atlas';
const ADB = '/opt/android-sdk/platform-tools/adb';
const EMULATOR = '/opt/android-sdk/emulator/emulator';
const LOGIN_PATH = '/opt/android-sdk/platform-tools:/usr/bin:/bin';

const TOOLS_FOUND = [
    `adb=${ADB}`,
    'adb-version=Android Debug Bridge version 1.0.41',
    `emulator=${EMULATOR}`,
    'emulator-version=INFO    | Android emulator version 35.2.10.0 (build_id 12414864)',
    'avd-home=/home/dev/.android/avd',
    ''
].join('\n');

const AVDS = [
    '@@avd Pixel_8',
    'path=/home/dev/.android/avd/Pixel_8.avd',
    '',
    '@@config',
    'avd.ini.displayname=Pixel 8',
    'image.sysdir.1=system-images/android-35/google_apis/x86_64/',
    ''
].join('\n');

function result(stdout: string, code = 0): SpawnResult {
    return { code, stdout: new TextEncoder().encode(stdout), stderr: '' };
}

/* An instance whose login PATH has the Android SDK, with one emulator running: what adb and the scripts there answer. */
function sdkInside(found: string): { fs: FakeProjectFs; adb: string[][] } {
    const adb: string[][] = [];
    const fs = new FakeProjectFs({
        key: 'dev/box',
        spawn: (argv: readonly string[], _options: SpawnOptions) => {
            const script = argv[2] ?? '';
            if (script === DEVICE_TOOLS_SCRIPT) {
                return result(found);
            }
            if (script.startsWith('for ini in')) {
                return result(AVDS);
            }
            // A program by its name on the login PATH: `sh -c ON_PATH ruimte <path> <program> ...`.
            const [program, ...rest] = argv.slice(5);
            if (program !== ADB) {
                return result('', 127);
            }
            adb.push(rest);
            const line = rest.join(' ');
            if (line === 'devices -l') {
                return result('List of devices attached\nemulator-5554          device product:sdk model:sdk_gphone64 device:emu64\n');
            }
            if (line.endsWith('emu avd name')) {
                return result('Pixel_8\nOK\n');
            }
            if (line.includes('getprop sys.boot_completed')) {
                return result('1\nsdk_gphone64\n35\n');
            }
            if (rest.includes('install')) {
                return result('Performing Streamed Install\nSuccess\n');
            }
            return result('');
        }
    }).seed({ [`${FOLDER}/build/app-debug.apk`]: 'APK', '/etc/secret.apk': 'no' });
    return { fs, adb };
}

function placeOn(fs: FakeProjectFs): InsideDevicePlace {
    return {
        key: 'dev/box',
        environment: 'dev',
        instance: 'box',
        title: 'Dev box',
        loginPath: LOGIN_PATH,
        cwd: FOLDER,
        roots: [FOLDER, '/workspaces/worktree/atlas'],
        fs
    };
}

describe('the device tooling inside an environment', () => {
    test('counts adb and the emulator only when they say what they are, and simctl only when it answers as simctl', () => {
        expect(parseDeviceTools(TOOLS_FOUND)).toEqual({
            android: { adb: ADB, emulator: EMULATOR, avdHome: '/home/dev/.android/avd' },
            simctl: false
        });
        expect(parseDeviceTools(TOOLS_FOUND.replace('Android Debug Bridge version 1.0.41', 'adb 0.1 (an unrelated tool)')).android).toBeNull();
        expect(parseDeviceTools(TOOLS_FOUND.replace('Android emulator version', 'some emulator')).android?.emulator).toBeNull();
        expect(parseDeviceTools('avd-home=/root/.android/avd\nsimctl=usage: simctl [--set <path>] <subcommand> ...\n')).toEqual({
            android: null,
            simctl: true
        });
    });

    test('reads the AVDs there from their pointer files and configs', () => {
        expect(parseAvds(AVDS)).toEqual([{ name: 'Pixel_8', displayName: 'Pixel 8', apiLevel: '35', foldable: false }]);
    });

    test('lists the devices inside beside the machine, marked with their instance and by ids that never equal a device of the machine', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const inside = new InsideDevices({ places: () => [placeOn(fs)] });
        const machine = new RecordingBackend({
            ...SIMULATOR,
            deviceId: 'Pixel_8',
            backendId: 'android',
            platform: 'android',
            name: 'Pixel 8',
            runtime: 'API 35'
        });
        const manager = new DeviceManager([machine], undefined, undefined, () => inside.backends());

        const devices = await manager.list();
        const insideOne = devices.find((device) => device.inside !== undefined)!;

        expect(devices).toHaveLength(2);
        expect(insideOne).toMatchObject({
            name: 'Pixel 8',
            runtime: 'API 35',
            state: 'booted',
            inside: { environment: 'dev', instance: 'box', title: 'Dev box' }
        });
        expect(insideOne.deviceId).not.toBe('Pixel_8');
        expect(insideOne.backendId).not.toBe('android');
        expect(insideOne.deviceId).toEndWith(':Pixel_8');
        // Its screen server would forward a port to the loopback inside, so it shows no live picture and keeps no recording.
        expect(insideOne.capabilities.stream).toBe(false);
        expect(insideOne.capabilities.input).toBe(true);
        expect(insideOne.capabilities.tools).not.toContain('record');
        expect(insideOne.capabilities.tools).toContain('installApp');
        // Without the screen server beside Ruimte the clipboard has no way there.
        expect(insideOne.capabilities.tools).not.toContain('clipboard');
        // Looked for once, not at every survey.
        await manager.list();
        expect(fs.spawned.filter((call) => call.argv[2] === DEVICE_TOOLS_SCRIPT)).toHaveLength(1);
    });

    test('installs an app by its path inside through adb there, copying nothing out of the project', async () => {
        const { fs, adb } = sdkInside(TOOLS_FOUND);
        const reads: string[] = [];
        const read = fs.read.bind(fs);
        fs.read = (path, options) => {
            reads.push(path);
            return read(path, options);
        };
        const inside = new InsideDevices({ places: () => [placeOn(fs)] });
        const manager = new DeviceManager(
            [],
            undefined,
            async () => {
                throw new Error('a path inside is never judged as one of the machine');
            },
            () => inside.backends()
        );
        const [device] = await manager.list();

        await manager.action({
            action: 'installApp',
            path: `${FOLDER}/build/app-debug.apk`,
            backendId: device!.backendId,
            platform: 'android',
            deviceId: device!.deviceId
        });

        expect(adb).toContainEqual(['-s', 'emulator-5554', 'install', '-r', `${FOLDER}/build/app-debug.apk`]);
        // Every adb ran on the login PATH inside, in the project's folder there.
        expect(fs.spawned.filter((call) => call.argv[5] === ADB).every((call) => call.options.cwd === FOLDER && call.argv[4] === LOGIN_PATH)).toBe(true);
        expect(reads).toEqual([]);
    });

    test('refuses a path inside that lies outside the projects there', async () => {
        const { fs, adb } = sdkInside(TOOLS_FOUND);
        const inside = new InsideDevices({ places: () => [placeOn(fs)] });
        const manager = new DeviceManager([], undefined, undefined, () => inside.backends());
        const [device] = await manager.list();

        const refused = await manager
            .action({ action: 'installApp', path: '/etc/secret.apk', backendId: device!.backendId, platform: 'android', deviceId: device!.deviceId })
            .catch((e: unknown) => e);

        expect((refused as { code?: string }).code).toBe('device-path-refused');
        expect(adb.some((call) => call.includes('install'))).toBe(false);
    });

    test('an instance without an SDK has no devices, and the machine keeps its own', async () => {
        const { fs } = sdkInside('avd-home=/root/.android/avd\n');
        const inside = new InsideDevices({ places: () => [placeOn(fs)] });
        const manager = new DeviceManager([new RecordingBackend()], undefined, undefined, () => inside.backends());

        expect((await manager.list()).map((device) => [device.deviceId, device.inside])).toEqual([[SIMULATOR.deviceId, undefined]]);
    });

    test('an instance that is no longer ready takes its devices with it, and one ready anew is looked in again', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let places = [placeOn(fs)];
        const inside = new InsideDevices({ places: () => places });

        expect(await inside.backends()).toHaveLength(1);
        places = [];
        expect(await inside.backends()).toEqual([]);
        places = [placeOn(fs)];
        await inside.backends();
        inside.forget('dev/box');
        await inside.backends();
        expect(fs.spawned.filter((call) => call.argv[2] === DEVICE_TOOLS_SCRIPT)).toHaveLength(3);
    });
});

describe('the tools of a device inside with the screen server beside Ruimte', () => {
    test('has the clipboard, which goes through a burst of the server, and still no recording or camera', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const inside = new InsideDevices({ places: () => [placeOn(fs)], scrcpyServer: async () => '/opt/ruimte/native/scrcpy-server' });
        const manager = new DeviceManager([], undefined, undefined, () => inside.backends());

        const [device] = await manager.list();

        expect(device?.capabilities.tools).toContain('clipboard');
        expect(device?.capabilities.tools).not.toContain('record');
        expect(device?.capabilities.tools).not.toContain('camera');
    });
});
