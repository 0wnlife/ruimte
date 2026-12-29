import { describe, expect, test } from 'bun:test';
import { ProjectDocumentSchema, type ProjectCanvasView } from '@ruimte/contracts';
import { memoryStorage } from '../../../testing/memory-storage';
import { endpointKey } from '../../state/keys';
import { dropProjectDraft, readProjectDraft, takeProjectDraft, writeProjectDraft, type DraftKeeper } from './project-draft';

// The way a newer machine sends it: keys on a node, a view and a text that this version has no field for.
const NEWER = ProjectDocumentSchema.parse({
    version: 3,
    rev: 4,
    name: 'p',
    color: '#000',
    views: [
        {
            kind: 'canvas',
            id: 'main',
            name: 'main',
            futureView: true,
            nodes: [{ id: 'file', kind: 'file', title: 'File', x: 0, y: 0, w: 320, h: 200, path: 'a.ts', location: { line: 3 } }],
            texts: [{ id: 'label', x: 0, y: 0, text: 'Note', size: 16, futureStyle: 'wavy' }],
            edges: [],
            layouts: []
        }
    ]
});

describe('a local draft', () => {
    test('restores the fields this version does not know', () => {
        const storage = memoryStorage(new Map());
        writeProjectDraft(storage, 'window', 'daemon-a', 'p1', NEWER, NEWER);

        const draft = readProjectDraft(storage, 'window', 'daemon-a', 'p1')!;
        const view = draft.document.views[0] as ProjectCanvasView;
        expect(view).toMatchObject({ futureView: true });
        expect(view.nodes[0]).toMatchObject({ location: { line: 3 } });
        expect(view.texts[0]).toMatchObject({ futureStyle: 'wavy' });
        expect(draft.base).toEqual(draft.document);
    });
});

describe('the drafts of one project in several places', () => {
    const named = (name: string) => ({ ...NEWER, name });
    const nameOf = (storage: ReturnType<typeof memoryStorage>, keeper: DraftKeeper) => readProjectDraft(storage, keeper, 'daemon-a', 'p1')?.document.name;

    test('a guest forgets its own and leaves that of another guest', () => {
        const storage = memoryStorage();
        writeProjectDraft(storage, { guest: 'one' }, 'daemon-a', 'p1', NEWER, named('one'));
        writeProjectDraft(storage, { guest: 'two' }, 'daemon-a', 'p1', NEWER, named('two'));

        dropProjectDraft(storage, { guest: 'two' }, 'daemon-a', 'p1');

        expect(nameOf(storage, { guest: 'one' })).toBe('one');
        expect(nameOf(storage, { guest: 'two' })).toBeUndefined();
    });

    test.each<[string, DraftKeeper]>([
        ['a window', 'window'],
        ['a guest', { guest: 'new' }]
    ])('%s takes over what a guest that is gone left, and nothing of one that is open', (_, keeper) => {
        const storage = memoryStorage();
        writeProjectDraft(storage, { guest: 'open' }, 'daemon-a', 'p1', NEWER, named('open'));
        writeProjectDraft(storage, { guest: 'gone' }, 'daemon-a', 'p1', NEWER, named('gone'));
        writeProjectDraft(storage, { guest: 'gone' }, 'daemon-a', 'p2', NEWER, named('another project'));

        expect(takeProjectDraft(storage, keeper, { guests: ['open'], windows: [] }, 'daemon-a', 'p1')?.document.name).toBe('gone');
        expect(nameOf(storage, keeper)).toBe('gone');
        expect(nameOf(storage, { guest: 'gone' })).toBeUndefined();
        expect(nameOf(storage, { guest: 'open' })).toBe('open');
        expect(readProjectDraft(storage, { guest: 'gone' }, 'daemon-a', 'p2')).not.toBeNull();
    });

    test('a guest takes over what the window that had the project left', () => {
        const storage = memoryStorage();
        writeProjectDraft(storage, 'window', 'daemon-a', 'p1', NEWER, named('window'));

        expect(takeProjectDraft(storage, { guest: 'new' }, { guests: [], windows: [endpointKey('daemon-a', 'p2')] }, 'daemon-a', 'p1')?.document.name).toBe(
            'window'
        );
        expect(nameOf(storage, 'window')).toBeUndefined();
    });

    test('a guest leaves the draft of a window that has the project open', () => {
        const storage = memoryStorage();
        writeProjectDraft(storage, 'window', 'daemon-a', 'p1', NEWER, named('window'));

        expect(takeProjectDraft(storage, { guest: 'new' }, { guests: [], windows: [endpointKey('daemon-a', 'p1')] }, 'daemon-a', 'p1')).toBeNull();
        expect(nameOf(storage, 'window')).toBe('window');
    });

    test('opens with nothing while only an open guest has one', () => {
        const storage = memoryStorage();
        writeProjectDraft(storage, { guest: 'open' }, 'daemon-a', 'p1', NEWER, NEWER);

        expect(takeProjectDraft(storage, 'window', { guests: ['open'], windows: [] }, 'daemon-a', 'p1')).toBeNull();
    });
});
