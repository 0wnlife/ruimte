import { hostFs } from '../disk/host-fs.ts';
import type { ProjectFs } from '../disk/project-fs.ts';

// A server that binds 0.0.0.0, :: or only one of the two loopbacks answers on one of these.
const LOOPBACKS = ['127.0.0.1', '::1'];

// Short, since the runner asks again every `PROBE_INTERVAL_MS` until the service answers.
const PROBE_TIMEOUT_MS = 1_000;

/*
 * Whether a service answers where `fs` is: one inside an environment listens on the loopback there, which the machine's
 * does not reach. An environment that is gone answers nothing, like a service that is.
 */
export async function probeFrom(fs: Pick<ProjectFs, 'connect'>, host: string, port: number): Promise<boolean> {
    const addresses = ['localhost', '0.0.0.0', '::', ...LOOPBACKS].includes(host) ? LOOPBACKS : [host];
    const answers = await Promise.all(addresses.map((address) => fs.connect(address, port, { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => false)));

    return answers.includes(true);
}

/* `probeFrom` on the machine. */
export function tcpProbe(host: string, port: number): Promise<boolean> {
    return probeFrom(hostFs, host, port);
}
