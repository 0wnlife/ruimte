import { expect, test } from 'bun:test';
import type { MainCanvas } from '@ruimte/contracts';
import { MainCanvasHistory } from '@/main-canvas/history';
import { stepOf, takeApart } from '@/main-canvas/rules';

const STANDING: MainCanvas = {
    id: 'both',
    rev: 2,
    members: [
        { projectId: 'shop', viewId: 'front', x: 0, y: 0 },
        { projectId: 'shop', viewId: 'back', x: 600, y: 0 }
    ]
};

const ON = { on: STANDING.id };

function takenApart(): MainCanvasHistory {
    const history = new MainCanvasHistory();
    history.add({ changes: stepOf([STANDING], takeApart([STANDING], STANDING.id)!), projectId: 'shop', shown: null });

    return history;
}

test('undo makes the main canvas again and redo takes it apart again', () => {
    const history = takenApart();
    const undo = history.take('undo', [], ON);

    expect(undo).toMatchObject({ kind: 'changes', changes: [{ id: 'both', baseRev: null, content: { members: STANDING.members } }] });

    if (undo.kind === 'changes') {
        history.moved('undo', undo.step);
    }

    expect(history.take('undo', [], ON).kind).toBe('nothing');
    expect(history.take('redo', [{ ...STANDING, rev: 9 }], ON)).toMatchObject({ kind: 'changes', changes: [{ id: 'both', baseRev: 9, content: null }] });
});

test('a step something else overtook is let go, so the next press goes on to the one before it', () => {
    const history = takenApart();

    expect(history.take('undo', [STANDING], ON).kind).toBe('overtaken');
    expect(history.take('undo', [], ON).kind).toBe('nothing');
});

test('a toast takes back its own step, and nothing once the undo key did', () => {
    const history = takenApart();
    const undo = history.take('undo', [], ON);

    if (undo.kind !== 'changes') {
        throw new Error('There is a step to undo.');
    }

    history.moved('undo', undo.step);

    expect(history.take('undo', [STANDING], { step: undo.step }).kind).toBe('nothing');
});

test('a new step on another main canvas leaves the redo of this one alone, and one on this one ends it', () => {
    const other: MainCanvas = { ...STANDING, id: 'other' };
    const apart = (mainCanvas: MainCanvas) => ({ changes: stepOf([mainCanvas], takeApart([mainCanvas], mainCanvas.id)!), projectId: 'shop', shown: null });
    const history = takenApart();
    const undo = history.take('undo', [], ON);

    if (undo.kind !== 'changes') {
        throw new Error('There is a step to undo.');
    }

    history.moved('undo', undo.step);
    history.add(apart(other));
    expect(history.take('redo', [STANDING], ON)).toMatchObject({ kind: 'changes', step: undo.step });

    history.add(apart(STANDING));
    expect(history.take('redo', [STANDING], ON).kind).toBe('nothing');
});

test('the key takes back the newest step of the main canvas on screen, not one made on another', () => {
    const other: MainCanvas = { ...STANDING, id: 'other', members: STANDING.members.map((member) => ({ ...member, projectId: 'api' })) };
    const history = takenApart();
    history.add({ changes: stepOf([other], takeApart([other], other.id)!), projectId: 'api', shown: null });

    expect(history.take('undo', [], ON)).toMatchObject({ kind: 'changes', changes: [{ id: 'both' }] });
    expect(history.take('undo', [], { on: 'other' })).toMatchObject({ kind: 'changes', changes: [{ id: 'other' }] });
    expect(history.take('undo', [], { on: 'third' }).kind).toBe('nothing');
});
