import { beforeEach, expect, test } from 'bun:test';
import type { MainCanvas, MainCanvasChange } from '@ruimte/contracts';
import { place, takeApart } from '@/main-canvas/rules';
import { MainCanvasSaves } from '@/main-canvas/saves';
import { useMainCanvases } from '@/state/main-canvases';
import { useToasts } from '@/state/toasts';
import { TransportError, type Transport } from '@/transport-api/transport';

const STANDING: MainCanvas = {
    id: 'both',
    rev: 1,
    members: [
        { projectId: 'shop', viewId: 'front', x: 0, y: 0 },
        { projectId: 'shop', viewId: 'back', x: 600, y: 0 }
    ]
};
const FROM = { projectId: 'shop', shown: null };
const BACK = { projectId: 'shop', viewId: 'back' };

/* A machine that takes every save, until `refusal` says otherwise. */
function machine(endpointId: string) {
    let mainCanvases: MainCanvas[] = [STANDING];
    let refusal: TransportError | null = null;
    useMainCanvases.getState().receive(endpointId, mainCanvases);

    const request = async (_type: string, { changes }: { changes: MainCanvasChange[] }) => {
        if (refusal !== null) {
            throw refusal;
        }

        for (const { id, baseRev, content } of changes) {
            const others = mainCanvases.filter((candidate) => candidate.id !== id);
            mainCanvases = content === null ? others : [...others, { ...content, id, rev: (baseRev ?? 0) + 1 }];
        }

        return { mainCanvases };
    };

    return {
        saves: new MainCanvasSaves(endpointId, { request } as unknown as Transport),
        list: () => mainCanvases,
        refuse: (code: string | null) => {
            refusal = code === null ? null : new TransportError(code, 'No');
        }
    };
}

beforeEach(() => {
    useMainCanvases.setState({ byEndpoint: {} });
});

test('a step the machine will never take is let go, so the next undo reaches the one before it', async () => {
    const { saves, list, refuse } = machine('here');
    await saves.save((all) => place(all, 'both', BACK, { x: 900, y: 0 }), FROM);
    await saves.save((all) => place(all, 'both', BACK, { x: 1200, y: 0 }), FROM);

    refuse('canvas-not-found');
    expect(await saves.move('undo', { on: 'both' })).toBeNull();
    expect(useToasts.getState().toasts.at(-1)?.title).toBe('Could not undo this step');

    // The step before it was made on another place of the canvas, so it is overtaken and goes as well.
    refuse(null);
    expect(await saves.move('undo', { on: 'both' })).toBeNull();
    expect(list()[0]!.members[1]!.x).toBe(1200);
});

test('a step that did not reach the machine can be taken back later', async () => {
    const { saves, list, refuse } = machine('here');
    await saves.save((all) => takeApart(all, 'both'), FROM);

    refuse('disconnected');
    expect(await saves.move('undo', { on: 'both' })).toBeNull();

    refuse(null);
    expect(await saves.move('undo', { on: 'both' })).not.toBeNull();
    expect(list().map(({ id }) => id)).toEqual(['both']);
});

test('two moves in a row are saved one after the other', async () => {
    const { saves, list } = machine('here');
    await Promise.all([
        saves.save((all) => place(all, 'both', BACK, { x: 900, y: 0 }), FROM),
        saves.save((all) => place(all, 'both', BACK, { x: 1200, y: 0 }), FROM)
    ]);

    expect(list()[0]).toMatchObject({ rev: 3, members: [{ x: 0 }, { x: 1200 }] });
});

test('a machine that does not answer holds up no other', async () => {
    const silent = new MainCanvasSaves('silent', { request: () => new Promise(() => undefined) } as unknown as Transport);
    const { saves } = machine('here');
    useMainCanvases.getState().receive('silent', [STANDING]);
    void silent.save((all) => takeApart(all, 'both'), FROM);

    expect(await saves.save((all) => takeApart(all, 'both'), FROM)).not.toBeNull();
});
