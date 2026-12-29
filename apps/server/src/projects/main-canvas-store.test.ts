import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MainCanvasChange, MainCanvasMember } from '@ruimte/contracts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import type { SessionEvent } from '../wire.ts';
import { MainCanvasStore } from './main-canvas-store.ts';

const newHome = tempHomes('ruimte-main-canvas-');

function member(viewId: string, projectId = 'shop'): MainCanvasMember {
    return { projectId, viewId, x: 0, y: 0 };
}

function storeWith(missing: readonly string[] = [], home?: string): MainCanvasStore {
    return new MainCanvasStore({ home, isCanvas: (_projectId, viewId) => !missing.includes(viewId) });
}

test('a main canvas is made, changed against its revision and taken apart', () => {
    const store = storeWith();
    const heard: SessionEvent[] = [];
    store.subscribe('desktop', (event) => heard.push(event));

    expect(store.save([{ id: 'm', baseRev: null, content: { members: [member('a'), member('b')] } }])).toMatchObject([{ id: 'm', rev: 1 }]);
    expect(store.save([{ id: 'm', baseRev: 1, content: { name: 'Checkout', members: [member('a'), member('b'), member('c')] } }])).toMatchObject([
        { rev: 2, name: 'Checkout', members: [{ viewId: 'a' }, { viewId: 'b' }, { viewId: 'c' }] }
    ]);
    expect(() => store.save([{ id: 'm', baseRev: 1, content: null }])).toThrow('revision 2');
    expect(() => store.save([{ id: 'm', baseRev: null, content: { members: [member('d'), member('e')] } }])).toThrow('revision 2');
    expect(store.save([{ id: 'm', baseRev: 2, content: null }])).toEqual([]);
    expect(heard.map((event) => event.event)).toEqual(['canvas.mainCanvasesChanged', 'canvas.mainCanvasesChanged', 'canvas.mainCanvasesChanged']);
});

test('a canvas stands on one main canvas, and moves to another in one save', () => {
    const store = storeWith();
    store.save([
        { id: 'one', baseRev: null, content: { members: [member('a'), member('b'), member('c')] } },
        { id: 'two', baseRev: null, content: { members: [member('d'), member('a', 'api')] } }
    ]);
    const members = [member('d'), member('a', 'api'), member('c')];
    const joining: MainCanvasChange = { id: 'two', baseRev: 1, content: { members } };

    expect(() => store.save([joining])).toThrow('already stands on a main canvas');
    expect(() => store.save([{ id: 'three', baseRev: null, content: { members: [member('e'), member('e')] } }])).toThrow('already stands');
    // The first change of a save that is refused does not land either.
    expect(() =>
        store.save([
            { id: 'one', baseRev: 1, content: null },
            { id: 'two', baseRev: 9, content: { members } }
        ])
    ).toThrow('revision 1');
    expect(store.list().map(({ id, rev }) => [id, rev])).toEqual([
        ['one', 1],
        ['two', 1]
    ]);

    const saved = store.save([{ id: 'one', baseRev: 1, content: { members: [member('a'), member('b')] } }, joining]);
    expect(saved.map(({ members }) => members.length)).toEqual([2, 3]);
});

test('only a canvas that joins has to exist', () => {
    const missing: string[] = [];
    const store = storeWith(missing);
    store.save([{ id: 'm', baseRev: null, content: { members: [member('a'), member('b')] } }]);
    missing.push('a', 'z');

    expect(() => store.save([{ id: 'm', baseRev: 1, content: { members: [member('a'), member('b'), member('z')] } }])).toThrow(
        'No project here has a canvas z'
    );
    expect(store.save([{ id: 'm', baseRev: 1, content: { members: [{ ...member('a'), x: 40 }, member('b')] } }])).toMatchObject([{ rev: 2 }]);
});

test('main canvases survive a restart, with what a newer release wrote on them', async () => {
    const home = await newHome();
    const members = [{ ...member('a'), tint: 'red' }, member('b')];
    storeWith([], home).save([{ id: 'm', baseRev: null, content: { members, lines: [{ id: 'l' }] } }]);

    expect(JSON.parse(await readFile(join(home, 'main-canvases.json'), 'utf8'))).toEqual({
        mainCanvases: [{ id: 'm', rev: 1, members, lines: [{ id: 'l' }] }]
    });
    expect(storeWith([], home).list()).toMatchObject([{ id: 'm', members: [{ tint: 'red' }, {}], lines: [{ id: 'l' }] }]);
});
