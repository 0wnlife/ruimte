import { expect, test } from 'bun:test';
import { canvasFrame, shiftedFrame } from './main-canvas.ts';

const LEAST = { x: 0, y: 0, w: 480, h: 320 };

test('the frame of a canvas stands around what it holds, and has a size of its own when it holds nothing or cannot be read', () => {
    const node = { id: 'one', kind: 'terminal' as const, title: 'one', x: 100, y: 200, w: 900, h: 600 };

    expect(canvasFrame({ nodes: [node], texts: [], lines: [] })).toEqual({ x: 52, y: 152, w: 996, h: 696 });
    expect(canvasFrame({ nodes: [], texts: [], lines: [] })).toEqual(LEAST);
    expect(canvasFrame(null)).toEqual(LEAST);
    expect(shiftedFrame(LEAST, { x: 600, y: -40 })).toEqual({ x: 600, y: -40, w: 480, h: 320 });
});
