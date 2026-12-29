import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageSenders } from './message-senders.ts';

let home: string;

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-message-senders-'));
});

afterEach(() => rm(home, { recursive: true, force: true }));

async function reloaded(): Promise<MessageSenders> {
    const senders = new MessageSenders(home);
    await senders.load();

    return senders;
}

test('a sender is known one way, at once and after a restart', async () => {
    const senders = await reloaded();
    const written = senders.add('p', 'chat-b', 'chat-a');
    expect(senders.has('chat-b', 'chat-a')).toBe(true);
    await written;
    await senders.add('p', 'chat-b', 'term-1');

    const after = await reloaded();
    expect(after.has('chat-b', 'chat-a')).toBe(true);
    expect(after.has('chat-b', 'term-1')).toBe(true);
    expect(after.has('chat-a', 'chat-b')).toBe(false);
});

test('a receiver that is gone takes its senders with it, one that moved to another project keeps them', async () => {
    const senders = await reloaded();
    await senders.add('chats', 'gone', 'chat-a');
    await senders.add('chats', 'moved', 'chat-a');
    await senders.add('elsewhere', 'other', 'chat-a');

    await senders.prune('chats', new Set(), (id) => (id === 'moved' ? 'p' : null));
    expect(senders.has('gone', 'chat-a')).toBe(false);
    expect(senders.has('moved', 'chat-a')).toBe(true);
    expect(senders.has('other', 'chat-a')).toBe(true);
    expect((await readdir(join(home, 'message-senders'))).sort()).toEqual(['moved.json', 'other.json']);

    // It counts in its new project from here on.
    await senders.prune('p', new Set(), () => null);
    expect(senders.has('moved', 'chat-a')).toBe(false);
});
