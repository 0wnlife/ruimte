import type { Socket } from 'node:net';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';

type ChatProcess = ReturnType<SpawnChatProcess>;

/*
 * How a process inside an environment reaches the machine's loopback port, which stays on loopback: a guest inside
 * listens on its own `127.0.0.1:<port>` and carries each connection over the stdio of one exec, and the machine opens
 * the same connection to itself. Hooks, the context URL and MCP keep the address they have outside.
 *
 * A frame is one line of JSON: `{ c, t, d? }`, the connection and its turn: `o` open, `d` data in base64, `e` end, and
 * the guest's one `r` when it listens. A line that is no frame (a login banner of the exec) is skipped on both ends.
 */
interface Frame {
    c: number;
    t: 'o' | 'd' | 'e' | 'r';
    d?: string;
}

/* The guest, run by `node -e` or `bun -e` inside; it needs nothing else there. */
export const RELAY_GUEST = `
const net = require('node:net');
const port = Number(process.argv[process.argv.length - 1]);
const sockets = new Map();
let next = 0;
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const server = net.createServer((socket) => {
    const c = next++;
    sockets.set(c, socket);
    send({ c, t: 'o' });
    socket.on('data', (data) => send({ c, t: 'd', d: data.toString('base64') }));
    socket.on('close', () => { if (sockets.delete(c)) send({ c, t: 'e' }); });
    socket.on('error', () => socket.destroy());
});
server.on('error', (error) => { process.stderr.write('ruimte-relay: ' + error.message + '\\n'); process.exit(1); });
server.listen(port, '127.0.0.1', () => send({ c: -1, t: 'r' }));
let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
    buffered += chunk;
    for (let end = buffered.indexOf('\\n'); end >= 0; end = buffered.indexOf('\\n')) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        const socket = sockets.get(frame.c);
        if (!socket) continue;
        if (frame.t === 'd') socket.write(Buffer.from(frame.d, 'base64'));
        else if (frame.t === 'e') { sockets.delete(frame.c); socket.end(); }
    }
});
process.stdin.on('end', () => process.exit(0));
`;

// How long the guest may take to listen; an exec that never answers would otherwise hold the environment's start forever.
export const RELAY_READY_TIMEOUT_MS = 20_000;

// Far above a frame of one socket read in base64, and the connections hooks, context and MCP hold at once.
const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const MAX_CONNECTIONS = 256;

// How long a relay that never listened waits for what its guest said, before it gives the reason without it.
const STDERR_WAIT_MS = 1_000;

/* The command after the exec prefix that runs the guest with whatever JavaScript runtime the environment has. */
export function relayGuestArgs(port: number): string[] {
    const pick =
        'if command -v node >/dev/null 2>&1; then exec node -e "$1" "$2"; fi; if command -v bun >/dev/null 2>&1; then exec bun -e "$1" "$2"; fi; echo "ruimte-relay: this environment has neither node nor bun" >&2; exit 127';

    return ['sh', '-c', pick, 'ruimte-relay', RELAY_GUEST, String(port)];
}

function frameOf(line: string): Frame | null {
    try {
        const frame: unknown = JSON.parse(line);

        return typeof frame === 'object' && frame !== null && 'c' in frame && 't' in frame ? (frame as Frame) : null;
    } catch {
        return null;
    }
}

export interface RelayDeps {
    spawn(options: ChatSpawnOptions): ChatProcess;
    connect(port: number): Socket;
    env: Record<string, string>;
    /* Once, when the relay ends after it was ready, by itself or by `end`. */
    onEnd(reason: string): void;
}

/* The machine's half of one relay: one exec, every connection the guest opens carried to the machine's own port. */
export class Relay {
    /* Settles once the guest listens; rejects with why when it ends first or takes too long. */
    readonly ready: Promise<void>;
    // Null until the spawn answered: an exec that fails at once can end the relay from inside the spawn.
    private process: ChatProcess | null = null;
    private readonly sockets = new Map<number, Socket>();
    private readonly port: number;
    private readonly deps: RelayDeps;
    private readonly listening = Promise.withResolvers<void>();
    private readyTimer: ReturnType<typeof setTimeout> | undefined;
    private isReady = false;
    private ended = false;

    constructor(command: readonly string[], cwd: string, port: number, deps: RelayDeps) {
        this.port = port;
        this.deps = deps;
        this.ready = this.listening.promise;
        // A spawn that throws ends here, before any timer or reader exists that would outlive it.
        const spawned = deps.spawn({
            command: [...command],
            cwd,
            env: deps.env,
            onExit: (code) => this.close(`the way back to the machine ended with ${code ?? 'a signal'}`),
            onError: (error) => this.close(error.message)
        });

        this.process = spawned;
        if (this.ended) {
            this.stopProcess();

            return;
        }
        this.readyTimer = setTimeout(() => this.close('the way back to the machine did not start in time'), RELAY_READY_TIMEOUT_MS);
        this.read(spawned).then(
            () => this.close('the way back to the machine stopped answering'),
            (e: unknown) => this.close(e instanceof Error ? e.message : String(e))
        );
    }

    /* Ends it from the machine's side, which is no news: the one who ends it knows. */
    end(): void {
        this.close('it was ended', false);
    }

    private close(reason: string, tell = true): void {
        if (this.ended) {
            return;
        }
        this.ended = true;
        this.stopProcess();
        clearTimeout(this.readyTimer);
        for (const socket of this.sockets.values()) {
            socket.destroy();
        }
        this.sockets.clear();
        if (!this.isReady) {
            void this.stderrTail().then((tail) => this.listening.reject(new Error(tail === '' ? reason : `${reason}: ${tail}`)));
        } else if (tell) {
            this.deps.onEnd(reason);
        }
    }

    /* An exec that hangs would hold its pipes open, and with them the reason and `ready`. */
    private stopProcess(): void {
        this.process?.stdin.end();
        this.process?.kill('SIGTERM');
    }

    /* What the guest said before it ended, such as that the environment has no `node`, waited for briefly. */
    private async stderrTail(): Promise<string> {
        const stderr = this.process?.stderr;

        if (stderr === undefined) {
            return '';
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        const gaveUp = new Promise<string>((done) => {
            timer = setTimeout(() => done(''), STDERR_WAIT_MS);
        });
        const said = new Response(stderr).text().then(
            (text) => text.trim().split('\n').slice(-3).join(' '),
            () => ''
        );

        return await Promise.race([said, gaveUp]).finally(() => clearTimeout(timer));
    }

    private async read(process: ChatProcess): Promise<void> {
        const decoder = new TextDecoder();
        let buffered = '';

        for await (const chunk of process.stdout) {
            buffered += decoder.decode(chunk, { stream: true });
            // The guest writes frames of at most one socket read; a longer line is a guest gone wrong, not one to buffer.
            if (buffered.length > MAX_LINE_LENGTH && !buffered.includes('\n')) {
                throw new Error('the way back to the machine sent a line too long');
            }

            for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
                const frame = frameOf(buffered.slice(0, end));

                buffered = buffered.slice(end + 1);
                if (frame !== null) {
                    this.receive(frame);
                }
            }
        }
    }

    private receive(frame: Frame): void {
        if (this.ended) {
            return;
        }
        if (frame.t === 'r') {
            this.isReady = true;
            clearTimeout(this.readyTimer);
            this.listening.resolve();

            return;
        }
        if (frame.t === 'o') {
            // A connection id that comes again replaces its socket, and past the cap the guest is told no at once.
            const old = this.sockets.get(frame.c);

            // Out of the map first, so its close sends the guest no end for the new connection of that id.
            this.sockets.delete(frame.c);
            old?.destroy();
            if (this.sockets.size >= MAX_CONNECTIONS) {
                this.send({ c: frame.c, t: 'e' });

                return;
            }
            this.open(frame.c);

            return;
        }

        const socket = this.sockets.get(frame.c);

        if (socket === undefined) {
            return;
        }
        if (frame.t === 'd' && frame.d !== undefined) {
            socket.write(Buffer.from(frame.d, 'base64'));
        } else if (frame.t === 'e') {
            this.sockets.delete(frame.c);
            socket.end();
        }
    }

    private open(connection: number): void {
        const socket = this.deps.connect(this.port);

        this.sockets.set(connection, socket);
        socket.on('data', (data: Buffer) => this.send({ c: connection, t: 'd', d: data.toString('base64') }));
        socket.on('close', () => {
            if (this.sockets.delete(connection)) {
                this.send({ c: connection, t: 'e' });
            }
        });
        socket.on('error', () => socket.destroy());
    }

    private send(frame: Frame): void {
        if (!this.ended) {
            this.process?.stdin.write(`${JSON.stringify(frame)}\n`);
        }
    }
}

/* One placement's hold on a relay it may share: `end` lets go, and the relay ends once nobody holds it. */
export interface RelayLease {
    readonly ready: Promise<void>;
    end(): void;
}

interface SharedRelay {
    relay: Relay;
    holders: Set<(reason: string) => void>;
}

/*
 * The relays of this machine, one per network inside. Every guest listens on the same `127.0.0.1:<port>`, so two
 * placements that reach one network through different execs (two folders bound to one container) share one guest: a second would fail with the address in use. A placement whose network is not known (null) gets
 * one of its own. A relay that ends tells every holder, and is never started again by itself.
 */
export class SharedRelays {
    private readonly relays = new Map<string, SharedRelay>();

    /* A hold on the relay of `network`, started with `start` when none runs; `onEnd` hears once when it ends by itself. */
    lease(network: string | null, start: (onEnd: (reason: string) => void) => Relay, onEnd: (reason: string) => void): RelayLease {
        const shared = (network === null ? undefined : this.relays.get(network)) ?? this.start(network, start);
        // A function of this lease alone, so the same callback held twice is still two holds.
        const holder = (reason: string) => onEnd(reason);
        let released = false;

        shared.holders.add(holder);

        return {
            ready: shared.relay.ready,
            end: () => {
                if (released) {
                    return;
                }
                released = true;
                shared.holders.delete(holder);
                if (shared.holders.size === 0) {
                    this.forget(network, shared);
                    shared.relay.end();
                }
            }
        };
    }

    private start(network: string | null, start: (onEnd: (reason: string) => void) => Relay): SharedRelay {
        const holders = new Set<(reason: string) => void>();
        const shared: SharedRelay = {
            relay: start((reason) => {
                this.forget(network, shared);
                for (const holder of [...holders]) {
                    holder(reason);
                }
            }),
            holders
        };

        if (network !== null) {
            this.relays.set(network, shared);
            // A guest that never listened is no relay to join; whoever waited on it hears why through `ready`.
            shared.relay.ready.catch(() => this.forget(network, shared));
        }

        return shared;
    }

    private forget(network: string | null, shared: SharedRelay): void {
        if (network !== null && this.relays.get(network) === shared) {
            this.relays.delete(network);
        }
    }
}
