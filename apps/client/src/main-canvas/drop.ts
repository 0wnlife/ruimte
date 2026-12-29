import type { MainCanvas } from '@ruimte/contracts';
import { isMeasured, type Camera, type Point } from '@/canvas-model/math';
import { canJoin } from '@/main-canvas/targets';
import { loadedCanvas } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { useProject } from '@/state/project';
import { draggingWholeCell } from '@/surface/view-drag';

/* Where a canvas was dropped, in pixels of the area the main canvas fills. */
export interface CanvasDrop {
    pointer: Point;
    /* The corner of the cell of the canvas it was dropped on. */
    cell: Point;
    area: { w: number; h: number };
}

/* The camera that leaves the canvas dropped on where it stands on screen, as the first one of its main canvas. */
export function cameraAfter(viewId: string, { cell }: CanvasDrop): Camera | null {
    const canvas = loadedCanvas(viewId);

    if (canvas === null || !isMeasured(canvas.viewport)) {
        return null;
    }

    return { ...canvas.camera, x: canvas.camera.x + cell.x, y: canvas.camera.y + cell.y };
}

/* The canvas a drag of this view would put on the main canvas; null for a drag it cannot take. */
export function canvasJoining(mainCanvas: MainCanvas, viewId: string | null): string | null {
    const projectId = useProject.getState().current?.projectId;
    const view = useDocument.getState().views.find((candidate) => candidate.id === viewId);

    if (projectId === undefined || view?.kind !== 'canvas' || draggingWholeCell() || !canJoin(mainCanvas, projectId, view.id)) {
        return null;
    }

    return view.id;
}
