import { describe, expect, test } from 'bun:test';
import type { MainCanvas, MainCanvasChange, MainCanvasMember } from '@ruimte/contracts';
import { combine, join, leave, nameOfMainCanvas, place, rename, reversed, stepOf, takeApart, undoing } from './rules.ts';

function member(viewId: string, projectId = 'shop', x = 0): MainCanvasMember {
    return { projectId, viewId, x, y: 0 };
}

function mainCanvas(id: string, members: MainCanvasMember[], rest: Partial<MainCanvas> = {}): MainCanvas {
    return { id, rev: 3, members, ...rest };
}

/* What the machine holds after a save. */
function saved(mainCanvases: readonly MainCanvas[], changes: readonly MainCanvasChange[]): MainCanvas[] {
    const changed = new Set(changes.map(({ id }) => id));

    return [
        ...mainCanvases.filter(({ id }) => !changed.has(id)),
        ...changes.flatMap(({ id, baseRev, content }) => (content === null ? [] : [{ ...content, id, rev: (baseRev ?? 0) + 1 }]))
    ];
}

const A = member('a');
const B = member('b');
const C = member('c');
const PAIR = mainCanvas('pair', [A, B]);

describe('combining canvases', () => {
    test('makes a main canvas of two that stand by themselves', () => {
        expect(combine([], 'new', [A, B])).toEqual([{ id: 'new', baseRev: null, content: { members: [A, B] } }]);
    });

    test('takes a canvas off the main canvas it was on, and ends one that keeps a single canvas', () => {
        expect(combine([PAIR], 'new', [C, B])).toEqual([
            { id: 'pair', baseRev: 3, content: null },
            { id: 'new', baseRev: null, content: { members: [C, B] } }
        ]);

        const three = mainCanvas('three', [A, B, member('d')], { name: 'Release' });
        expect(combine([three], 'new', [C, B])[0]).toEqual({ id: 'three', baseRev: 3, content: { name: 'Release', members: [A, member('d')] } });
    });
});

describe('a canvas of a main canvas', () => {
    test('joins after the others, and moves out of the main canvas it was on', () => {
        const other = mainCanvas('other', [C, member('d'), member('e')]);

        expect(join([PAIR, other], 'pair', C)).toEqual([
            { id: 'other', baseRev: 3, content: { members: [member('d'), member('e')] } },
            { id: 'pair', baseRev: 3, content: { members: [A, B, C] } }
        ]);
    });

    test('is not joined twice, though a canvas of another project may have the same id', () => {
        expect(join([PAIR], 'pair', { ...B, x: 900 })).toBeNull();
        expect(join([PAIR], 'pair', member('b', 'api'))).not.toBeNull();
        expect(join([PAIR], 'gone', C)).toBeNull();
    });

    test('does not join a full main canvas', () => {
        const full = mainCanvas(
            'full',
            Array.from({ length: 50 }, (_, i) => member(`view-${i}`))
        );

        expect(join([full], 'full', C)).toBeNull();
    });

    test('leaves, and moves only when it goes somewhere else', () => {
        expect(leave([PAIR], 'pair', A)).toEqual([{ id: 'pair', baseRev: 3, content: null }]);
        expect(leave([PAIR], 'pair', C)).toBeNull();
        expect(place([PAIR], 'pair', B, { x: 0, y: 0 })).toBeNull();
        expect(place([PAIR], 'pair', B, { x: 800, y: 40 })).toEqual([{ id: 'pair', baseRev: 3, content: { members: [A, { ...B, x: 800, y: 40 }] } }]);
    });

    test('leaves alone a canvas that went to another main canvas meanwhile', () => {
        const moved = [mainCanvas('pair', [A, C]), mainCanvas('other', [B, member('d')])];

        expect(leave(moved, 'pair', B)).toBeNull();
        expect(place(moved, 'pair', B, { x: 800, y: 40 })).toBeNull();
    });
});

test('a rename keeps what a newer version stored, and an empty name takes the name away', () => {
    const named = { ...PAIR, name: 'Release', later: true } as MainCanvas;

    expect(rename([named], 'pair', ' Launch ')).toEqual([{ id: 'pair', baseRev: 3, content: { name: 'Launch', later: true, members: [A, B] } as never }]);
    expect(rename([named], 'pair', '')?.[0]?.content).toEqual({ later: true, members: [A, B] } as never);
    expect(rename([named], 'pair', 'Release')).toBeNull();
    expect(rename([PAIR], 'pair', '')).toBeNull();
});

describe('taking a step back', () => {
    test('puts a main canvas back that ended, and makes the step again', () => {
        const before = [PAIR];
        const changes = takeApart(before, 'pair')!;
        const step = stepOf(before, changes);
        const after = saved(before, changes);
        const undo = undoing(after, step)!;

        expect(undo).toEqual([{ id: 'pair', baseRev: null, content: { members: [A, B] } }]);
        expect(undoing(saved(after, undo), reversed(step))).toEqual([{ id: 'pair', baseRev: 1, content: null }]);
    });

    test('puts a canvas back on the main canvas it came from', () => {
        const before = [PAIR, mainCanvas('other', [C, member('d')])];
        const changes = join(before, 'other', B)!;
        const step = stepOf(before, changes);
        const back = saved(saved(before, changes), undoing(saved(before, changes), step)!);

        expect(back.find(({ id }) => id === 'pair')?.members).toEqual([A, B]);
        expect(back.find(({ id }) => id === 'other')?.members).toEqual([C, member('d')]);
    });

    test('is refused once someone else changed the main canvas, or took one of its canvases', () => {
        const before = [PAIR];
        const changes = place(before, 'pair', B, { x: 800, y: 0 })!;
        const step = stepOf(before, changes);
        const renamed = saved(saved(before, changes), rename(saved(before, changes), 'pair', 'Launch')!);
        expect(undoing(renamed, step)).toBeNull();

        const apart = takeApart(before, 'pair')!;
        const elsewhere = saved(saved(before, apart), combine([], 'new', [A, C]));
        expect(undoing(elsewhere, stepOf(before, apart))).toBeNull();
    });
});

describe('the name of a main canvas', () => {
    const nameOf = ({ projectId, viewId }: { projectId: string; viewId: string }) =>
        viewId === 'gone' ? null : { project: projectId, canvas: viewId.toUpperCase() };

    test('is the one a person gave, else the projects in order of joining, each once', () => {
        expect(nameOfMainCanvas({ name: 'Release', members: [A, B] }, nameOf)).toBe('Release');
        expect(nameOfMainCanvas({ members: [A, member('a', 'api'), B] }, nameOf)).toBe('shop + api');
    });

    test('is the canvases when they all have the same project attached', () => {
        expect(nameOfMainCanvas({ members: [A, B, member('gone')] }, nameOf)).toBe('A + B');
    });

    test('says what it is when none of its canvases has a name left', () => {
        expect(nameOfMainCanvas({ members: [member('gone'), member('gone', 'api')] }, nameOf)).toBe('Main canvas');
    });
});
