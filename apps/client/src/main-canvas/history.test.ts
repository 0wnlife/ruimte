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

function takenApart(): MainCanvasHistory {
    const history = new MainCanvasHistory();
    history.add({ changes: stepOf([STANDING], takeApart([STANDING], STANDING.id)!), projectId: 'shop', shown: null });

    return history;
}

test('undo makes the main canvas again and redo takes it apart again', () => {
    const history = takenApart();
    const undo = history.take('undo', []);

    expect(undo).toMatchObject({ kind: 'changes', changes: [{ id: 'both', baseRev: null, content: { members: STANDING.members } }] });

    if (undo.kind === 'changes') {
        history.moved('undo', undo.step);
    }

    expect(history.take('undo', []).kind).toBe('nothing');
    expect(history.take('redo', [{ ...STANDING, rev: 9 }])).toMatchObject({ kind: 'changes', changes: [{ id: 'both', baseRev: 9, content: null }] });
});

test('a step something else overtook is let go, so the next press goes on to the one before it', () => {
    const history = takenApart();

    expect(history.take('undo', [STANDING]).kind).toBe('overtaken');
    expect(history.take('undo', []).kind).toBe('nothing');
});

test('a toast takes back its own step, and nothing once the undo key did', () => {
    const history = takenApart();
    const undo = history.take('undo', []);

    if (undo.kind !== 'changes') {
        throw new Error('There is a step to undo.');
    }

    history.moved('undo', undo.step);

    expect(history.take('undo', [STANDING], undo.step).kind).toBe('nothing');
});
