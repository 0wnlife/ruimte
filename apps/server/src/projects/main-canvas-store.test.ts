import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MainCanvasChange, MainCanvasGround, MainCanvasMember } from '@ruimte/contracts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import type { SessionEvent } from '../wire.ts';
import { MainCanvasStore } from './main-canvas-store.ts';

const newHome = tempHomes('ruimte-main-canvas-');

function member(viewId: string, projectId = 'shop'): MainCanvasMember {
    return { projectId, viewId, x: 0, y: 0 };
}

const GROUND: MainCanvasGround = { projectId: 'chats', viewId: 'ground' };
const NO_GROUNDS = { make: () => Promise.resolve(GROUND), end: () => Promise.resolve() };

function storeWith(
    missing: readonly string[] = [],
    home?: string,
    grounds: ConstructorParameters<typeof MainCanvasStore>[0]['grounds'] = NO_GROUNDS
): MainCanvasStore {
    return new MainCanvasStore({ home, isCanvas: (_projectId, viewId) => !missing.includes(viewId), grounds });
}

test('a main canvas is made, changed against its revision and taken apart', async () => {
    const store = storeWith();
    const heard: SessionEvent[] = [];
    store.subscribe('desktop', (event) => heard.push(event));

    expect(await store.save([{ id: 'm', baseRev: null, content: { members: [member('a'), member('b')] } }])).toMatchObject([{ id: 'm', rev: 1 }]);
    expect(await store.save([{ id: 'm', baseRev: 1, content: { name: 'Checkout', members: [member('a'), member('b'), member('c')] } }])).toMatchObject([
        { rev: 2, name: 'Checkout', members: [{ viewId: 'a' }, { viewId: 'b' }, { viewId: 'c' }] }
    ]);
    await expect(store.save([{ id: 'm', baseRev: 1, content: null }])).rejects.toThrow('revision 2');
    await expect(store.save([{ id: 'm', baseRev: null, content: { members: [member('d'), member('e')] } }])).rejects.toThrow('revision 2');
    expect(await store.save([{ id: 'm', baseRev: 2, content: null }])).toEqual([]);
    expect(heard.map((event) => event.event)).toEqual(['canvas.mainCanvasesChanged', 'canvas.mainCanvasesChanged', 'canvas.mainCanvasesChanged']);
});

test('a canvas stands on one main canvas, and moves to another in one save', async () => {
    const store = storeWith();
    await store.save([
        { id: 'one', baseRev: null, content: { members: [member('a'), member('b'), member('c')] } },
        { id: 'two', baseRev: null, content: { members: [member('d'), member('a', 'api')] } }
    ]);
    const members = [member('d'), member('a', 'api'), member('c')];
    const joining: MainCanvasChange = { id: 'two', baseRev: 1, content: { members } };

    await expect(store.save([joining])).rejects.toThrow('already stands on a main canvas');
    await expect(store.save([{ id: 'three', baseRev: null, content: { members: [member('e'), member('e')] } }])).rejects.toThrow('already stands');
    // The first change of a save that is refused does not land either.
    await expect(
        store.save([
            { id: 'one', baseRev: 1, content: null },
            { id: 'two', baseRev: 9, content: { members } }
        ])
    ).rejects.toThrow('revision 1');
    expect(store.list().map(({ id, rev }) => [id, rev])).toEqual([
        ['one', 1],
        ['two', 1]
    ]);

    const saved = await store.save([{ id: 'one', baseRev: 1, content: { members: [member('a'), member('b')] } }, joining]);
    expect(saved.map(({ members }) => members.length)).toEqual([2, 3]);
});

test('only a canvas that joins has to exist', async () => {
    const missing: string[] = [];
    const store = storeWith(missing);
    await store.save([{ id: 'm', baseRev: null, content: { members: [member('a'), member('b')] } }]);
    missing.push('a', 'z');

    await expect(store.save([{ id: 'm', baseRev: 1, content: { members: [member('a'), member('b'), member('z')] } }])).rejects.toThrow(
        'No project here has a canvas z'
    );
    expect(await store.save([{ id: 'm', baseRev: 1, content: { members: [{ ...member('a'), x: 40 }, member('b')] } }])).toMatchObject([{ rev: 2 }]);
});

test('main canvases survive a restart, with what a newer release wrote on them', async () => {
    const home = await newHome();
    const members = [{ ...member('a'), tint: 'red' }, member('b')];
    await storeWith([], home).save([{ id: 'm', baseRev: null, content: { members, lines: [{ id: 'l' }] } }]);

    expect(JSON.parse(await readFile(join(home, 'main-canvases.json'), 'utf8'))).toEqual({
        mainCanvases: [{ id: 'm', rev: 1, members, lines: [{ id: 'l' }] }]
    });
    expect(storeWith([], home).list()).toMatchObject([{ id: 'm', members: [{ tint: 'red' }, {}], lines: [{ id: 'l' }] }]);
});

test('nodes of its own come with a ground the machine names, which no save changes', async () => {
    const store = storeWith();
    const members = [member('a'), member('b')];
    await store.save([{ id: 'm', baseRev: null, content: { members, ground: { projectId: 'shop', viewId: 'a' } } }]);
    expect(store.list()[0]!.ground).toBeUndefined();

    expect(await store.makeGround('m')).toMatchObject([{ rev: 2, ground: GROUND }]);
    expect(await store.makeGround('m')).toMatchObject([{ rev: 2, ground: GROUND }]);
    expect(await store.save([{ id: 'm', baseRev: 2, content: { name: 'Checkout', members } }])).toMatchObject([{ rev: 3, name: 'Checkout', ground: GROUND }]);
    await expect(store.makeGround('gone')).rejects.toThrow('No main canvas gone');
});

test('a main canvas ends only once its ground did, and a save that is refused ends none', async () => {
    const ended: string[] = [];
    let failing = true;
    const store = storeWith([], undefined, {
        ...NO_GROUNDS,
        end: async (id) => {
            if (failing) {
                throw new Error('The disk is full');
            }

            ended.push(id);
        }
    });
    await store.save([{ id: 'm', baseRev: null, content: { members: [member('a'), member('b')] } }]);
    await store.makeGround('m');

    await expect(store.save([{ id: 'm', baseRev: 2, content: null }])).rejects.toThrow('The disk is full');
    expect(store.list()).toHaveLength(1);

    failing = false;
    await expect(store.save([{ id: 'm', baseRev: 1, content: null }])).rejects.toThrow('revision 2');
    expect(ended).toEqual([]);

    // The second one waits for the first and then finds nothing to end.
    const both = await Promise.allSettled([store.save([{ id: 'm', baseRev: 2, content: null }]), store.save([{ id: 'm', baseRev: 2, content: null }])]);
    expect(both.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    expect(ended).toEqual(['m']);
});
