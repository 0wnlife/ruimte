import { beforeEach, expect, test } from 'bun:test';
import type { MainCanvas } from '@ruimte/contracts';
import type { Transport, TransportStatus } from '@/transport-api/transport';
import { settleAll } from '../../testing/settle';
import { mainCanvasesOf, mainCanvasHolding, saveMainCanvases, useMainCanvases, watchMainCanvases } from './main-canvases.ts';

const SHOP: MainCanvas = {
    id: 'main-1',
    rev: 1,
    members: [
        { projectId: 'shop', viewId: 'main', x: 0, y: 0 },
        { projectId: 'shop', viewId: 'ideas', x: 900, y: 0 }
    ]
};

function machine(answer: (type: string, payload: unknown) => Promise<unknown>) {
    let change = (_list: { mainCanvases: MainCanvas[] }): void => undefined;
    let tellStatus = (_status: TransportStatus): void => undefined;
    const transport = {
        status: 'open',
        on: (_event: string, listener: typeof change) => {
            change = listener;
            return () => undefined;
        },
        subscribeStatus: (listener: typeof tellStatus) => {
            tellStatus = listener;
            return () => undefined;
        },
        request: answer
    } as unknown as Transport;
    return { transport, change: (mainCanvases: MainCanvas[]) => change({ mainCanvases }), tellStatus: (status: TransportStatus) => tellStatus(status) };
}

function held(): readonly MainCanvas[] {
    return mainCanvasesOf(useMainCanvases.getState(), 'here');
}

beforeEach(() => {
    useMainCanvases.setState({ byEndpoint: {} });
});

test('the list is read on every fresh link and follows each change', async () => {
    const { transport, change, tellStatus } = machine(async () => ({ mainCanvases: [SHOP] }));
    const stop = watchMainCanvases('here', transport, () => true);
    await settleAll();
    expect(held()).toEqual([SHOP]);

    change([]);
    expect(held()).toEqual([]);

    tellStatus('closed');
    tellStatus('open');
    await settleAll();
    expect(held()).toEqual([SHOP]);

    stop();
    expect(useMainCanvases.getState().byEndpoint).toEqual({});
});

test('a change that came while the list was on its way stands', async () => {
    let answer = (_list: unknown): void => undefined;
    const { transport, change } = machine(() => new Promise((resolve) => (answer = resolve)));
    watchMainCanvases('here', transport, () => true);
    change([SHOP]);
    answer({ mainCanvases: [] });
    await settleAll();

    expect(held()).toEqual([SHOP]);
});

test('a machine that keeps no main canvases is asked for none', async () => {
    const asked: string[] = [];
    const { transport } = machine(async (type) => void asked.push(type));
    watchMainCanvases('here', transport, () => false);
    await settleAll();

    expect(asked).toEqual([]);
});

test('a save shows what the machine answered, and a refused one leaves the list', async () => {
    const { transport } = machine(async () => ({ mainCanvases: [SHOP] }));
    const { rev: _rev, id, ...content } = SHOP;
    await saveMainCanvases('here', transport, [{ id, baseRev: null, content }]);
    expect(held()).toEqual([SHOP]);

    const refusing = machine(async () => Promise.reject(new Error('rev-conflict')));
    await expect(saveMainCanvases('here', refusing.transport, [{ id, baseRev: 1, content: null }])).rejects.toThrow('rev-conflict');
    expect(held()).toEqual([SHOP]);
});

test('a canvas is found by its project as well, since two projects may both have a view called main', () => {
    expect(mainCanvasHolding([SHOP], 'shop', 'main')).toBe(SHOP);
    expect(mainCanvasHolding([SHOP], 'api', 'main')).toBeNull();
});
