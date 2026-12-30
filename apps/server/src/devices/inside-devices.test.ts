import { describe, expect, test } from 'bun:test';
import { DeviceInfoSchema, type DeviceInfo, type DeviceReference } from '@ruimte/contracts';
import { ManualTimers } from '../computer/computer-test-helpers.ts';
import { ProjectFsError } from '../disk/fs-error.ts';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import type { ProjectFs, SpawnOptions, SpawnResult } from '../disk/project-fs.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { DeviceError } from './device-error.ts';
import { DeviceFiles, NOTHING_KEPT } from './device-files.ts';
import { nextTurn, RecordingBackend, SIMULATOR } from './device-test-helpers.ts';
import { insideBackend } from './inside-backend.ts';
import { InsideDevices, LOOK_AGAIN_MS, SURVEY_LIMIT_MS, type InsideDevicesOptions } from './inside-devices.ts';
import { emulatorInside, parseAvds, WATCH_AGAIN_MS, WATCH_TRIES } from './inside-emulator.ts';
import { pathInside, type InsideDevicePlace } from './inside-place.ts';
import { INSIDE_FOLDER as FOLDER, INSIDE_PROJECT, INSIDE_SHOWN as SHOWN, insidePlaceOn, workOn } from './inside-test-helpers.ts';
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

/* An environment whose login PATH has the Android SDK, with one emulator running: what adb and the scripts there answer. */
function sdkInside(found: string, avds: string = AVDS): { fs: FakeProjectFs; adb: string[][] } {
    const adb: string[][] = [];
    const fs = new FakeProjectFs({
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
    }).seed({ [`${SHOWN}/build/app-debug.apk`]: 'APK' });
    return { fs, adb };
}

function placeOn(fs: FakeProjectFs, changes: Partial<InsideDevicePlace> = {}): InsideDevicePlace {
    return insidePlaceOn(fs, { loginPath: LOGIN_PATH, ...changes });
}

/* The same place with every program there going through `spawn`, which gets the place's own to pass one on. */
function spawningOn(fs: FakeProjectFs, spawn: (own: ProjectFs['spawn'], ...call: Parameters<ProjectFs['spawn']>) => Promise<SpawnResult>): InsideDevicePlace {
    const work = workOn(fs);
    const own = work.fs.spawn.bind(work.fs);
    work.fs.spawn = (argv, options) => spawn(own, argv, options);

    return placeOn(fs, { work: () => work });
}

function insideDevices(places: () => InsideDevicePlace[], options: Partial<InsideDevicesOptions> = {}): InsideDevices {
    return new InsideDevices({ places, refusal: () => null, scrcpyServer: null, timers: new ManualTimers(), now: () => 0, ...options });
}

function managerOf(inside: InsideDevices, backends: RecordingBackend[] = []): DeviceManager {
    return new DeviceManager(backends, undefined, undefined, inside);
}

const PIXEL: DeviceInfo = { ...SIMULATOR, deviceId: 'Pixel_8', backendId: 'android', platform: 'android', name: 'Pixel 8', runtime: 'API 35' };
const PIXEL_HERE: DeviceReference = { platform: 'android', kind: 'simulator', name: 'Pixel 8', runtime: 'API 35' };
const PIXEL_INSIDE: DeviceReference = { ...PIXEL_HERE, inside: { environment: 'dev' } };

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

    test('lists the devices inside beside the machine, marked with their environment and project and by ids that never equal a device of the machine', async () => {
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
            inside: { environment: 'dev', title: 'Dev box', projects: [INSIDE_PROJECT] }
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
        const judged: string[] = [];
        const manager = new DeviceManager(
            [],
            undefined,
            new DeviceFiles(
                { refuse: async (path) => void judged.push(path), copy: () => Promise.reject(new Error('a device inside reads the file itself')) },
                { devicePrefix: 'ruimte-device-file-', hold: () => () => undefined }
            ),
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

        expect(adb).toContainEqual(['-s', 'emulator-5554', 'install', '-r', `${SHOWN}/build/app-debug.apk`]);
        // Every adb ran on the login PATH inside, in the project's folder there.
        expect(fs.ran.filter((call) => call.argv[5] === ADB).every((call) => call.options.cwd === SHOWN && call.argv[4] === LOGIN_PATH)).toBe(true);
        expect(reads).toEqual([]);
        // The rule of the machine counts for the file as it goes by here.
        expect(judged).toEqual([`${FOLDER}/build/app-debug.apk`]);
    });

    test('refuses a path its environment does not show, and one only the machine could take from the machine', async () => {
        const { fs, adb } = sdkInside(TOOLS_FOUND);
        const machine = new RecordingBackend(PIXEL);
        const manager = managerOf(
            insideDevices(() => [placeOn(fs)]),
            [machine]
        );
        const devices = await manager.list();
        const insideOne = devices.find((device) => device.inside !== undefined)!;
        const only = insideOnlyFrom(projectKey(INSIDE_PROJECT), ['workspaces', 'atlas.worktrees', 'fix', 'app.apk'])!;

        expect(await install(manager, insideOne, '/etc/secret.apk')).toBe('device-path-refused');
        expect(await install(manager, insideOne, `${SHOWN}/build/app-debug.apk`)).toBe('device-path-refused');
        expect(await install(manager, insideOne, only)).toBe('installed');
        expect(adb.filter((call) => call.includes('install')).map((call) => call.at(-1))).toEqual(['/workspaces/atlas.worktrees/fix/app.apk']);

        // A device of the machine has no such file, which it is told rather than that the file is gone.
        expect(await install(manager, PIXEL, only)).toBe('device-path-refused');
        expect(machine.actions).toEqual([]);
    });

    test('adds media by their paths inside', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const inner = new RecordingBackend(PIXEL);
        const backend = insideBackend(inner, placeOn(fs), { input: true, keeps: () => true });
        const [device] = await backend.list();

        await backend.action!(
            device!.deviceId,
            {
                action: 'addMedia',
                paths: [`${FOLDER}/a.png`, `${FOLDER}/b.png`],
                backendId: device!.backendId,
                platform: 'android',
                deviceId: device!.deviceId
            },
            null,
            NOTHING_KEPT
        );

        expect(inner.actions).toMatchObject([{ action: 'addMedia', paths: [`${SHOWN}/a.png`, `${SHOWN}/b.png`] }]);
    });

    test('an environment without an SDK has no devices, and the machine keeps its own', async () => {
        const { fs } = sdkInside('avd-home=/root/.android/avd\n');
        const inside = insideDevices(() => [placeOn(fs)]);
        const manager = managerOf(inside, [new RecordingBackend()]);

        expect((await manager.list()).map((device) => [device.deviceId, device.inside])).toEqual([[SIMULATOR.deviceId, undefined]]);
    });

    test('an environment that is no longer ready takes its devices with it, and one ready anew is looked in again', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let places = [placeOn(fs)];
        const inside = insideDevices(() => places);

        expect((await inside.survey()).devices).toHaveLength(1);
        places = [];
        expect(await inside.survey()).toEqual({ devices: [], unavailable: [], answered: false });
        places = [placeOn(fs)];
        await inside.survey();
        inside.forget(INSIDE_PROJECT);
        await inside.survey();
        expect(looks(fs)).toBe(3);
    });

    test('two projects in one place share its devices, which are looked for and listed once', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const works = { atlas: workOn(fs), borealis: workOn(fs, 'borealis', '/home/dev/borealis', '/workspaces/borealis') };
        fs.seed({ '/workspaces/borealis/app.apk': 'APK' });
        let open: Array<keyof typeof works> = ['atlas'];
        const place = placeOn(fs, {
            projects: () => open,
            work: () => works[open[0]!],
            toInside: (path) =>
                pathInside(
                    open.map((projectId) => works[projectId]),
                    path,
                    'Dev box',
                    async () => undefined
                )
        });
        const manager = managerOf(insideDevices(() => [place]));
        const [device] = await manager.list();
        expect(await install(manager, device!, '/home/dev/borealis/app.apk')).toBe('device-path-refused');
        expect(await manager.listFor('borealis')).toEqual([]);

        open = ['atlas', 'borealis'];
        expect(await install(manager, device!, '/home/dev/borealis/app.apk')).toBe('installed');
        expect((await manager.list()).map(({ deviceId, inside }) => [deviceId, inside?.projects])).toEqual([[device!.deviceId, ['atlas', 'borealis']]]);
        expect((await manager.listFor('borealis')).map(({ deviceId }) => deviceId)).toEqual([device!.deviceId]);

        open = ['borealis'];
        expect(await install(manager, device!, `${FOLDER}/build/app-debug.apk`)).toBe('device-path-refused');
        expect(await install(manager, device!, '/home/dev/borealis/app.apk')).toBe('installed');
        expect(fs.ran.at(-1)!.options.cwd).toBe('/workspaces/borealis');
        expect(looks(fs)).toBe(1);
    });

    test('what happens to the environment of any project of a place ends what was found in it', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let open = ['atlas'];
        const inside = insideDevices(() => [placeOn(fs, { projects: () => open })]);
        await inside.survey();
        open = ['atlas', 'borealis'];
        await inside.survey();

        inside.forget('cascade');
        await inside.survey();
        expect(looks(fs)).toBe(1);
        inside.forget('borealis');
        await inside.survey();
        expect(looks(fs)).toBe(2);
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

describe('an environment that does not answer', () => {
    test('a look that failed says why, holds up nothing and is taken again after a pause', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let failing = true;
        const place = spawningOn(fs, async (own, argv, options) => {
            const ran = await own(argv, options);
            if (failing) {
                throw new Error('the guest did not answer in time');
            }
            return ran;
        });
        let now = 0;
        const manager = managerOf(
            insideDevices(() => [place], { now: () => now }),
            [new RecordingBackend()]
        );

        const survey = await manager.survey();
        expect(survey.devices.map((device) => device.deviceId)).toEqual([SIMULATOR.deviceId]);
        expect(survey.unavailable.map((entry) => entry.message)).toEqual(['Dev box: the guest did not answer in time']);
        expect(survey.unavailable[0]?.inside).toEqual({ environment: 'dev', title: 'Dev box', projects: [INSIDE_PROJECT] });

        failing = false;
        await manager.survey();
        expect(looks(fs)).toBe(1);
        now = LOOK_AGAIN_MS;
        expect(await manager.list()).toHaveLength(2);
        expect(looks(fs)).toBe(2);
    });

    test('a slow one is reported once the wait is over, at once from then on, and lists again when it answered', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
        const place = spawningOn(fs, async (own, argv, options) => {
            await answered;
            return own(argv, options);
        });
        const timers = new ManualTimers();
        const manager = managerOf(
            insideDevices(() => [place], { timers }),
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

describe('the devices an agent is told of', () => {
    test('are none while a look in its own environment failed, never those of the machine as all there are', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const place = spawningOn(fs, () => Promise.reject(new Error('the guest is busy')));
        const manager = managerOf(
            insideDevices(() => [place]),
            [new RecordingBackend()]
        );

        await expect(manager.listFor(INSIDE_PROJECT)).rejects.toMatchObject({
            code: 'device-environment-unavailable',
            message: 'Dev box: the guest is busy'
        });
        expect(await manager.listFor('borealis')).toHaveLength(1);
    });

    test('are none while its own environment answers late, which holds no other project up', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const place = spawningOn(fs, () => new Promise<never>(() => undefined));
        const timers = new ManualTimers();
        const manager = managerOf(
            insideDevices(() => [place], { timers }),
            [new RecordingBackend()]
        );

        expect(await manager.listFor('borealis')).toHaveLength(1);
        const listed = manager.listFor(INSIDE_PROJECT);
        timers.advance(SURVEY_LIMIT_MS);
        await expect(listed).rejects.toMatchObject({ code: 'device-environment-unavailable', message: 'Dev box: its devices did not answer in time' });
    });

    test('are its own first, while a client from before environments finds the one of the machine first', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const manager = managerOf(
            insideDevices(() => [placeOn(fs)]),
            [new RecordingBackend(PIXEL)]
        );

        expect((await manager.list()).map((device) => device.inside?.environment)).toEqual([undefined, 'dev']);
        expect((await manager.listFor(INSIDE_PROJECT)).map((device) => device.inside?.environment)).toEqual(['dev', undefined]);
    });

    test('that went with their environment are refused with that as the reason', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let places = [placeOn(fs)];
        const manager = managerOf(insideDevices(() => places));
        const [device] = await manager.list();
        places = [];

        await expect(manager.detail(device!.backendId, 'android', device!.deviceId)).rejects.toMatchObject({ code: 'device-environment-unavailable' });
        await expect(manager.detail('android', 'android', 'Pixel_8')).rejects.toMatchObject({ code: 'platform-unavailable' });
    });
});

describe('which device a reference points at', () => {
    test('a device of the machine and one inside with the same name never stand in for each other', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const manager = managerOf(
            insideDevices(() => [placeOn(fs)]),
            [new RecordingBackend(PIXEL)]
        );

        expect((await manager.find(PIXEL_HERE, INSIDE_PROJECT))?.inside).toBeUndefined();
        // A lookup on the machine asks no environment at all.
        expect(looks(fs)).toBe(0);
        expect((await manager.find(PIXEL_INSIDE, INSIDE_PROJECT))?.inside?.environment).toBe('dev');
        // Another project may have an environment of the same kind, whose device this is not.
        expect(await manager.find(PIXEL_INSIDE, 'borealis')).toBeNull();
        expect(await manager.find({ ...PIXEL_INSIDE, inside: { environment: 'other' } }, INSIDE_PROJECT)).toBeNull();
        expect(await manager.find(PIXEL_INSIDE, null)).toBeNull();
    });

    test('while the environment of a project is not ready it fails with the reason instead of finding the devices of the machine', async () => {
        const manager = managerOf(
            insideDevices(() => [], { refusal: (projectId) => (projectId === INSIDE_PROJECT ? 'Dev box is stopped' : null) }),
            [new RecordingBackend(PIXEL)]
        );

        await expect(manager.find(PIXEL_INSIDE, INSIDE_PROJECT)).rejects.toMatchObject({
            code: 'device-environment-unavailable',
            message: 'Dev box is stopped'
        });
        await expect(manager.listFor(INSIDE_PROJECT)).rejects.toMatchObject({ code: 'device-environment-unavailable', message: 'Dev box is stopped' });
        expect((await manager.listFor('borealis')).map((device) => device.deviceId)).toEqual([PIXEL.deviceId]);
    });

    test('an environment that goes while its devices are listed fails with the reason, and not with the devices of the machine alone', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let open = true;
        const place = spawningOn(fs, async (own, argv, options) => {
            if (argv.at(-1) !== DEVICE_TOOLS_SCRIPT && argv.includes('devices')) {
                open = false;
                throw new Error('the way inside broke');
            }

            return await own(argv, options);
        });
        const inside = insideDevices(() => (open ? [{ ...place, projects: () => (open ? [INSIDE_PROJECT] : []) }] : []), {
            refusal: () => (open ? null : 'Dev box is stopped')
        });
        const listed = managerOf(inside, [new RecordingBackend(PIXEL)]).listFor(INSIDE_PROJECT);

        await expect(listed).rejects.toMatchObject({ code: 'device-environment-unavailable', message: 'Dev box is stopped' });
    });

    test('a manager without environments finds nothing inside', async () => {
        const manager = new DeviceManager([new RecordingBackend(PIXEL)], undefined, undefined, NOTHING_INSIDE);

        expect(await manager.find(PIXEL_INSIDE, INSIDE_PROJECT)).toBeNull();
    });
});

describe('an environment that got ready anew', () => {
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
        inside.forget(INSIDE_PROJECT);
        const asked = old.ran.length;
        await expect(manager.input(device!.backendId, device!.deviceId, 'agent', { kind: 'button', button: 'back' })).rejects.toMatchObject({
            code: 'device-not-open'
        });
        await press();

        expect(old.ran).toHaveLength(asked);
        expect(anew.ran.at(-1)!.argv.at(-1)).toBe('input keyevent 4');
    });
});

describe('what an environment does not answer', () => {
    test('is no list without emulators: the AVDs that could not be read are told with the reason', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const failures: Array<SpawnResult | Error> = [new ProjectFsError('timeout', 'too slow'), { ...result('', 1), stderr: 'Permission denied' }];
        const place = spawningOn(fs, async (own, argv, options) => {
            const failure = argv[2]!.startsWith('for ini in') ? failures.shift() : undefined;
            if (failure instanceof Error) {
                throw failure;
            }
            return failure ?? (await own(argv, options));
        });
        const inside = insideDevices(() => [place]);

        expect(await inside.survey()).toMatchObject({ devices: [], unavailable: [{ platform: 'android', message: 'Dev box: too slow' }] });
        expect(await inside.survey()).toMatchObject({ devices: [], unavailable: [{ platform: 'android', message: 'Dev box: Permission denied' }] });
        expect((await inside.survey()).devices).toHaveLength(1);
    });
});

describe('a link in what a device inside is handed', () => {
    test('is judged by where it leads there: never to what the machine keeps for itself or past what is shared', async () => {
        const { fs, adb } = sdkInside(TOOLS_FOUND);
        fs.seed({ [`${SHOWN}/own/state.apk`]: 'STATE' })
            .link(`${SHOWN}/state.apk`, `${SHOWN}/own/state.apk`)
            .link(`${SHOWN}/good.apk`, `${SHOWN}/build/app-debug.apk`)
            .link(`${SHOWN}/hidden.apk`, '/root/hidden.apk');
        fs.seed({ '/root/hidden.apk': 'KEY' }).refuse('/root/hidden.apk', 'outside-root');
        fs.refuse(`${SHOWN}/slow.apk`, 'timeout');
        const work = workOn(fs);
        const refuse = async (path: string): Promise<void> => {
            if (path.startsWith(`${FOLDER}/own/`)) {
                throw new DeviceError('device-path-refused', 'That is what this machine keeps for itself');
            }
        };
        const place = placeOn(fs, { work: () => work, toInside: (path) => pathInside([work], path, 'Dev box', refuse) });
        const manager = managerOf(insideDevices(() => [place]));
        const [device] = await manager.list();

        expect(await install(manager, device!, `${FOLDER}/state.apk`)).toBe('device-path-refused');
        expect(await install(manager, device!, `${FOLDER}/hidden.apk`)).toBe('device-path-refused');
        expect(await install(manager, device!, `${FOLDER}/slow.apk`)).toBe('timeout');
        expect(adb.filter((line) => line.includes('install'))).toEqual([]);
        expect(await install(manager, device!, `${FOLDER}/good.apk`)).toBe('installed');
    });
});

describe('an emulator started inside', () => {
    test('that is still running when a look at it ends is looked at again, until it stopped', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const rounds = ['', '', 'ended\nFATAL | no space left\n'];
        const place = spawningOn(fs, async (_own, argv) => result(argv[2]!.includes('echo $!') ? '4242\n' : rounds.shift()!));

        const emulator = emulatorInside(place)(EMULATOR, ['-avd', 'Pixel_8'], 'Pixel_8');

        expect(await emulator.exited).toBe(1);
        expect(emulator.output()).toContain('no space left');
        expect(rounds).toEqual([]);
    });

    /* An emulator there whose rounds answer in turn. */
    function watched(rounds: Array<SpawnResult | Error>) {
        const { fs } = sdkInside(TOOLS_FOUND);
        const timers = new ManualTimers();
        const place = spawningOn(fs, async (_own, argv) => {
            if (argv[2]!.includes('echo $!')) {
                return result('4242\n');
            }
            const round = rounds.shift()!;
            if (round instanceof Error) {
                throw round;
            }
            return round;
        });

        return { timers, emulator: emulatorInside(place, timers)(EMULATOR, ['-avd', 'Pixel_8'], 'Pixel_8') };
    }

    test('is not told to have stopped by a look that failed, which is taken again after a pause', async () => {
        const failed = new ProjectFsError('timeout', 'too slow');
        const rounds = [...Array.from({ length: WATCH_TRIES - 1 }, () => failed), result(''), failed, result('ended\nFATAL | no space left\n')];
        const { timers, emulator } = watched(rounds);

        for (let pause = 0; pause < WATCH_TRIES; pause += 1) {
            await nextTurn();
            expect(timers.waitingFor(WATCH_AGAIN_MS)).toBe(1);
            timers.advance(WATCH_AGAIN_MS);
        }

        expect(await emulator.exited).toBe(1);
        expect(emulator.output()).toContain('no space left');
    });

    test('counts as gone with the reason once no look at it works any more', async () => {
        const { timers, emulator } = watched(Array.from({ length: WATCH_TRIES }, () => new ProjectFsError('ended', 'the environment ended')));

        for (let pause = 1; pause < WATCH_TRIES; pause += 1) {
            await nextTurn();
            timers.advance(WATCH_AGAIN_MS);
        }

        expect(await emulator.exited).toBe(1);
        expect(emulator.output()).toContain('the environment ended');
    });

    test('is looked at no longer once whoever started it let go', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        let looksAtIt = 0;
        const { promise: looked, resolve: look } = Promise.withResolvers<void>();
        const place = spawningOn(fs, async (_own, argv) => {
            if (argv[2]!.includes('echo $!')) {
                return result('4242\n');
            }
            looksAtIt += 1;
            await looked;
            return result('');
        });

        const emulator = emulatorInside(place)(EMULATOR, ['-avd', 'Pixel_8'], 'Pixel_8');
        await nextTurn();
        emulator.release();
        look();
        await nextTurn();

        expect(looksAtIt).toBe(1);
    });
});

describe('text an agent types on a device inside', () => {
    test('is on no command line there', async () => {
        const { fs } = sdkInside(TOOLS_FOUND);
        const manager = managerOf(insideDevices(() => [placeOn(fs)]));
        const [device] = await manager.list();
        const { backendId, deviceId } = device!;

        await manager.hold(backendId, 'android', deviceId, 'agent');
        await manager.paste(backendId, deviceId, 'agent', 'hunter2');

        expect(fs.ran.filter(({ argv }) => argv.join(' ').includes('hunter2'))).toEqual([]);
        expect(fs.ran.at(-1)?.options.stdin).toBe('hunter2\n');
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
