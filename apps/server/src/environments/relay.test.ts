import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { ChatSpawnOptions, SpawnChatProcess } from '@adecore/agents/chat';
import { Relay, SharedRelays } from './relay.ts';

type ChatProcess = ReturnType<SpawnChatProcess>;

/* A socket to the machine that only records what it was sent. */
class FakeSocket extends EventEmitter {
    readonly written: string[] = [];
    ended = false;

    write(data: Buffer): boolean {
        this.written.push(data.toString());

        return true;
    }

    end(): void {
        this.ended = true;
    }

    destroy(): void {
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
