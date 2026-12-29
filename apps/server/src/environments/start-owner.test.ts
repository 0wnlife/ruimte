import { expect, test } from 'bun:test';
import { CHAT_ID_VARIABLE, ownerOfNode, StartOwnerError, withoutChatId } from './start-owner.ts';

const knows = (projectId: string) => projectId !== 'gone';

test('a saved node belongs to the project that holds it, named or not', () => {
    expect(ownerOfNode(['p1'], undefined, knows)).toEqual({ kind: 'project', projectId: 'p1' });
    expect(ownerOfNode(['p1'], 'p1', knows)).toEqual({ kind: 'project', projectId: 'p1' });
});

test('a client that names another project than the one that holds the node is refused', () => {
    expect(() => ownerOfNode(['p1'], 'p2', knows)).toThrow(StartOwnerError);
});

test('a node no save has written yet belongs to the project the client names, if there is one', () => {
    expect(ownerOfNode([], 'p1', knows)).toEqual({ kind: 'project', projectId: 'p1' });
    expect(ownerOfNode([], 'gone', knows)).toEqual({ kind: 'unknown' });
    expect(ownerOfNode([], undefined, knows)).toEqual({ kind: 'unknown' });
});

test('the id of a chat goes to no CLI', () => {
    expect(withoutChatId({ [CHAT_ID_VARIABLE]: 'chat-1', LANG: 'C' })).toEqual({ LANG: 'C' });
});

test('a node two projects hold is the one that is named, and unknown without a name', () => {
    expect(ownerOfNode(['p1', 'p2'], 'p2', knows)).toEqual({ kind: 'project', projectId: 'p2' });
    expect(ownerOfNode(['p1', 'p2'], undefined, knows)).toEqual({ kind: 'unknown' });
});
