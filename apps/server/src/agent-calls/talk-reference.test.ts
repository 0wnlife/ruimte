import { expect, test } from 'bun:test';
import type { IndexedPlace } from '../projects/project-index.ts';
import { referenceNote, type Reference } from '../projects/references.ts';
import { talkReference } from './talk-reference.ts';

const OPEN = ['shop', 'api', 'fork'];

/* A loose chat of `shop`, or one on a canvas of it that shares a main canvas with the canvas `work` of `api`. */
function talk(asker: IndexedPlace, found: readonly Reference[], reads = false): Reference | null {
    return talkReference(
        {
            projects: {
                machineOfNode: (id) => (id === 'remote' ? 'machine-2' : null)
            },
            lineage: { startedBy: () => null },
            talk: {
                standing: () => asker,
                wroteTo: () => false,
                pointedAt: () => false,
                isOpen: (projectId) => OPEN.includes(projectId),
                mainCanvasOf: (projectId, canvasId) =>
                    (projectId === 'shop' && canvasId === 'board') || (projectId === 'api' && canvasId === 'work') ? { id: 'm', members: [] } : null
            }
        },
        'asker',
        found,
        reads,
        () => reads
    );
}

function chatIn(project: string, id = 'chat-b'): Reference {
    return { id, kind: 'chat', name: 'Builder', canvas: { id: 'work', name: 'Work' }, sources: [], project };
}

const LOOSE: IndexedPlace = { projectId: 'shop', folder: '/work/shop', standing: 'view', canvasId: null };
const ON_BOARD: IndexedPlace = { projectId: 'shop', folder: '/work/shop', standing: 'node', canvasId: 'board' };

function lineOf(reference: Reference | null): string {
    return referenceNote([reference!])!.split('\n')[1]!;
}

test('of two copies the open one is meant, whichever is known first', () => {
    expect(talk(LOOSE, [chatIn('closed'), chatIn('api')])).toMatchObject({ project: 'api' });
    expect(talk(LOOSE, [chatIn('closed')])).toBeNull();
});

test('of two open copies the one the chat may message is meant', () => {
    expect(talk(ON_BOARD, [chatIn('fork'), chatIn('api')])).toMatchObject({ project: 'api' });
});

test('with more than one left the note names no project to message, so notify asks which one', () => {
    expect(lineOf(talk(LOOSE, [chatIn('api'), chatIn('fork')]))).toBe(
        '- "Builder" (chat on "Work" in project api or fork): message it with `notify chat-b`, since you cannot read it'
    );
    expect(lineOf(talk(LOOSE, [chatIn('api'), chatIn('fork')], true))).toBe(
        '- "Builder" (chat on "Work" in project api or fork): `context_read chat-b project api` · `context_read chat-b project fork` · message it with `notify chat-b`'
    );
});

test('offers no message to a chat that runs on another machine', () => {
    expect(talk(LOOSE, [chatIn('api', 'remote')])).toBeNull();
    expect(talk(LOOSE, [chatIn('api', 'remote')], true)).toMatchObject({ unmessageable: true });
});
