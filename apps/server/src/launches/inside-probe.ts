import type { ProjectFs } from '../disk/project-fs.ts';

// Short, since the runner asks again every `PROBE_INTERVAL_MS` until the service answers.
const PROBE_INSIDE_TIMEOUT_MS = 2_000;

/*
 * Connects once to `$0:$1` with the JavaScript runtime the file guest already needs, and says by its exit code whether
 * anything answered. The host and the port go as arguments, never in the script.
 */
const PROBE_SCRIPT = [
    'for bin in node bun; do',
    'if command -v "$bin" >/dev/null 2>&1; then',
    `exec "$bin" -e 'const socket = require("net").connect(Number(process.argv.at(-1)), process.argv.at(-2)); socket.on("connect", () => process.exit(0)); socket.on("error", () => process.exit(1)); setTimeout(() => process.exit(1), 1000);' "$0" "$1";`,
    'fi;',
    'done;',
    'exit 1'
].join(' ');

// A server that binds 0.0.0.0 or only one of the two loopbacks answers on one of these.
const LOOPBACKS = ['127.0.0.1', '::1'];

/*
 * Whether a service of a project inside an environment answers there: it listens on the environment's own loopback,
 * which the machine's does not reach. Asked through the instance's file guest, which runs it without a new exec.
 */
export async function probeInside(fs: ProjectFs, cwd: string, host: string, port: number): Promise<boolean> {
    const hosts = ['localhost', '0.0.0.0', '127.0.0.1', '::1', '[::1]'].includes(host) ? LOOPBACKS : [host];

    for (const candidate of hosts) {
        const result = await fs.spawn(['sh', '-c', PROBE_SCRIPT, candidate, String(port)], { cwd, timeoutMs: PROBE_INSIDE_TIMEOUT_MS }).catch(() => null);

        if (result?.code === 0) {
            return true;
        }
    }

    return false;
}
