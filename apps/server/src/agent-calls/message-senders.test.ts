import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageSenders, placesIn } from './message-senders.ts';

let home: string;
/* The project each agent stands in now. */
let standing: Record<string, string>;
let unread: string[];

const places = { projectOf: (id: string) => standing[id] ?? null, knows: (projectId: string) => !unread.includes(projectId) };

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-message-senders-'));
    standing = { 'chat-a': 'q', 'term-1': 'p' };
    unread = [];
});

afterEach(() => rm(home, { recursive: true, force: true }));

async function reloaded(): Promise<MessageSenders> {
    const senders = new MessageSenders(home);
    await senders.load();

    return senders;
}

function add(senders: MessageSenders, projectId: string, receiverId: string, senderId: string): Promise<void> {
    return senders.add({ id: receiverId, projectId }, { id: senderId, projectId: standing[senderId]! }, places);
}

test('a sender is known one way, at once and after a restart', async () => {
    const senders = await reloaded();
    const written = add(senders, 'p', 'chat-b', 'chat-a');
    expect(senders.has('chat-b', 'chat-a')).toBe(true);
    await written;
    await add(senders, 'p', 'chat-b', 'term-1');

    const after = await reloaded();
    expect(after.has('chat-b', 'chat-a')).toBe(true);
    expect(after.has('chat-b', 'term-1')).toBe(true);
    expect(after.has('chat-a', 'chat-b')).toBe(false);
});

test('a receiver that is gone takes its senders with it, one that moved to another project keeps them', async () => {
    const senders = await reloaded();
    await add(senders, 'chats', 'gone', 'chat-a');
    await add(senders, 'chats', 'moved', 'chat-a');
    await add(senders, 'elsewhere', 'other', 'chat-a');

    standing['moved'] = 'p';
    await senders.prune('chats', new Set(), places);
    expect(senders.has('gone', 'chat-a')).toBe(false);
    expect(senders.has('moved', 'chat-a')).toBe(true);
    expect(senders.has('other', 'chat-a')).toBe(true);
    expect((await readdir(join(home, 'message-senders'))).sort()).toEqual(['moved.json', 'other.json']);

    // It counts in its new project from here on.
    delete standing['moved'];
    await senders.prune('p', new Set(), places);
    expect(senders.has('moved', 'chat-a')).toBe(false);
});

test('a message that lands while receivers move to another project keeps its sender', async () => {
    const senders = await reloaded();
    await add(senders, 'chats', 'first', 'chat-a');
    await add(senders, 'chats', 'second', 'chat-a');
    Object.assign(standing, { first: 'p', second: 'p' });

    const pruned = senders.prune('chats', new Set(), places);
    const added = add(senders, 'chats', 'second', 'term-1');
    await Promise.all([pruned, added]);

    expect(senders.has('second', 'term-1')).toBe(true);
    expect((await reloaded()).has('second', 'term-1')).toBe(true);
});

test('a write drops the senders that are gone, and keeps one of a project that was not read yet', async () => {
    const senders = await reloaded();
    standing['chat-away'] = 'unmounted';
    await add(senders, 'p', 'chat-b', 'chat-a');
    await add(senders, 'p', 'chat-b', 'chat-away');

    delete standing['chat-a'];
    delete standing['chat-away'];
    unread = ['unmounted'];
    await add(senders, 'p', 'chat-b', 'term-1');

    expect(['chat-a', 'chat-away', 'term-1'].map((id) => senders.has('chat-b', id))).toEqual([false, true, true]);
});

test('only a project the machine still lists may hold a sender nobody finds', () => {
    const { knows } = placesIn({
        index: { locate: () => null, has: (projectId: string) => projectId === 'read' },
        isListed: (projectId: string) => projectId !== 'removed'
    } as unknown as Parameters<typeof placesIn>[0]);

    expect(['read', 'unread', 'removed'].map(knows)).toEqual([true, false, true]);
});
