import { errorText } from '../error-text.ts';
import { realTimers, type Timers } from '../timers.ts';
import { avdInfoOf, type AvdInfo, type EmulatorProcess } from './android.ts';
import { DeviceError } from './device-error.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { spawnInside } from './inside-runners.ts';

// How long one look at a running emulator lasts; the next one follows at once, so a stop is told within a second.
const WATCH_ROUND_SECONDS = 20;
// How many rounds may fail one after the other before the emulator counts as gone, and the pause between two of them.
export const WATCH_TRIES = 5;
export const WATCH_AGAIN_MS = 5_000;

/* Starts an emulator there in a session of its own with its output in a file inside, so it outlives the call that started it. */
const LAUNCH_SCRIPT = `PATH=\${1:-$PATH}; export PATH; log=$2; shift 2
if command -v setsid >/dev/null 2>&1; then setsid "$@" >"$log" 2>&1 </dev/null & else nohup "$@" >"$log" 2>&1 </dev/null & fi
echo $!`;

/* Waits a round for the emulator to stop and, if it did, prints what its file says; silent while it still runs. */
const WATCH_SCRIPT = `i=0
while kill -0 "$1" 2>/dev/null && [ $i -lt ${WATCH_ROUND_SECONDS} ]; do sleep 1; i=$((i+1)); done
if kill -0 "$1" 2>/dev/null; then exit 0; fi
echo ended; tail -c 4096 "$2" 2>/dev/null`;

/* An emulator there, watched by its pid round after round until it ends or whoever started it lets go. */
class InsideEmulator implements EmulatorProcess {
    readonly exited: Promise<number>;
    private readonly timers: Timers;
    private text = '';
    private released = false;

    constructor(place: InsideDevicePlace, command: readonly string[], log: string, timers: Timers) {
        this.timers = timers;
        this.exited = this.follow(place, command, log);
    }

    output(): string {
        return this.text;
    }

    release(): void {
        this.released = true;
    }

    private async follow(place: InsideDevicePlace, command: readonly string[], log: string): Promise<number> {
        try {
            const started = await spawnInside(place, LAUNCH_SCRIPT, [place.loginPath, log, ...command]);
            const pid = started.stdout.trim();
            if (started.exitCode !== 0 || !/^\d+$/.test(pid)) {
                this.text = started.stderr;
                return started.exitCode === 0 ? 127 : started.exitCode;
            }
            let failures = 0;
            while (!this.released) {
                const seen = await this.look(place, pid, log);
                if (seen === 'running') {
                    failures = 0;
                    continue;
                }
                if ('output' in seen) {
                    this.text = seen.output;
                    return 1;
                }
                failures += 1;
                if (failures === WATCH_TRIES) {
                    // One that still runs is in adb's list, which says so from here on; one that died would count as starting for good.
                    this.text = `Ruimte could not see whether the emulator still runs: ${seen.failed}`;
                    return 1;
                }
                await new Promise<void>((resolve) => void this.timers.set(resolve, WATCH_AGAIN_MS));
            }
        } catch (error) {
            this.text = errorText(error);
            return 127;
        }
        // Nobody waits for the end of one that was let go: adb tells when it is gone.
        return new Promise<number>(() => undefined);
    }

    /* What one round says of it. A round that failed says nothing, since an emulator in a session of its own runs on without it. */
    private async look(place: InsideDevicePlace, pid: string, log: string): Promise<'running' | { output: string } | { failed: string }> {
        try {
            const { exitCode, stdout, stderr } = await spawnInside(place, WATCH_SCRIPT, [pid, log], { timeoutMs: (WATCH_ROUND_SECONDS + 10) * 1000 });
            if (stdout.startsWith('ended')) {
                return { output: stdout.slice('ended'.length) };
            }
            return exitCode === 0 ? 'running' : { failed: stderr.trim() || `the look at it ended with ${exitCode}` };
        } catch (error) {
            return { failed: errorText(error) };
        }
    }
}

export function emulatorInside(
    place: InsideDevicePlace,
    timers: Timers = realTimers
): (emulator: string, arguments_: string[], avd: string) => EmulatorProcess {
    return (emulator, arguments_, avd) =>
        new InsideEmulator(place, [emulator, ...arguments_], `/tmp/ruimte-emulator-${avd.replace(/[^A-Za-z0-9_.-]/g, '_')}.log`, timers);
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

/* The AVDs there. A list that could not be read fails, since none would pass for an environment without emulators. */
export function avdsInside(place: InsideDevicePlace): (avdHome: string) => Promise<AvdInfo[]> {
    return async (avdHome) => {
        const ran = await spawnInside(place, AVDS_SCRIPT, [avdHome]);
        if (ran.exitCode !== 0) {
            throw new DeviceError('emulator-failed', ran.stderr.trim() || 'the emulators there could not be listed');
        }
        return parseAvds(ran.stdout);
    };
}
