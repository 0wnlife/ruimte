import { connect } from 'node:net';

// A server that binds 0.0.0.0, :: or only one of the two loopbacks answers on one of these.
const LOOPBACKS = ['127.0.0.1', '::1'];

/* The addresses to try for the host of a launch's URL, on the machine and inside an environment alike. */
export function addressesOf(host: string): string[] {
    return ['localhost', '0.0.0.0', '::', '127.0.0.1', '::1'].includes(host) ? LOOPBACKS : [host];
}

function connects(host: string, port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = connect({ host, port, timeout: 1_000 });
        const done = (open: boolean): void => {
            socket.destroy();
            resolve(open);
        };
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
    });
}

export async function tcpProbe(host: string, port: number): Promise<boolean> {
    const answers = await Promise.all(addressesOf(host).map((address) => connects(address, port)));
    return answers.includes(true);
}
