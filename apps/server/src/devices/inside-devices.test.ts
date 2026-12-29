import { describe, expect, test } from 'bun:test';
import { DeviceInfoSchema, type DeviceInfo, type DeviceReference } from '@ruimte/contracts';
import { ManualTimers } from '../computer/computer-test-helpers.ts';
import type { SpawnOptions, SpawnResult } from '../disk/project-fs.ts';
import { locationKey } from '../environments/location.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { nextTurn, RecordingBackend, SIMULATOR } from './device-test-helpers.ts';
import { InsideDevices, LOOK_AGAIN_MS, SURVEY_LIMIT_MS, type InsideDevicesOptions } from './inside-devices.ts';
import { emulatorInside, parseAvds } from './inside-emulator.ts';
import { refuseOutsideRoots } from './inside-path-rule.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { INSIDE_FOLDER as FOLDER, INSIDE_KEY, INSIDE_LOCATION, insidePlaceOn } from './inside-test-helpers.ts';
import { DEVICE_TOOLS_SCRIPT, parseDeviceTools } from './inside-tools.ts';
import { DeviceManager, NOTHING_INSIDE } from './manager.ts';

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
function sdkInside(found: string, avds: string = AVDS): { fs: FakeProjectFs; adb: string[][] } {
    const adb: string[][] = [];
    const fs = new FakeProjectFs({
        place: placeInside(INSIDE_LOCATION),
        spawn: (argv: readonly string[], _options: SpawnOptions) => {
            const script = argv[2] ?? '';
            if (script === DEVICE_TOOLS_SCRIPT) {
                return result(found);
            }
            if (script.startsWith('for ini in')) {
                return result(avds);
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

function placeOn(fs: FakeProjectFs, changes: Partial<InsideDevicePlace> = {}): InsideDevicePlace {
    return insidePlaceOn(fs, { loginPath: LOGIN_PATH, ...changes });
}

function insideDevices(places: () => InsideDevicePlace[], options: Partial<InsideDevicesOptions> = {}): InsideDevices {
    return new InsideDevices({ places, scrcpyServer: null, timers: new ManualTimers(), now: () => 0, ...options });
}

function managerOf(inside: InsideDevices, backends: RecordingBackend[] = []): DeviceManager {
    return new DeviceManager(backends, undefined, undefined, inside);
}

const PIXEL: DeviceInfo = { ...SIMULATOR, deviceId: 'Pixel_8', backendId: 'android', platform: 'android', name: 'Pixel 8', runtime: 'API 35' };
const PIXEL_HERE: DeviceReference = { platform: 'android', kind: 'simulator', name: 'Pixel 8', runtime: 'API 35' };
const PIXEL_INSIDE: DeviceReference = { ...PIXEL_HERE, inside: { environment: 'dev', instance: 'box' } };

function looks(fs: FakeProjectFs): number {
    return fs.ran.filter((call) => call.argv[2] === DEVICE_TOOLS_SCRIPT).length;
}

function install(manager: DeviceManager, device: DeviceInfo, path: string): Promise<unknown> {
    return manager.action({ action: 'installApp', path, backendId: device.backendId, platform: 'android', deviceId: device.deviceId }).then(
        () => 'installed',
        (error: unknown) => (error as { code?: string }).code
    );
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
        const inside = insideDevices(() => [placeOn(fs)]);
        const machine = new RecordingBackend(PIXEL);
        const manager = managerOf(inside, [machine]);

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
        expect(looks(fs)).toBe(1);
    });

    test('installs an app by its path inside through adb there, copying nothing out of the project', async () => {
        const { fs, adb } = sdkInside(TOOLS_FOUND);
        const reads: string[] = [];
        const read = fs.read.bind(fs);
        fs.read = (path, options) => {
            reads.push(path);
            return read(path, options);
        };
        const inside = insideDevices(() => [placeOn(fs)]);
        const manager = new DeviceManager(
            [],
            undefined,
            async () => {
                throw new Error('a path inside is never judged as one of the machine');
            },
            inside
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
        expect(fs.ran.filter((call) => call.argv[5] === ADB).every((call) => call.options.cwd === FOLDER && call.argv[4] === LOGIN_PATH)).toBe(true);
        expect(reads).toEqual([]);
    });

    test('refuses a path inside that lies outside the projects there', async () => {
        const { fs, adb } = sdkInside(TOOLS_FOUND);
        const inside = insideDevices(() => [placeOn(fs)]);
        const manager = managerOf(inside);
        const [device] = await manager.list();

        const refused = await manager
            .action({ action: 'installApp', path: '/etc/secret.apk', backendId: device!.backendId, platform: 'android', deviceId: device!.deviceId })
            .catch((e: unknown) => e);

        expect((refused as { code?: string }).code).toBe('device-path-refused');
        expect(adb.some((call) => call.includes('install'))).toBe(false);
    });

    test('an instance without an SDK has no devices, and the machine keeps its own', async () => {
        const { fs } = sdkInside('avd-home=/root/.android/avd\n');
        const inside = insideDevices(() => [placeOn(fs)]);
        const manager = managerOf(inside, [new RecordingBackend()]);

        expect((await manager.list()).map((device) => [device.deviceId, device.inside])).toEqual([[SIMULATOR.deviceId, undefined]]);
    });

    test('an instance that is no longer ready takes its devices with it, and one ready anew is looked in again', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let places = [placeOn(fs)];
        const inside = insideDevices(() => places);

        expect((await inside.survey()).devices).toHaveLength(1);
        places = [];
        expect(await inside.survey()).toEqual({ devices: [], unavailable: [], answered: false });
        places = [placeOn(fs)];
        await inside.survey();
        inside.forget(INSIDE_KEY);
        await inside.survey();
        expect(looks(fs)).toBe(3);
    });

    test('a project opened later in an instance hands its files to the devices there, and one that closed no longer does', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        fs.seed({ '/workspaces/borealis/app.apk': 'APK' });
        let open = [FOLDER];
        const manager = managerOf(insideDevices(() => [placeOn(fs, { folders: () => open, roots: async () => open })]));
        const [device] = await manager.list();
        expect(await install(manager, device!, '/workspaces/borealis/app.apk')).toBe('device-path-refused');

        open = [FOLDER, '/workspaces/borealis'];
        expect(await install(manager, device!, '/workspaces/borealis/app.apk')).toBe('installed');

        open = ['/workspaces/borealis'];
        expect(await install(manager, device!, `${FOLDER}/build/app-debug.apk`)).toBe('device-path-refused');
        expect(await install(manager, device!, '/workspaces/borealis/app.apk')).toBe('installed');
        expect(fs.ran.at(-1)!.options.cwd).toBe('/workspaces/borealis');
        expect(looks(fs)).toBe(1);
    });

    test('refuses an app bundle with a link that leads outside the projects there', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        fs.seed({ [`${FOLDER}/App.app/Info.plist`]: '', [`${FOLDER}/App.app/Frameworks/link`]: '' });
        let leadsTo = '/etc/secret.apk';
        const link = `${FOLDER}/App.app/Frameworks/link`;
        const [realpath, names] = [fs.realpath.bind(fs), fs.names.bind(fs)];
        fs.realpath = async (path) => (path === link ? leadsTo : await realpath(path));
        fs.names = async (dir) => (await names(dir)).map((entry) => (`${dir}/${entry.name}` === link ? { ...entry, kind: 'symlink' as const } : entry));

        await expect(refuseOutsideRoots(placeOn(fs), `${FOLDER}/App.app`)).rejects.toThrow('lies outside the project folders');
        leadsTo = `${FOLDER}/App.app/Info.plist`;
        await refuseOutsideRoots(placeOn(fs), `${FOLDER}/App.app`);
    });

    test('a guest that ended is told as itself, never as a path that is not there or lies outside', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const missing = refuseOutsideRoots(placeOn(fs), `${FOLDER}/gone.apk`);
        await expect(missing).rejects.toThrow('does not exist inside Dev box');

        fs.refuse(`${FOLDER}/build/app-debug.apk`, 'denied');
        await expect(refuseOutsideRoots(placeOn(fs), `${FOLDER}/build/app-debug.apk`)).rejects.toThrow('lies outside the project folders');

        fs.refuse(`${FOLDER}/build/app-debug.apk`, 'ended');
        await expect(refuseOutsideRoots(placeOn(fs), `${FOLDER}/build/app-debug.apk`)).rejects.toMatchObject({ code: 'ended' });
        fs.refuse(FOLDER, 'ended');
        await expect(refuseOutsideRoots(placeOn(fs), `${FOLDER}/other.apk`)).rejects.toMatchObject({ code: 'ended' });
    });

    test('a name too long for the wire is cut, and a device it cannot carry is left out', async () => {
        const long = 'x'.repeat(300);
        const avds = [AVDS.replace('=Pixel 8', `=${long}`), AVDS.replaceAll('Pixel_8', long)].join('\n');
        const { fs } = sdkInside(TOOLS_FOUND, avds);

        const devices = await managerOf(insideDevices(() => [placeOn(fs)])).list();

        expect(devices.map((device) => device.name.length)).toEqual([256]);
        expect(devices.every((device) => DeviceInfoSchema.safeParse(device).success)).toBe(true);
    });
});

describe('an instance that does not answer', () => {
    test('a look that failed says why, holds up nothing and is taken again after a pause', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const spawn = fs.spawn.bind(fs);
        let failing = true;
        fs.spawn = async (argv, options) => {
            const ran = await spawn(argv, options);
            if (failing) {
                throw new Error('the guest did not answer in time');
            }
            return ran;
        };
        let now = 0;
        const manager = managerOf(
            insideDevices(() => [placeOn(fs)], { now: () => now }),
            [new RecordingBackend()]
        );

        const survey = await manager.survey();
        expect(survey.devices.map((device) => device.deviceId)).toEqual([SIMULATOR.deviceId]);
        expect(survey.unavailable.map((entry) => entry.message)).toEqual(['Dev box: the guest did not answer in time']);

        failing = false;
        await manager.survey();
        expect(looks(fs)).toBe(1);
        now = LOOK_AGAIN_MS;
        expect(await manager.list()).toHaveLength(2);
        expect(looks(fs)).toBe(2);
    });

    test('a slow one is reported once the wait is over, at once from then on, and lists again when it answered', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const spawn = fs.spawn.bind(fs);
        const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
        fs.spawn = async (argv, options) => {
            await answered;
            return spawn(argv, options);
        };
        const timers = new ManualTimers();
        const manager = managerOf(
            insideDevices(() => [placeOn(fs)], { timers }),
            [new RecordingBackend()]
        );

        const first = manager.survey();
        timers.advance(SURVEY_LIMIT_MS);
        expect((await first).devices).toHaveLength(1);
        expect((await first).unavailable).toMatchObject([{ code: 'device-environment-unavailable', message: 'Dev box: its devices did not answer in time' }]);
        expect((await manager.survey()).unavailable).toHaveLength(1);

        answer();
        await nextTurn();
        expect(await manager.list()).toHaveLength(2);
    });
});

describe('which device a reference points at', () => {
    test('a device of the machine and one inside with the same name never stand in for each other', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const manager = managerOf(
            insideDevices(() => [placeOn(fs)]),
            [new RecordingBackend(PIXEL)]
        );

        expect((await manager.find(PIXEL_HERE, INSIDE_KEY))?.inside).toBeUndefined();
        // A lookup on the machine asks no instance at all.
        expect(looks(fs)).toBe(0);
        expect((await manager.find(PIXEL_INSIDE, INSIDE_KEY))?.inside?.instance).toBe('box');
        expect(await manager.find(PIXEL_INSIDE, locationKey({ environment: 'dev', instance: 'other' }))).toBeNull();
        expect(await manager.find(PIXEL_INSIDE, null)).toBeNull();
    });

    test('one inside an instance that is not ready fails instead of finding the device of the machine', async () => {
        const manager = managerOf(
            insideDevices(() => []),
            [new RecordingBackend(PIXEL)]
        );

        await expect(manager.find(PIXEL_INSIDE, INSIDE_KEY)).rejects.toMatchObject({ code: 'device-environment-unavailable' });
    });

    test('a manager without environments finds nothing inside', async () => {
        const manager = new DeviceManager([new RecordingBackend(PIXEL)], undefined, undefined, NOTHING_INSIDE);

        expect(await manager.find(PIXEL_INSIDE, INSIDE_KEY)).toBeNull();
    });
});

describe('an instance that got ready anew', () => {
    test('ends the sessions on its old guest, and the next one goes to the new one', async () => {
        const old = sdkInside(TOOLS_FOUND).fs;
        const anew = sdkInside(TOOLS_FOUND).fs;
        let fs = old;
        const inside = insideDevices(() => [placeOn(fs)]);
        const manager = managerOf(inside);
        const [device] = await manager.list();
        const press = async (): Promise<void> => {
            await manager.hold(device!.backendId, 'android', device!.deviceId, 'agent');
            await manager.input(device!.backendId, device!.deviceId, 'agent', { kind: 'button', button: 'back' });
        };
        await press();

        fs = anew;
        inside.forget(INSIDE_KEY);
        const asked = old.ran.length;
        await expect(manager.input(device!.backendId, device!.deviceId, 'agent', { kind: 'button', button: 'back' })).rejects.toMatchObject({
            code: 'device-not-open'
        });
        await press();

        expect(old.ran).toHaveLength(asked);
        expect(anew.ran.at(-1)!.argv.at(-1)).toBe('input keyevent 4');
    });
});

describe('an emulator started inside', () => {
    test('that is still running when a look at it ends is looked at again, until it stopped', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const rounds = ['', '', 'ended\nFATAL | no space left\n'];
        fs.spawn = async (argv) => result(argv[2]!.includes('echo $!') ? '4242\n' : rounds.shift()!);

        const emulator = emulatorInside(placeOn(fs))(EMULATOR, ['-avd', 'Pixel_8'], 'Pixel_8');

        expect(await emulator.exited).toBe(1);
        expect(emulator.output()).toContain('no space left');
        expect(rounds).toEqual([]);
    });

    test('is looked at no longer once whoever started it let go', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let looksAtIt = 0;
        const { promise: looked, resolve: look } = Promise.withResolvers<void>();
        fs.spawn = async (argv) => {
            if (argv[2]!.includes('echo $!')) {
                return result('4242\n');
            }
            looksAtIt += 1;
            await looked;
            return result('');
        };

        const emulator = emulatorInside(placeOn(fs))(EMULATOR, ['-avd', 'Pixel_8'], 'Pixel_8');
        await nextTurn();
        emulator.release();
        look();
        await nextTurn();

        expect(looksAtIt).toBe(1);
    });
});

describe('the tools of a device inside with the screen server beside Ruimte', () => {
    test('has the clipboard, which goes through a burst of the server, and still no recording or camera', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const inside = insideDevices(() => [placeOn(fs)], { scrcpyServer: async () => new Uint8Array([1]) });
        const manager = managerOf(inside);

        const [device] = await manager.list();

        expect(device?.capabilities.tools).toContain('clipboard');
        expect(device?.capabilities.tools).not.toContain('record');
        expect(device?.capabilities.tools).not.toContain('camera');
    });
});
