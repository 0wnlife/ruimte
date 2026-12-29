import { connect } from 'node:net';

/*
 * Whether a server listens, asked from where it would: a program inside an environment listens on the loopback in there,
 * which the machine's own does not reach.
 */
export interface PortReach {
    /* False when nothing took the connection within the time; rejects when nobody could ask. */
    connects(host: string, port: number, timeoutMs: number): Promise<boolean>;
}

/* Asked from the machine itself. */
export const MACHINE_REACH: PortReach = {
    connects: (host, port, timeoutMs) =>
        new Promise((resolve) => {
            const socket = connect({ host, port, timeout: timeoutMs });
            const done = (open: boolean): void => {
                socket.destroy();
                resolve(open);
            };

            socket.once('connect', () => done(true));
            socket.once('timeout', () => done(false));
            socket.once('error', () => done(false));
        })
};
