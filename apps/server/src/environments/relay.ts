import type { Socket } from 'node:net';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { z } from 'zod';
import { errorText } from '../error-text.ts';
import { lastOf } from './bounded-output.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

/*
 * How a process inside an environment reaches the machine's loopback port, which stays on loopback: a guest inside
 * listens on its own `127.0.0.1:<port>` and carries each connection over the stdio of one exec, and the machine opens
 * the same connection to itself. Hooks, the context URL and MCP keep the address they have outside.
 *
 * A frame is one line of JSON: `{ c, t, d?, n? }`, the connection and its turn: `o` open, `d` data in base64, `a` how many
 * bytes of data its other end took, `e` end, and the guest's one `r` when it listens. Either side stops reading a
 * connection that has `RELAY_WINDOW` bytes the other has not taken, so a slow end never piles data up in between. The machine
 * trusts no count from inside for that: while the exec does not take what is written to it, it reads nothing more of either
 * side. A line that is no frame (a login banner of the exec) is skipped on both ends.
 */
const FrameSchema = z.discriminatedUnion('t', [
    z.object({ c: z.int(), t: z.enum(['o', 'e', 'r']) }),
    z.object({ c: z.int(), t: z.literal('d'), d: z.string() }),
    z.object({ c: z.int(), t: z.literal('a'), n: z.int().positive() })
]);
type Frame = z.infer<typeof FrameSchema>;

// The bytes of one connection that may be on their way at once, in either direction.
const RELAY_WINDOW = 256 * 1024;
// A guest that sends on past the window, which Ruimte's own never does, loses the connection.
const MAX_WAITING = 4 * RELAY_WINDOW;

/* The guest, run by `node -e` or `bun -e` inside; it needs nothing else there. */
export const RELAY_GUEST = `
const net = require('node:net');
const port = Number(process.argv[process.argv.length - 1]);
const sockets = new Map();
const sent = new Map();
let next = 0;
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
const server = net.createServer((socket) => {
    const c = next++;
    sockets.set(c, socket);
    send({ c, t: 'o' });
    sent.set(c, 0);
    socket.on('data', (data) => {
        if (sockets.get(c) !== socket) return;
        send({ c, t: 'd', d: data.toString('base64') });
        sent.set(c, sent.get(c) + data.length);
        if (sent.get(c) >= ${RELAY_WINDOW}) socket.pause();
    });
    socket.on('close', () => { sent.delete(c); if (sockets.delete(c)) send({ c, t: 'e' }); });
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
        if (frame.t === 'd') {
            const data = Buffer.from(frame.d, 'base64');
            socket.write(data, (error) => { if (!error && data.length > 0) send({ c: frame.c, t: 'a', n: data.length }); });
        }
        else if (frame.t === 'a') {
            sent.set(frame.c, Math.max(0, sent.get(frame.c) - frame.n));
            if (sent.get(frame.c) < ${RELAY_WINDOW}) socket.resume();
        }
        // Read on after the end, or a paused socket would never see the other side close.
        else if (frame.t === 'e') { sockets.delete(frame.c); socket.end(); socket.resume(); }
    }
});
process.stdin.on('end', () => process.exit(0));
`;

// How long the guest may take to listen; an exec that never answers would otherwise hold the environment's start forever.
export const RELAY_READY_TIMEOUT_MS = 20_000;

// Far above a frame of one socket read in base64, and the connections hooks, context and MCP hold at once.
const MAX_LINE_LENGTH = 4 * 1024 * 1024;
const MAX_CONNECTIONS = 256;

// An exec that takes nothing for this long is stuck; the first look whether it does again comes soon, later ones less often.
export const RELAY_BEHIND_TIMEOUT_MS = 60_000;
const FIRST_LOOK_MS = 5;
const MAX_LOOK_MS = 1_000;

// How long a relay that never listened waits for what its guest said, before it gives the reason without it.
const STDERR_WAIT_MS = 1_000;
const MAX_SAID = 8 * 1024;

/* The command after the exec prefix that runs the guest with whatever JavaScript runtime the environment has. */
export function relayGuestArgs(port: number): string[] {
    const pick =
        'if command -v node >/dev/null 2>&1; then exec node -e "$1" "$2"; fi; if command -v bun >/dev/null 2>&1; then exec bun -e "$1" "$2"; fi; echo "ruimte-relay: this environment has neither node nor bun" >&2; exit 127';

    return ['sh', '-c', pick, 'ruimte-relay', RELAY_GUEST, String(port)];
}

/* The lines come from inside, where any process could have written them, so one that is no whole frame counts for nothing. */
function frameOf(line: string): Frame | null {
    try {
        return FrameSchema.safeParse(JSON.parse(line)).data ?? null;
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

/* One connection of the relay, with the bytes of it the guest has not taken yet. */
interface Connection {
    socket: Socket;
    sent: number;
}

/* The machine's half of one relay: one exec, every connection the guest opens carried to the machine's own port. */
export class Relay {
    /* Settles once the guest listens; rejects with why when it ends first or takes too long. */
    readonly ready: Promise<void>;
    // Null until the spawn answered: an exec that fails at once can end the relay from inside the spawn.
    private process: ChatProcess | null = null;
    private readonly sockets = new Map<number, Connection>();
    // Sockets the guest ended whose last bytes the machine still has to take.
    private readonly closing = new Set<Socket>();
    // Set while the exec does not take what is written to it; settles once it does, or the relay ends.
    private behind: ReturnType<typeof Promise.withResolvers<void>> | null = null;
    private behindTimer: ReturnType<typeof setTimeout> | undefined;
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
            (e: unknown) => this.close(errorText(e))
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
        clearTimeout(this.behindTimer);
        this.behind?.resolve();
        for (const { socket } of this.sockets.values()) {
            socket.destroy();
        }
        this.sockets.clear();
        for (const socket of this.closing) {
            socket.destroy();
        }
        this.closing.clear();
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
        const said = lastOf(stderr, MAX_SAID).then(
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
                // Most frames are answered, so reading on would pile answers up as well.
                if (this.behind !== null) {
                    await this.behind.promise;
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
            old?.socket.destroy();
            if (this.sockets.size + this.closing.size >= MAX_CONNECTIONS) {
                this.send({ c: frame.c, t: 'e' });

                return;
            }
            this.open(frame.c);

            return;
        }

        const connection = this.sockets.get(frame.c);

        if (connection === undefined) {
            return;
        }

        const { socket } = connection;

        if (frame.t === 'd') {
            const data = Buffer.from(frame.d, 'base64');

            socket.write(data, (error) => {
                if (!error && data.length > 0) {
                    this.send({ c: frame.c, t: 'a', n: data.length });
                }
            });
            if (socket.writableLength > MAX_WAITING) {
                socket.destroy();
            }
        } else if (frame.t === 'a') {
            if (frame.n > connection.sent) {
                this.close('the way back to the machine took more than it was sent');

                return;
            }
            connection.sent -= frame.n;
            this.readOn(connection);
        } else {
            this.sockets.delete(frame.c);
            this.closing.add(socket);
            // Nobody inside reads its answer any more, so it goes as soon as the machine has the last bytes, also when it is paused.
            socket.end(() => socket.destroy());
        }
    }

    private readOn({ socket, sent }: Connection): void {
        if (sent < RELAY_WINDOW && this.behind === null) {
            socket.resume();
        }
    }

    private open(id: number): void {
        const socket = this.deps.connect(this.port);
        const connection: Connection = { socket, sent: 0 };

        this.sockets.set(id, connection);
        socket.on('data', (data: Buffer) => {
            // A connection whose id was taken over by a new one says nothing under it any more.
            if (this.sockets.get(id) !== connection) {
                return;
            }
            this.send({ c: id, t: 'd', d: data.toString('base64') });
            connection.sent += data.length;
            if (connection.sent >= RELAY_WINDOW || this.behind !== null) {
                socket.pause();
            }
        });
        socket.on('close', () => {
            this.closing.delete(socket);
            if (this.sockets.get(id) === connection) {
                this.sockets.delete(id);
                this.send({ c: id, t: 'e' });
            }
        });
        socket.on('error', () => socket.destroy());
    }

    private send(frame: Frame): void {
        if (!this.ended && this.process?.stdin.write(`${JSON.stringify(frame)}\n`) === false) {
            this.fallBehind();
        }
    }

    /* The exec has more waiting than it takes: every connection stops being read until it took it. */
    private fallBehind(): void {
        if (this.behind !== null) {
            return;
        }
        this.behind = Promise.withResolvers<void>();
        for (const { socket } of this.sockets.values()) {
            socket.pause();
        }
        this.lookAgain(FIRST_LOOK_MS, 0);
    }

    /* The process says only in the answer to a write whether it took what waited, so an empty line, which the guest skips, asks it. */
    private lookAgain(ms: number, waited: number): void {
        this.behindTimer = setTimeout(() => {
            if (this.process?.stdin.write('\n') !== false) {
                const { behind } = this;

                this.behind = null;
                for (const connection of this.sockets.values()) {
                    this.readOn(connection);
                }
                behind?.resolve();
            } else if (waited + ms >= RELAY_BEHIND_TIMEOUT_MS) {
                this.close('the way back to the machine stopped taking what it was sent');
            } else {
                this.lookAgain(Math.min(ms * 2, MAX_LOOK_MS), waited + ms);
            }
        }, ms);
    }
}

/* One hold on a relay others may share: `end` lets go, and the relay ends once nobody holds it. */
export interface RelayLease {
    readonly ready: Promise<void>;
    end(): void;
    /* One more hold on the same relay, which may outlive this one; answers how to let go of it. Throws once the relay ended. */
    join(): () => void;
}

interface SharedRelay {
    relay: Relay;
    holders: Set<(reason: string) => void>;
}

/*
 * The relays of this machine, one per network inside. Every guest listens on the same `127.0.0.1:<port>`, so two
 * placements that reach one network through different execs (two folders bound to one container) share one guest: a second
 * would fail with the address in use. So does a placement made again with the processes of the one before, each of which
 * holds the relay until it ends. A relay that ends tells every holder, and is never started again by itself.
 */
export class SharedRelays {
    private readonly relays = new Map<string, SharedRelay>();

    /* A hold on the relay of `network`, started with `start` when none runs; `onEnd` hears once when it ends by itself. */
    lease(network: string, start: (onEnd: (reason: string) => void) => Relay, onEnd: (reason: string) => void): RelayLease {
        const shared = this.relays.get(network) ?? this.start(network, start);
        const letGo = this.hold(network, shared, onEnd);

        return { ready: shared.relay.ready, end: letGo, join: () => this.join(network, shared) };
    }

    private join(network: string, shared: SharedRelay): () => void {
        // A process that held a relay that is gone would run without hooks, context and MCP, and nothing would say so.
        if (this.relays.get(network) !== shared) {
            throw new Error('the way back to the machine ended while it was starting. Try again.');
        }

        return this.hold(network, shared, () => undefined);
    }

    /* Ends every relay, whoever still holds it. */
    end(): void {
        for (const { relay } of [...this.relays.values()]) {
            relay.end();
        }
        this.relays.clear();
    }

    private hold(network: string, shared: SharedRelay, onEnd: (reason: string) => void): () => void {
        // A function of this hold alone, so the same callback held twice is still two holds.
        const holder = (reason: string) => onEnd(reason);
        let released = false;

        shared.holders.add(holder);

        return () => {
            if (released) {
                return;
            }
            released = true;
            shared.holders.delete(holder);
            if (shared.holders.size === 0) {
                this.forget(network, shared);
                shared.relay.end();
            }
        };
    }

    private start(network: string, start: (onEnd: (reason: string) => void) => Relay): SharedRelay {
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

        this.relays.set(network, shared);
        // A guest that never listened is no relay to join; whoever waited on it hears why through `ready`.
        shared.relay.ready.catch(() => this.forget(network, shared));

        return shared;
    }

    private forget(network: string, shared: SharedRelay): void {
        if (this.relays.get(network) === shared) {
            this.relays.delete(network);
        }
    }
}
