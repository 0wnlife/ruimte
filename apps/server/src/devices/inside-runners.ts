import { ProjectFsError } from '../disk/fs-error.ts';
import type { SpawnResult } from '../disk/project-fs.ts';
import type { CommandResult } from './command.ts';
import { DeviceError } from './device-error.ts';
import type { InsideDevicePlace } from './inside-place.ts';

// A detection, a list and a shell are short; an install or a push of an app may take its time.
const BRIEF_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 10 * 60_000;
// A shot of a large screen is more than a short call carries.
const BYTES_MAX = 64 * 1024 * 1024;

// A program by its name on the login PATH there.
const ON_PATH = 'PATH=${1:-$PATH}; export PATH; shift; exec "$@"';

interface InsideRunOptions {
    timeoutMs?: number;
    stdin?: Uint8Array | string;
    /* How much it may print, for a program that prints more than text. */
    maxBytes?: number;
}

async function runScript(
    place: InsideDevicePlace,
    script: string,
    arguments_: readonly string[],
    { timeoutMs = BRIEF_TIMEOUT_MS, stdin, maxBytes }: InsideRunOptions
): Promise<SpawnResult> {
    const { fs, folder } = place.work();

    return fs.spawn(['sh', '-c', script, 'ruimte', ...arguments_], { cwd: folder, timeoutMs, stdin, maxBytes });
}

/* A script of Ruimte's own there, run by `sh` in a project's folder, its output as text. */
export async function spawnInside(
    place: InsideDevicePlace,
    script: string,
    arguments_: readonly string[],
    options: InsideRunOptions = {}
): Promise<CommandResult> {
    const ran = await runScript(place, script, arguments_, options);
    return { exitCode: ran.code, stdout: Buffer.from(ran.stdout).toString('utf8'), stderr: ran.stderr };
}

function spawnOnPath(place: InsideDevicePlace, argv: readonly string[], options: InsideRunOptions): Promise<CommandResult> {
    return spawnInside(place, ON_PATH, [place.loginPath, ...argv], options);
}

/* adb there, by the path the detection found; a transfer gets longer than a shell. `stdin` is for what no command line there may show. */
export function adbInside(place: InsideDevicePlace): (command: string, arguments_: string[], stdin?: string) => Promise<CommandResult> {
    return (command, arguments_, stdin) => {
        const transfer = arguments_.some((argument) => argument === 'install' || argument === 'push' || argument === 'pull');
        return spawnOnPath(place, [command, ...arguments_], { timeoutMs: transfer ? TRANSFER_TIMEOUT_MS : BRIEF_TIMEOUT_MS, stdin });
    };
}

export function simctlInside(place: InsideDevicePlace): (arguments_: string[], stdin?: string) => Promise<CommandResult> {
    return (arguments_, stdin) =>
        spawnOnPath(place, ['xcrun', 'simctl', ...arguments_], {
            timeoutMs: arguments_[0] === 'install' ? TRANSFER_TIMEOUT_MS : BRIEF_TIMEOUT_MS,
            stdin
        });
}

/* A command whose output is bytes, such as a png. */
export function bytesInside(
    place: InsideDevicePlace
): (command: string, arguments_: string[]) => Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    return async (command, arguments_) => {
        try {
            const { code, stdout, stderr } = await runScript(place, ON_PATH, [place.loginPath, command, ...arguments_], { maxBytes: BYTES_MAX });
            return { exitCode: code, stdout, stderr };
        } catch (error) {
            // It ran and printed too much, which is a failed command and not one that could not be started.
            if (error instanceof ProjectFsError && error.code === 'too-large') {
                return { exitCode: 1, stdout: new Uint8Array(), stderr: error.message };
            }
            throw error;
        }
    };
}

/* A simulator's png through a file of its own there, since simctl writes a shot only to a file. */
const SIMULATOR_SHOT_SCRIPT = `PATH=\${1:-$PATH}; export PATH
file=$(mktemp "\${TMPDIR:-/tmp}/ruimte-shot.XXXXXX") || exit 1
xcrun simctl io "$2" screenshot --type=png "$file" >/dev/null 2>&1; status=$?
if [ $status -eq 0 ]; then cat "$file"; fi
rm -f "$file"; exit $status`;

export function simulatorShotInside(place: InsideDevicePlace): (udid: string) => Promise<Uint8Array> {
    return async (udid) => {
        const shot = await bytesInside(place)('sh', ['-c', SIMULATOR_SHOT_SCRIPT, 'ruimte', place.loginPath, udid]);
        if (shot.exitCode !== 0 || shot.stdout.byteLength === 0) {
            throw new DeviceError('device-capture-failed', `simctl inside ${place.title} could not capture the simulator`);
        }
        return shot.stdout;
    };
}
