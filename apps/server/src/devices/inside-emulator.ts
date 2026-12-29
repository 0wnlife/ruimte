import { ProjectFsError } from '../disk/fs-error.ts';
import { errorText } from '../error-text.ts';
import { avdInfoOf, type AvdInfo, type EmulatorProcess } from './android.ts';
import { DeviceError } from './device-error.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { spawnInside } from './inside-runners.ts';

// How long one look at a running emulator lasts; the next one follows at once, so a stop is told within a second.
const WATCH_ROUND_SECONDS = 20;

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
    private text = '';
    private released = false;

    constructor(place: InsideDevicePlace, command: readonly string[], log: string) {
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
            while (!this.released) {
                const seen = await this.look(place, pid, log);
                if (seen === 'unknown') {
                    break;
                }
                if (seen !== 'running') {
                    this.text = seen.output;
                    return 1;
                }
            }
        } catch (error) {
            this.text = errorText(error);
            return 127;
        }
        // Nobody waits for the end of one that was let go or can no longer be looked at: adb tells when it is gone.
        return new Promise<number>(() => undefined);
    }

    /* What one round says of it. A round that failed says nothing, since an emulator in a session of its own runs on without it. */
    private async look(place: InsideDevicePlace, pid: string, log: string): Promise<'running' | 'unknown' | { output: string }> {
        try {
            const { exitCode, stdout } = await spawnInside(place, WATCH_SCRIPT, [pid, log], { timeoutMs: (WATCH_ROUND_SECONDS + 10) * 1000 });
            if (stdout.startsWith('ended')) {
                return { output: stdout.slice('ended'.length) };
            }
            return exitCode === 0 ? 'running' : 'unknown';
        } catch (error) {
            // A busy environment is asked again; the wait for its answer is the pause between two rounds.
            return error instanceof ProjectFsError && error.code === 'timeout' ? 'running' : 'unknown';
        }
    }
}

export function emulatorInside(place: InsideDevicePlace): (emulator: string, arguments_: string[], avd: string) => EmulatorProcess {
    return (emulator, arguments_, avd) =>
        new InsideEmulator(place, [emulator, ...arguments_], `/tmp/ruimte-emulator-${avd.replace(/[^A-Za-z0-9_.-]/g, '_')}.log`);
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
