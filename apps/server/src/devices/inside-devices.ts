import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { deviceTools, type DeviceAction, type DeviceInfo, type DeviceInside, type DeviceTool } from '@ruimte/contracts';
import type { ProjectFs, SpawnResult } from '../disk/project-fs.ts';
import { AdbShellSource } from './adb-shell-source.ts';
import type { AndroidSdk } from './android-sdk.ts';
import { AndroidBackend, avdInfoOf, type AvdInfo, type EmulatorProcess } from './android.ts';
import type { CommandResult } from './command.ts';
import { DeviceError } from './device-error.ts';
import { controlInside, InsideScrcpyServer } from './inside-control.ts';
import { IosSimulatorBackend } from './ios-simulator.ts';
import type { DeviceBackend } from './manager.ts';

/*
 * The devices of an instance of an environment a project lives in. A device SDK can be installed there (Android's
 * `adb` and `emulator`, or `xcrun simctl` on a Mac reached as an environment), so it is looked for on the login PATH
 * inside, the way the language servers of such a project are, and everything Ruimte asks of such a device runs there
 * through the instance's file guest: listing, starting, installing an app by its path inside, shots, input and the
 * tools beside them. Nothing is copied out of the project for it.
 */

/* An instance that is ready, as the devices reach it: one of its projects' folders to run in, and its file guest. */
export interface InsideDevicePlace {
    /* `<environment>/<instance>`, the `key` of its file system. */
    key: string;
    environment: string;
    instance: string;
    title: string;
    /* The PATH of a login shell there (`Placement.path`); empty keeps the guest's own. */
    loginPath: string;
    /* A folder there the guest runs a program in: the path of a project that lives there. */
    cwd: string;
    /* The folders there a device may take a file from: its projects' paths and their worktree roots. */
    roots: readonly string[];
    fs: ProjectFs;
}

/* What an instance has for devices, each found by name and checked by what it says it is. */
export interface InsideDeviceTools {
    android: AndroidSdk | null;
    simctl: boolean;
}

/*
 * Finds the device tooling inside, run with the login PATH there: adb from `ANDROID_HOME` or `ANDROID_SDK_ROOT`, else
 * the SDK the `adb` on PATH sits in, else `~/Android/Sdk`, as on the machine (`android-sdk.ts`); the emulator of that
 * SDK or on PATH; the AVD folder; and `xcrun simctl`. Each is reported with the first line it prints about itself.
 */
export const DEVICE_TOOLS_SCRIPT = `PATH=\${1:-$PATH}; export PATH
say() { printf '%s=%s\\n' "$1" "$2"; }
root=
for candidate in "$ANDROID_HOME" "$ANDROID_SDK_ROOT"; do
  if [ -n "$candidate" ] && [ -x "$candidate/platform-tools/adb" ]; then root=$candidate; break; fi
done
adb=$(command -v adb 2>/dev/null)
if [ -z "$root" ] && [ -n "$adb" ]; then
  real=$(readlink -f "$adb" 2>/dev/null || printf '%s' "$adb")
  candidate=$(dirname "$(dirname "$real")")
  if [ -x "$candidate/platform-tools/adb" ]; then root=$candidate; fi
fi
if [ -z "$root" ] && [ -x "$HOME/Android/Sdk/platform-tools/adb" ]; then root=$HOME/Android/Sdk; fi
if [ -n "$root" ]; then adb=$root/platform-tools/adb; fi
if [ -n "$adb" ]; then say adb "$adb"; say adb-version "$("$adb" version 2>/dev/null | head -n 1)"; fi
emulator=
if [ -n "$root" ] && [ -x "$root/emulator/emulator" ]; then emulator=$root/emulator/emulator; fi
if [ -z "$emulator" ]; then emulator=$(command -v emulator 2>/dev/null); fi
if [ -n "$emulator" ]; then say emulator "$emulator"; say emulator-version "$("$emulator" -version 2>/dev/null | grep -i -m 1 'emulator version')"; fi
say avd-home "\${ANDROID_AVD_HOME:-\${ANDROID_USER_HOME:-\${ANDROID_EMULATOR_HOME:-$HOME/.android}}/avd}"
if command -v xcrun >/dev/null 2>&1; then say simctl "$(xcrun simctl help 2>&1 | head -n 1)"; fi
`;

// What each tool prints about itself; a program by that name that says something else is not it.
const ADB_IDENTITY = /^Android Debug Bridge version \d+\.\d+/;
const EMULATOR_IDENTITY = /Android emulator version \d+/i;
const SIMCTL_IDENTITY = /usage: simctl/i;

export function parseDeviceTools(stdout: string): InsideDeviceTools {
    const values = new Map<string, string>();
    for (const line of stdout.split('\n')) {
        const at = line.indexOf('=');
        if (at > 0) {
            values.set(line.slice(0, at), line.slice(at + 1).trim());
        }
    }
    const adb = values.get('adb') ?? '';
    const emulator = values.get('emulator') ?? '';
    const avdHome = values.get('avd-home') ?? '';
    const android =
        adb.startsWith('/') && ADB_IDENTITY.test(values.get('adb-version') ?? '') && avdHome.startsWith('/')
            ? { adb, emulator: emulator.startsWith('/') && EMULATOR_IDENTITY.test(values.get('emulator-version') ?? '') ? emulator : null, avdHome }
            : null;
    return { android, simctl: SIMCTL_IDENTITY.test(values.get('simctl') ?? '') };
}

// A detection, a list and a shell are short; an install or a push of an app may take its time.
const BRIEF_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
// A shot of a large screen is more than the guest's short call carries, so it streams, cut on the machine past this.
const BYTES_MAX = 64 * 1024 * 1024;
// How long the start of an emulator is watched for a stop that says why, as long as its start waits on the machine.
const EMULATOR_WATCH_SECONDS = 20;

// A program by its name on the login PATH there.
const ON_PATH = 'PATH=${1:-$PATH}; export PATH; shift; exec "$@"';
// The same for bytes, which the guest's `run` streams with stderr mixed in; `timeout` ends it where the guest has no clock.
const BYTES_ON_PATH = `PATH=\${1:-$PATH}; export PATH; shift; if command -v timeout >/dev/null 2>&1; then exec timeout ${BRIEF_TIMEOUT_MS / 1000} "$@" 2>/dev/null; fi; exec "$@" 2>/dev/null`;

export function findDeviceTools(place: InsideDevicePlace): Promise<InsideDeviceTools> {
    return place.fs
        .spawn(['sh', '-c', DEVICE_TOOLS_SCRIPT, 'ruimte', place.loginPath], { cwd: place.cwd, timeoutMs: BRIEF_TIMEOUT_MS })
        .then((ran) => parseDeviceTools(Buffer.from(ran.stdout).toString('utf8')));
}

function spawnOnPath(place: InsideDevicePlace, argv: readonly string[], timeoutMs: number, stdin?: string): Promise<SpawnResult> {
    return place.fs.spawn(['sh', '-c', ON_PATH, 'ruimte', place.loginPath, ...argv], {
        cwd: place.cwd,
        timeoutMs,
        ...(stdin === undefined ? {} : { stdin })
    });
}

function textOf(ran: SpawnResult): CommandResult {
    return { exitCode: ran.code, stdout: Buffer.from(ran.stdout).toString('utf8'), stderr: ran.stderr };
}

/* adb there, by the path the detection found; a transfer gets longer than a shell. */
export function adbInside(place: InsideDevicePlace): (command: string, arguments_: string[]) => Promise<CommandResult> {
    return async (command, arguments_) => {
        const transfer = arguments_.some((argument) => argument === 'install' || argument === 'push' || argument === 'pull');
        return textOf(await spawnOnPath(place, [command, ...arguments_], transfer ? TRANSFER_TIMEOUT_MS : BRIEF_TIMEOUT_MS));
    };
}

/* A command whose output is bytes, such as a png, streamed by the guest and cut here. */
export function bytesInside(
    place: InsideDevicePlace
): (command: string, arguments_: string[]) => Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    return async (command, arguments_) => {
        const chunks: Uint8Array[] = [];
        let size = 0;
        const exitCode = await place.fs.run(['sh', '-c', BYTES_ON_PATH, 'ruimte', place.loginPath, command, ...arguments_], {
            cwd: place.cwd,
            onOutput: (chunk) => {
                size += chunk.byteLength;
                if (size <= BYTES_MAX) {
                    chunks.push(chunk);
                }
            }
        });
        if (size > BYTES_MAX) {
            return { exitCode: 1, stdout: new Uint8Array(), stderr: `${command} wrote more than ${BYTES_MAX} bytes` };
        }
        return { exitCode, stdout: new Uint8Array(Buffer.concat(chunks)), stderr: '' };
    };
}

/* Starts an emulator there in a session of its own with its output in a file inside, so it outlives the call that started it. */
const LAUNCH_SCRIPT = `PATH=\${1:-$PATH}; export PATH; log=$2; shift 2
if command -v setsid >/dev/null 2>&1; then setsid "$@" >"$log" 2>&1 </dev/null & else nohup "$@" >"$log" 2>&1 </dev/null & fi
echo $!`;

/* Waits a while for the emulator to stop and, if it did, prints what its file says; silent while it still runs. */
const WATCH_SCRIPT = `i=0
while kill -0 "$1" 2>/dev/null && [ $i -lt ${EMULATOR_WATCH_SECONDS} ]; do sleep 1; i=$((i+1)); done
if kill -0 "$1" 2>/dev/null; then exit 0; fi
echo ended; tail -c 4096 "$2" 2>/dev/null`;

export function emulatorInside(place: InsideDevicePlace): (emulator: string, arguments_: string[], avd: string) => EmulatorProcess {
    return (emulator, arguments_, avd) => {
        const log = `/tmp/ruimte-emulator-${avd.replace(/[^A-Za-z0-9_.-]/g, '_')}.log`;
        let output = '';
        const exited = new Promise<number>((resolve) => {
            void (async () => {
                try {
                    const started = await place.fs.spawn(['sh', '-c', LAUNCH_SCRIPT, 'ruimte', place.loginPath, log, emulator, ...arguments_], {
                        cwd: place.cwd,
                        timeoutMs: BRIEF_TIMEOUT_MS
                    });
                    const pid = Buffer.from(started.stdout).toString('utf8').trim();
                    if (started.code !== 0 || !/^\d+$/.test(pid)) {
                        output = started.stderr;
                        resolve(started.code === 0 ? 127 : started.code);
                        return;
                    }
                    const watched = await place.fs.spawn(['sh', '-c', WATCH_SCRIPT, 'ruimte', pid, log], {
                        cwd: place.cwd,
                        timeoutMs: (EMULATOR_WATCH_SECONDS + 10) * 1000
                    });
                    const text = Buffer.from(watched.stdout).toString('utf8');
                    if (text.startsWith('ended')) {
                        output = text.slice('ended'.length);
                        resolve(1);
                    }
                    // Still running after the watch: it started, and its exit is the shutdown's to see.
                } catch (error) {
                    output = error instanceof Error ? error.message : String(error);
                    resolve(127);
                }
            })();
        });
        return { exited, output: () => output };
    };
}

/* Each AVD's pointer file and its config, as one listing there: the guest's jail holds only the projects' folders. */
const AVDS_SCRIPT = `for ini in "$1"/*.ini; do
  [ -f "$ini" ] || continue
  name=$(basename "$ini" .ini)
  printf '@@avd %s\\n' "$name"
  cat "$ini"
  folder=$(sed -n 's/^path=//p' "$ini" | head -n 1)
  case "$folder" in /*) ;; *) folder="$1/$name.avd";; esac
  printf '\\n@@config\\n'
  cat "$folder/config.ini" 2>/dev/null
  printf '\\n'
done`;

export function parseAvds(text: string): AvdInfo[] {
    return text
        .split(/^@@avd /m)
        .slice(1)
        .flatMap((part) => {
            const newline = part.indexOf('\n');
            const name = (newline < 0 ? part : part.slice(0, newline)).trim();
            if (name === '') {
                return [];
            }
            const [pointer = '', config = ''] = part.slice(newline + 1).split(/^@@config$/m);
            return [avdInfoOf(name, pointer, config)];
        });
}

export function avdsInside(place: InsideDevicePlace): (avdHome: string) => Promise<AvdInfo[]> {
    return async (avdHome) => {
        const ran = await place.fs.spawn(['sh', '-c', AVDS_SCRIPT, 'ruimte', avdHome], { cwd: place.cwd, timeoutMs: BRIEF_TIMEOUT_MS }).catch(() => null);
        return ran === null || ran.code !== 0 ? [] : parseAvds(Buffer.from(ran.stdout).toString('utf8'));
    };
}

/* A simulator's png through a file of its own there, since simctl writes a shot only to a file. */
const SIMULATOR_SHOT_SCRIPT = `PATH=\${1:-$PATH}; export PATH
file=$(mktemp "\${TMPDIR:-/tmp}/ruimte-shot.XXXXXX") || exit 1
xcrun simctl io "$2" screenshot --type=png "$file" >/dev/null 2>&1; status=$?
if [ $status -eq 0 ]; then cat "$file"; fi
rm -f "$file"; exit $status`;

/*
 * What reaches a device inside: everything through its SDK there. A live picture, a recording and the camera need a
 * socket held open to the machine's loopback or its files, so a device inside has none of them; its shots and its
 * elements are what an agent sees. The clipboard goes through a burst of the screen server (`inside-control.ts`), so
 * it is there only where that server is beside Ruimte.
 */
const NOT_INSIDE: ReadonlySet<DeviceTool> = new Set(['record', 'camera']);
const NEEDS_SERVER: ReadonlySet<DeviceTool> = new Set(['clipboard']);
/* A simulator's helper runs on the Mac it belongs to, so inside only what `simctl` does alone. */
const SIMULATOR_INSIDE: ReadonlySet<DeviceTool> = new Set([
    'openUrl',
    'launchApp',
    'terminateApp',
    'appearance',
    'textSize',
    'location',
    'clearLocation',
    'permissions',
    'push',
    'capture',
    'statusBar',
    'installApp',
    'addMedia'
]);

/* A short tag of an instance, so its backend and device ids never equal the machine's or another instance's. */
export function insideTag(key: string): string {
    return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/* The backend id a backend of an instance has: the inner one's, marked with the instance. */
export function insideBackendId(innerId: string, key: string): string {
    return `${innerId}-inside-${insideTag(key)}`;
}

/*
 * A backend of the machine's kind running against an instance: the same backend, its runners those inside, its ids
 * namespaced with the instance (`inside-<tag>:<id>`), each device marked with the instance it lives in, and the tools
 * that need the machine left out. A path it is handed is a path inside, judged against the instance's project folders.
 */
export function insideBackend(
    inner: DeviceBackend,
    place: InsideDevicePlace,
    options: { screenshot?: (deviceId: string) => Promise<Uint8Array>; tools?: ReadonlySet<DeviceTool>; server?: boolean } = {}
): DeviceBackend {
    const id = insideBackendId(inner.id, place.key);
    const prefix = `inside-${insideTag(place.key)}:`;
    const inside: DeviceInside = { environment: place.environment, instance: place.instance, title: place.title };
    const own = (deviceId: string): string => {
        if (!deviceId.startsWith(prefix)) {
            throw new DeviceError('device-not-found', `The device is not one of ${place.title}`);
        }
        return deviceId.slice(prefix.length);
    };
    const marked = (device: DeviceInfo): DeviceInfo => {
        const tools = deviceTools(device).filter(
            (tool) => !NOT_INSIDE.has(tool) && (options.server === true || !NEEDS_SERVER.has(tool)) && (options.tools === undefined || options.tools.has(tool))
        );
        return {
            ...device,
            deviceId: `${prefix}${device.deviceId}`,
            backendId: id,
            inside,
            capabilities: {
                ...device.capabilities,
                stream: false,
                input: device.capabilities.input && inner.createSource !== undefined && options.tools === undefined,
                tools
            }
        };
    };
    const screenshot = options.screenshot ?? inner.screenshot?.bind(inner);

    return {
        id,
        platform: inner.platform,
        ...(inner.kinds === undefined ? {} : { kinds: inner.kinds }),
        place: place.key,
        list: async () => (await inner.list()).map(marked),
        ...(inner.boot ? { boot: async (deviceId: string) => marked(await inner.boot!(own(deviceId))) } : {}),
        ...(inner.ready ? { ready: async (deviceId: string) => marked(await inner.ready!(own(deviceId))) } : {}),
        ...(inner.shutdown ? { shutdown: async (deviceId: string) => marked(await inner.shutdown!(own(deviceId))) } : {}),
        ...(inner.detail ? { detail: (deviceId: string) => inner.detail!(own(deviceId)) } : {}),
        ...(inner.action
            ? {
                  action: (deviceId: string, action: DeviceAction, session) =>
                      inner.action!(own(deviceId), { ...action, backendId: inner.id, deviceId: own(deviceId) } as DeviceAction, session)
              }
            : {}),
        ...(inner.createSource && options.tools === undefined ? { createSource: (deviceId: string) => inner.createSource!(own(deviceId)) } : {}),
        ...(screenshot ? { screenshot: (deviceId: string) => screenshot(own(deviceId)) } : {}),
        ...(inner.type && options.tools === undefined
            ? { type: (deviceId: string, text: string, keyboard) => inner.type!(own(deviceId), text, keyboard) }
            : {}),
        ...(inner.tree ? { tree: (deviceId: string) => inner.tree!(own(deviceId)) } : {}),
        ...(inner.closeTree ? { closeTree: (deviceId: string) => inner.closeTree!(deviceId.startsWith(prefix) ? own(deviceId) : deviceId) } : {}),
        ...(inner.power ? { power: (deviceId: string) => inner.power!(own(deviceId)) } : {}),
        ...(inner.closeAll ? { closeAll: () => inner.closeAll!() } : {}),
        refusePath: (path) => refuseOutsideRoots(place, path)
    };
}

/* A path a device inside reads lies, past every link, in a folder of a project that lives in its instance. */
async function refuseOutsideRoots(place: InsideDevicePlace, path: string): Promise<void> {
    if (!posix.isAbsolute(path)) {
        throw new Error(`${path} is not a path inside ${place.title}: name it from the root`);
    }
    const real = await place.fs.realpath(path).catch(() => {
        throw new Error(`${path} does not exist inside ${place.title}`);
    });
    const roots = await Promise.all(place.roots.map((root) => place.fs.realpath(root).catch(() => root)));
    const within = [...place.roots, ...roots].some((root) => {
        const relative = posix.relative(root, real);
        return relative === '' || (!relative.startsWith('..') && !posix.isAbsolute(relative));
    });
    if (!within) {
        throw new Error(`${path} lies outside the project folders inside ${place.title}, and a device there takes files only from them`);
    }
}

/*
 * The backends an instance's tooling gives: Android through its adb, and simulators through its simctl. `scrcpyServer`
 * is the bytes of the pinned screen server beside Ruimte, copied inside on first use, without which an Android device
 * there takes only what `input` in its shell does.
 */
export function backendsInside(place: InsideDevicePlace, tools: InsideDeviceTools, scrcpyServer: (() => Promise<Uint8Array>) | null = null): DeviceBackend[] {
    const backends: DeviceBackend[] = [];
    const sdk = tools.android;
    if (sdk !== null) {
        const run = adbInside(place);
        const server = scrcpyServer === null ? null : new InsideScrcpyServer(place, scrcpyServer);
        const android = new AndroidBackend({
            locate: () => sdk,
            run,
            runBytes: bytesInside(place),
            launch: emulatorInside(place),
            readAvds: avdsInside(place),
            createSource: (adb, serial) =>
                new AdbShellSource(
                    async (script) => {
                        const ran = await run(adb, ['-s', serial, 'shell', script]);
                        if (ran.exitCode !== 0) {
                            throw new DeviceError('adb-failed', ran.stderr.trim() || ran.stdout.trim() || 'adb failed');
                        }
                        return ran.stdout;
                    },
                    { control: server === null ? null : controlInside(place, server, adb, serial) }
                )
        });
        backends.push(insideBackend(android, place, { server: server !== null }));
    }
    if (tools.simctl) {
        const simulators = new IosSimulatorBackend(async (arguments_, stdin) =>
            textOf(await spawnOnPath(place, ['xcrun', 'simctl', ...arguments_], arguments_[0] === 'install' ? TRANSFER_TIMEOUT_MS : BRIEF_TIMEOUT_MS, stdin))
        );
        backends.push(
            insideBackend(simulators, place, {
                tools: SIMULATOR_INSIDE,
                screenshot: async (udid) => {
                    const shot = await bytesInside(place)('sh', ['-c', SIMULATOR_SHOT_SCRIPT, 'ruimte', place.loginPath, udid]);
                    if (shot.exitCode !== 0 || shot.stdout.byteLength === 0) {
                        throw new DeviceError('device-capture-failed', `simctl inside ${place.title} could not capture the simulator`);
                    }
                    return shot.stdout;
                }
            })
        );
    }
    return backends;
}

interface Found {
    fs: ProjectFs;
    backends: Promise<DeviceBackend[]>;
}

export interface InsideDevicesOptions {
    /* The instances that are ready now and have a project open on this machine; nothing here makes one ready. */
    places(): InsideDevicePlace[];
    find?: (place: InsideDevicePlace) => Promise<InsideDeviceTools>;
    build?: (place: InsideDevicePlace, tools: InsideDeviceTools) => DeviceBackend[];
    /* The path of the pinned screen server on the machine (`ScrcpyServerFile.path`), for the input only it gives a device inside. */
    scrcpyServer?: (() => Promise<string>) | null;
}

/*
 * The device backends of every ready instance, looked for once per instance and its file guest: on first device use
 * after it got ready, and again once it got ready anew (`forget`). An instance without tooling has none, and is not
 * asked again until then.
 */
export class InsideDevices {
    private readonly options: InsideDevicesOptions;
    private readonly found = new Map<string, Found>();

    constructor(options: InsideDevicesOptions) {
        this.options = options;
    }

    async backends(): Promise<DeviceBackend[]> {
        const places = this.options.places();
        const keys = new Set(places.map((place) => place.key));
        for (const key of [...this.found.keys()]) {
            if (!keys.has(key)) {
                this.forget(key);
            }
        }
        const lists = await Promise.all(places.map((place) => this.at(place)));
        return lists.flat();
    }

    /* The instance's readiness changed: its tooling is looked for again at the next use. */
    forget(key: string): void {
        const found = this.found.get(key);
        this.found.delete(key);
        void found?.backends.then((backends) => backends.forEach((backend) => backend.closeAll?.()));
    }

    private at(place: InsideDevicePlace): Promise<DeviceBackend[]> {
        const known = this.found.get(place.key);
        if (known !== undefined && known.fs === place.fs) {
            return known.backends;
        }
        const find = this.options.find ?? findDeviceTools;
        const serverPath = this.options.scrcpyServer ?? null;
        const serverBytes = serverPath === null ? null : async () => new Uint8Array(await Bun.file(await serverPath()).arrayBuffer());
        const build = this.options.build ?? ((at: InsideDevicePlace, tools: InsideDeviceTools) => backendsInside(at, tools, serverBytes));
        // A look that failed finds nothing there; the instance is asked again once it is ready anew.
        const backends = find(place).then(
            (tools) => build(place, tools),
            () => []
        );
        this.found.set(place.key, { fs: place.fs, backends });
        return backends;
    }
}
