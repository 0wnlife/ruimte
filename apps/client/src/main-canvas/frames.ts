import { contentRect, type ProjectCanvasView } from '@ruimte/contracts';
import { GRID, intersects, snapToGrid, type Point, type Rect } from '@/canvas-model/math';

/* The room around what a canvas holds, and the least size of its frame, which is what an empty canvas gets. */
const MARGIN = 48;
const LEAST = { w: 480, h: 320 };

/* The room between two frames, which also holds the title over the lower one. */
const GAP = 96;

/* The frame of a canvas in its own coordinates: around everything on it, so it grows with the canvas and nothing stores its size. */
export function frameOf(content: Pick<ProjectCanvasView, 'nodes' | 'texts' | 'lines'> | null): Rect {
    const rect = content === null ? null : contentRect(content);

    if (rect === null) {
        return { x: 0, y: 0, ...LEAST };
    }

    return { x: rect.x - MARGIN, y: rect.y - MARGIN, w: Math.max(LEAST.w, rect.w + MARGIN * 2), h: Math.max(LEAST.h, rect.h + MARGIN * 2) };
}

/* The same frame where the canvas stands on the main canvas. */
export function shifted(frame: Rect, by: Point): Rect {
    return { ...frame, x: frame.x + by.x, y: frame.y + by.y };
}

/* The place that puts the middle of the frame on the point. */
export function centeredOn(frame: Rect, point: Point): Point {
    return { x: point.x - frame.x - frame.w / 2, y: point.y - frame.y - frame.h / 2 };
}

export function contains(outer: Rect, inner: Rect): boolean {
    return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

/* To the next line of the grid, away from the frame a canvas is put beside. */
function up(value: number): number {
    return Math.ceil(value / GRID) * GRID;
}

function down(value: number): number {
    return Math.floor(value / GRID) * GRID;
}

function grown(rect: Rect): Rect {
    // Edges count as touching, so a frame exactly one gap away is clear of this.
    return { x: rect.x - GAP + 1, y: rect.y - GAP + 1, w: rect.w + GAP * 2 - 2, h: rect.h + GAP * 2 - 2 };
}

/*
 * Where a canvas with this frame stands so it covers none of the others: at `wanted` when there is room, else at the
 * nearest place beside one of them. Both are the place of the canvas's own origin, on the grid.
 */
export function placeBeside(frame: Rect, wanted: Point, others: readonly Rect[]): Point {
    const taken = others.map(grown);
    const clear = (at: Point): boolean => !taken.some((other) => intersects(shifted(frame, at), other));
    const start = { x: snapToGrid(wanted.x), y: snapToGrid(wanted.y) };

    if (clear(start)) {
        return start;
    }

    const right = others.map((other) => ({ x: up(other.x + other.w + GAP - frame.x), y: start.y }));
    const left = others.map((other) => ({ x: down(other.x - GAP - frame.w - frame.x), y: start.y }));
    const below = others.map((other) => ({ x: start.x, y: up(other.y + other.h + GAP - frame.y) }));
    const above = others.map((other) => ({ x: start.x, y: down(other.y - GAP - frame.h - frame.y) }));
    const distance = (at: Point): number => Math.hypot(at.x - start.x, at.y - start.y);

    // Beside the outermost of them there is always room, so there is a first.
    return [...right, ...below, ...left, ...above].filter(clear).toSorted((one, other) => distance(one) - distance(other))[0]!;
}

/* The place to the right of everything that is there, for a canvas that joins without a pointer to say where. */
export function besideAll(frame: Rect, others: readonly Rect[]): Point {
    const first = others[0];

    if (first === undefined) {
        return { x: 0, y: 0 };
    }

    const right = Math.max(...others.map((other) => other.x + other.w));

    return placeBeside(frame, { x: right + GAP - frame.x, y: first.y - frame.y }, others);
}
