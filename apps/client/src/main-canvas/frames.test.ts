import { describe, expect, test } from 'bun:test';
import { intersects } from '@/canvas-model/math';
import { terminalNode } from '../../testing/project-fixtures';
import { besideAll, frameOf, placeBeside, shifted } from './frames.ts';

const FRAME = { x: 0, y: 0, w: 480, h: 320 };

describe('the frame of a canvas', () => {
    test('stands around what the canvas holds, and has a size of its own when it holds nothing', () => {
        const node = { ...terminalNode('one', 100, 200), w: 900, h: 600 };

        expect(frameOf({ nodes: [node], texts: [], lines: [] })).toEqual({ x: 52, y: 152, w: 996, h: 696 });
        expect(frameOf({ nodes: [], texts: [], lines: [] })).toEqual(FRAME);
        expect(frameOf(null)).toEqual(FRAME);
    });
});

describe('a canvas that joins', () => {
    test('stands where it was dropped when there is room, on the grid', () => {
        expect(placeBeside(FRAME, { x: 803, y: 5 }, [FRAME])).toEqual({ x: 800, y: 8 });
    });

    test('moves to the nearest free place when it would cover another', () => {
        expect(placeBeside(FRAME, { x: 400, y: 0 }, [FRAME])).toEqual({ x: 576, y: 0 });
        expect(placeBeside(FRAME, { x: 0, y: 300 }, [FRAME])).toEqual({ x: 0, y: 416 });
        expect(placeBeside(FRAME, { x: -400, y: 0 }, [FRAME])).toEqual({ x: -576, y: 0 });
    });

    test('covers none of several frames, also when its own origin is not its corner', () => {
        const frame = { x: -130, y: 70, w: 700, h: 500 };
        const others = [FRAME, shifted(FRAME, { x: 600, y: 0 }), shifted(FRAME, { x: 0, y: 440 })];
        const at = placeBeside(frame, { x: 300, y: 100 }, others);

        expect(others.some((other) => intersects(shifted(frame, at), other))).toBe(false);
    });

    test('goes to the right of everything without a pointer to say where', () => {
        expect(besideAll(FRAME, [FRAME, shifted(FRAME, { x: 600, y: 0 })])).toEqual({ x: 1176, y: 0 });
        expect(besideAll(FRAME, [])).toEqual({ x: 0, y: 0 });
    });
});
