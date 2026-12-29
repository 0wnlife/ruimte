import type { ProjectFs } from '../disk/project-fs.ts';
import { addressesOf } from './probe.ts';

// Short, since the runner asks again every `PROBE_INTERVAL_MS` until the service answers.
const PROBE_INSIDE_TIMEOUT_MS = 2_000;

/*
 * Connects once to `$0:$1` with the JavaScript runtime the file guest already needs, and says by its exit code whether
 * anything answered. The host and the port go as arguments, never in the script, and behind `--`: the host comes from
 * a project file, and one that starts with a dash would otherwise be an option of the runtime, such as `--eval`.
 */
const PROBE_SCRIPT = [
    'for bin in node bun; do',
    'if command -v "$bin" >/dev/null 2>&1; then',
    `exec "$bin" -e 'const socket = require("net").connect(Number(process.argv.at(-1)), process.argv.at(-2)); socket.on("connect", () => process.exit(0)); socket.on("error", () => process.exit(1)); setTimeout(() => process.exit(1), 1000);' -- "$0" "$1";`,
    'fi;',
    'done;',
    'exit 1'
].join(' ');

/*
 * Whether a service of a project inside an environment answers there: it listens on the environment's own loopback,
 * which the machine's does not reach. Asked through the instance's file guest, which runs it without a new exec.
 */
export async function probeInside(fs: ProjectFs, cwd: string, host: string, port: number): Promise<boolean> {
    for (const candidate of addressesOf(host)) {
        const result = await fs.spawn(['sh', '-c', PROBE_SCRIPT, candidate, String(port)], { cwd, timeoutMs: PROBE_INSIDE_TIMEOUT_MS }).catch(() => null);

        if (result?.code === 0) {
            return true;
        }
    }

    return false;
}
