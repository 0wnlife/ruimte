import { MACHINE_REACH, type PortReach } from '../disk/port-reach.ts';

// A server that binds 0.0.0.0, :: or only one of the two loopbacks answers on one of these.
const LOOPBACKS = ['127.0.0.1', '::1'];

// Short, since the runner asks again until the service answers.
const PROBE_TIMEOUT_MS = 1_000;

/* Whether a service answers where `reach` asks from; what cannot ask counts as no answer, since the runner asks again. */
export async function probeFrom(reach: PortReach, host: string, port: number): Promise<boolean> {
    const addresses = ['localhost', '0.0.0.0', '::', ...LOOPBACKS].includes(host) ? LOOPBACKS : [host];
    const answers = await Promise.all(addresses.map((address) => reach.connects(address, port, PROBE_TIMEOUT_MS).catch(() => false)));

    return answers.includes(true);
}

/* `probeFrom` on the machine. */
export function tcpProbe(host: string, port: number): Promise<boolean> {
    return probeFrom(MACHINE_REACH, host, port);
}
