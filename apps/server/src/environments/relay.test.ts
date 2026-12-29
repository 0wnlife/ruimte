import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { Relay, SharedRelays } from './relay.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

/* A socket to the machine that only records what it was sent. */
class FakeSocket extends EventEmitter {
    readonly written: string[] = [];
    // What each write waits for; a test calls one once the machine took those bytes.
    readonly taken: (() => void)[] = [];
    ended = false;
    destroyed = false;
    paused = false;
    writableLength = 0;

    write(data: Buffer, done: () => void): boolean {
        this.written.push(data.toString());
        this.writableLength += data.length;
        this.taken.push(() => {
            this.writableLength -= data.length;
            done();
        });

        return true;
    }

    pause(): void {
        this.paused = true;
    }

    resume(): void {
        this.paused = false;
    }

    end(): void {
        this.ended = true;
    }

    destroy(): void {
        this.destroyed = true;
        this.emit('close');
    }
}

function relayWithGuest(onEnd?: (reason: string) => void) {
    let guest!: ReadableStreamDefaultController<Uint8Array>;
    const toGuest: string[] = [];
    const sockets: FakeSocket[] = [];
    const ends: string[] = [];
    let options!: ChatSpawnOptions;
    const relay = new Relay(['docker', 'exec', '-i', 'box'], '/project', 4210, {
        spawn: (given): ChatProcess => {
            options = given;

            return {
                pid: 1,
                stdin: { write: (chunk: string) => toGuest.push(chunk), flush: () => undefined, end: () => undefined },
                stdout: new ReadableStream({ start: (controller) => (guest = controller) }),
                kill: () => undefined
            };
        },
        connect: () => {
            const socket = new FakeSocket();
            sockets.push(socket);

            return socket as unknown as Socket;
        },
        env: {},
        onEnd: onEnd ?? ((reason) => ends.push(reason))
    });
    const say = (line: string) => guest.enqueue(new TextEncoder().encode(`${line}\n`));
    const settle = () => new Promise((done) => setImmediate(done));

    return { relay, say, settle, toGuest, sockets, ends, exit: (code: number) => options.onExit(code) };
}

test('carries a connection the guest opens to the machine and back, skipping lines that are no frames', async () => {
    const { relay, say, settle, toGuest, sockets } = relayWithGuest();

    say('a login banner');
    say('{"c":-1,"t":"r"}');
    await relay.ready;
    say('{"c":0,"t":"o"}');
    say(`{"c":0,"t":"d","d":"${Buffer.from('POST /hooks/claude').toString('base64')}"}`);
    await settle();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.written).toEqual(['POST /hooks/claude']);

    sockets[0]!.emit('data', Buffer.from('HTTP/1.1 204'));
    expect(JSON.parse(toGuest.at(-1)!)).toEqual({ c: 0, t: 'd', d: Buffer.from('HTTP/1.1 204').toString('base64') });

    say('{"c":0,"t":"e"}');
    await settle();
    expect(sockets[0]!.ended).toBe(true);
    relay.end();
});

test('says once that it ended after it was ready, and drops its connections', async () => {
    const { relay, say, settle, sockets, ends, exit } = relayWithGuest();

    say('{"c":-1,"t":"r"}');
    await relay.ready;
    say('{"c":0,"t":"o"}');
    await settle();
    exit(1);
    exit(1);

    expect(ends).toEqual(['the way back to the machine ended with 1']);
    say(`{"c":0,"t":"d","d":"${Buffer.from('late').toString('base64')}"}`);
    await settle();
    expect(sockets[0]!.written).toEqual([]);
});

test('rejects its readiness when the guest ends before it listens', async () => {
    const { relay, exit, ends } = relayWithGuest();

    exit(127);

    await expect(relay.ready).rejects.toThrow('ended with 127');
    expect(ends).toEqual([]);
});

test('throws at once, leaving nothing behind, when the exec cannot start', () => {
    expect(
        () =>
            new Relay(['missing-exec'], '/project', 4210, {
                spawn: () => {
                    throw new Error('No such executable');
                },
                connect: () => {
                    throw new Error('never');
                },
                env: {},
                onEnd: () => undefined
            })
    ).toThrow('No such executable');
});

test('opens nothing for a frame that comes after it ended, and refuses connections past its cap', async () => {
    const { relay, say, settle, sockets, toGuest } = relayWithGuest();

    say('{"c":-1,"t":"r"}');
    await relay.ready;
    for (let connection = 0; connection < 257; connection++) {
        say(`{"c":${connection},"t":"o"}`);
    }
    await settle();
    expect(sockets).toHaveLength(256);
    expect(JSON.parse(toGuest.at(-1)!)).toEqual({ c: 256, t: 'e' });

    relay.end();
    say('{"c":999,"t":"o"}');
    await settle();
    expect(sockets).toHaveLength(256);
});

test('a shared relay that never listened is not joined: the next placement of its network starts another', async () => {
    const relays = new SharedRelays();
    const guests: ReturnType<typeof relayWithGuest>[] = [];
    const start = (onEnd: (reason: string) => void) => {
        const guest = relayWithGuest(onEnd);

        guests.push(guest);

        return guest.relay;
    };
    const first = relays.lease('net', start, () => undefined);

    guests[0]!.exit(127);
    await expect(first.ready).rejects.toThrow('ended with 127');
    first.end();

    const second = relays.lease('net', start, () => undefined);
    const third = relays.lease('net', start, () => undefined);

    expect(guests).toHaveLength(2);
    guests[1]!.say('{"c":-1,"t":"r"}');
    await Promise.all([second.ready, third.ready]);
});

/* A relay that listens with one connection open. */
async function connected() {
    const guest = relayWithGuest();

    guest.say('{"c":-1,"t":"r"}');
    await guest.relay.ready;
    guest.say('{"c":0,"t":"o"}');
    await guest.settle();

    return { ...guest, socket: guest.sockets[0]! };
}

const dataFrame = (size: number) => `{"c":0,"t":"d","d":"${Buffer.alloc(size).toString('base64')}"}`;

test('takes a line from inside that is no whole frame for nothing', async () => {
    const { relay, say, settle, socket, ends } = await connected();

    for (const line of [
        'null',
        '[]',
        '7',
        '{"c":0,"t":"d"}',
        '{"c":0,"t":"d","d":7}',
        '{"c":"0","t":"e"}',
        '{"c":0,"t":"a","n":-5}',
        '{"t":"o"}',
        '{"c":0,"t":"x"}'
    ]) {
        say(line);
    }
    say(`{"c":0,"t":"d","d":"${Buffer.from('still here').toString('base64')}"}`);
    await settle();

    expect(socket.written).toEqual(['still here']);
    expect(ends).toEqual([]);
    relay.end();
});

test('stops reading the machine while the guest has a window of it left to take', async () => {
    const { relay, say, settle, socket, toGuest } = await connected();

    socket.emit('data', Buffer.alloc(200 * 1024));
    expect(socket.paused).toBe(false);
    socket.emit('data', Buffer.alloc(100 * 1024));
    expect(socket.paused).toBe(true);

    say(`{"c":0,"t":"a","n":${40 * 1024}}`);
    await settle();
    expect(socket.paused).toBe(true);
    say(`{"c":0,"t":"a","n":${100 * 1024}}`);
    await settle();
    expect(socket.paused).toBe(false);
    expect(toGuest).toHaveLength(2);
    relay.end();
});

test('tells the guest what the machine took only once it took it, and drops a connection that sends on regardless', async () => {
    const { relay, say, settle, socket, toGuest } = await connected();

    say(dataFrame(1024));
    await settle();
    expect(toGuest).toEqual([]);
    socket.taken[0]!();
    expect(JSON.parse(toGuest[0]!)).toEqual({ c: 0, t: 'a', n: 1024 });

    for (let sent = 0; sent < 5; sent++) {
        say(dataFrame(256 * 1024));
    }
    await settle();
    expect(socket.destroyed).toBe(true);
    expect(JSON.parse(toGuest.at(-1)!)).toEqual({ c: 0, t: 'e' });
    relay.end();
});

test('a joined hold keeps a shared relay after the lease let go, and ending them all ends it anyway', async () => {
    const relays = new SharedRelays();
    const guest = relayWithGuest();
    const lease = relays.lease(
        'net',
        () => guest.relay,
        () => undefined
    );
    guest.say('{"c":-1,"t":"r"}');
    await lease.ready;
    guest.say('{"c":0,"t":"o"}');
    await guest.settle();

    lease.join();
    lease.end();
    expect(guest.sockets[0]!.destroyed).toBe(false);
    relays.end();
    expect(guest.sockets[0]!.destroyed).toBe(true);
});
