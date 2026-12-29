import { EmptySchema } from '@adecore/agent-contracts/protocol';
import { z } from 'zod';
import type { NodeRect } from './node-defaults.ts';
import { contentRect } from './project-views.ts';
import { isDesignPath, ProjectIdSchema, type ProjectCanvasView, type ProjectNode } from './project.ts';

/* A canvas by itself does not need a main canvas, so one with fewer members does not exist. */
export const MAIN_CANVAS_MIN_MEMBERS = 2;
export const MAIN_CANVAS_MAX_MEMBERS = 50;

/* A canvas on a main canvas. A view id alone names no canvas, since two projects may each have one called `main`. */
export const MainCanvasMemberSchema = z.looseObject({
    projectId: ProjectIdSchema,
    viewId: z.string().min(1).max(256),
    // Where the canvas's own origin lies on the main canvas.
    x: z.number(),
    y: z.number()
});
export type MainCanvasMember = z.infer<typeof MainCanvasMemberSchema>;

/* What a person decides about a main canvas. */
export const MainCanvasContentSchema = z.looseObject({
    // Absent until a person gives one; a client then names it after its members.
    name: z.string().trim().min(1).max(200).optional(),
    // In the order they joined.
    members: z.array(MainCanvasMemberSchema).min(MAIN_CANVAS_MIN_MEMBERS).max(MAIN_CANVAS_MAX_MEMBERS)
});
export type MainCanvasContent = z.infer<typeof MainCanvasContentSchema>;

export const MainCanvasIdSchema = z.string().min(1).max(256);

/* The canvas that holds the nodes a person put on the main canvas itself, in the machine's Chats project (`isGroundView`). */
export const MainCanvasGroundSchema = z.object({ projectId: ProjectIdSchema, viewId: z.string().min(1).max(256) });
export type MainCanvasGround = z.infer<typeof MainCanvasGroundSchema>;

/*
 * Several canvases a person put on one plane. It has no project of its own and the machine keeps it: no
 * project file names it, and each canvas stays in the file it is stored in.
 */
export const MainCanvasSchema = MainCanvasContentSchema.extend({
    id: MainCanvasIdSchema,
    // Goes up with every change; a change against another rev is refused (`rev-conflict`).
    rev: z.number().int().positive(),
    // Absent until the first node goes on the main canvas itself. Only the machine sets it, so a save that names one changes nothing.
    ground: MainCanvasGroundSchema.optional()
});
export type MainCanvas = z.infer<typeof MainCanvasSchema>;

export const MainCanvasListSchema = z.object({ mainCanvases: z.array(MainCanvasSchema) });

/*
 * One main canvas as it has to become. A null `baseRev` makes a new one, a null `content` takes it apart. `confirmed` then
 * names every node, text and line of the main canvas itself the person was asked about; with anything else on it the machine
 * changes nothing (`ground-changed`), so nothing closes that no question named.
 */
export const MainCanvasChangeSchema = z.union([
    z.object({ id: MainCanvasIdSchema, baseRev: z.null(), content: MainCanvasContentSchema }),
    z.object({ id: MainCanvasIdSchema, baseRev: z.number().int().positive(), content: MainCanvasContentSchema }),
    z.object({ id: MainCanvasIdSchema, baseRev: z.number().int().positive(), content: z.null(), confirmed: z.array(z.string().min(1)).optional() })
]);
export type MainCanvasChange = z.infer<typeof MainCanvasChangeSchema>;

export const MainCanvasSavePayloadSchema = z.object({
    // All of them or none, so a canvas that goes from one main canvas to another is never in both or in neither.
    changes: z.array(MainCanvasChangeSchema).min(1).max(20)
});

/*
 * Whether a node of the main canvas itself goes on in Chats when the main canvas ends; any other closes. The machine that
 * ends it and the confirmation that names what closes both ask this.
 */
export function outlivesMainCanvas(node: Pick<ProjectNode, 'kind' | 'path' | 'machine'>): boolean {
    // Chats keeps conversations of this machine alone: a chat bound to another one is a node of a canvas and never a view.
    if (node.machine !== undefined) {
        return false;
    }

    // A design is the chats that work on its folder, so one without a folder has nothing to go on with.
    return node.kind === 'chat' || (node.kind === 'design' && node.path !== undefined && isDesignPath(node.path));
}

/* Every canvas whose nodes stand on a main canvas: its members, then the one that holds the nodes of the main canvas itself. */
export function canvasesOn({ members, ground }: Pick<MainCanvas, 'members' | 'ground'>): MainCanvasGround[] {
    return ground === undefined ? members : [...members, ground];
}

export function isSameCanvas(one: MainCanvasGround, other: MainCanvasGround): boolean {
    return one.projectId === other.projectId && one.viewId === other.viewId;
}

/* The main canvas the nodes of this canvas stand on, as one of its canvases or on the main canvas itself; null for none. */
export function mainCanvasUnder(mainCanvases: readonly MainCanvas[], canvas: MainCanvasGround): MainCanvas | null {
    return mainCanvases.find((mainCanvas) => canvasesOn(mainCanvas).some((other) => isSameCanvas(other, canvas))) ?? null;
}

/* The room around what a canvas holds, and the least size of its frame, which is what an empty canvas gets. */
const FRAME_MARGIN = 48;
const LEAST_FRAME = { w: 480, h: 320 };

/*
 * The frame of a canvas on a main canvas, in the canvas's own coordinates: around everything on it, so it grows with the
 * canvas and nothing stores its size. Null stands for a canvas that cannot be read, which gets the least frame.
 */
export function canvasFrame(content: Pick<ProjectCanvasView, 'nodes' | 'texts' | 'lines'> | null): NodeRect {
    const rect = content === null ? null : contentRect(content);

    if (rect === null) {
        return { x: 0, y: 0, ...LEAST_FRAME };
    }

    return {
        x: rect.x - FRAME_MARGIN,
        y: rect.y - FRAME_MARGIN,
        w: Math.max(LEAST_FRAME.w, rect.w + FRAME_MARGIN * 2),
        h: Math.max(LEAST_FRAME.h, rect.h + FRAME_MARGIN * 2)
    };
}

/* A frame of a canvas where the canvas stands on the main canvas. */
export function shiftedFrame(frame: NodeRect, by: { x: number; y: number }): NodeRect {
    return { ...frame, x: frame.x + by.x, y: frame.y + by.y };
}

export const MAIN_CANVAS_REQUEST_SCHEMAS = {
    'canvas.mainCanvases': { payload: EmptySchema, result: MainCanvasListSchema },
    // Answers every main canvas as it stands after the save.
    'canvas.saveMainCanvases': { payload: MainCanvasSavePayloadSchema, result: MainCanvasListSchema },
    // Makes the ground of a main canvas when it has none. Answers every main canvas, this one with its `ground`.
    'canvas.makeGround': { payload: z.object({ id: MainCanvasIdSchema }), result: MainCanvasListSchema }
} as const;

export const MAIN_CANVAS_EVENT_SCHEMAS = {
    // Every main canvas of the machine, to every client, after each save.
    'canvas.mainCanvasesChanged': MainCanvasListSchema
} as const;
