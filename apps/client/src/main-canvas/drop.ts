import type { MainCanvas } from '@ruimte/contracts';
import { isMeasured, type Camera, type Point } from '@/canvas-model/math';
import type { CanvasRef } from '@/main-canvas/rules';
import { canJoin } from '@/main-canvas/targets';
import { loadedCanvas } from '@/state/canvas';
import { placeOf } from '@/state/places';
import { draggedInProject, draggingWholeCell } from '@/surface/view-drag';

/* Where a canvas was dropped, in pixels of the area the main canvas fills. */
export interface CanvasDrop {
    pointer: Point;
    /* The corner of the cell of the canvas it was dropped on. */
    cell: Point;
    area: { w: number; h: number };
}

/* The camera that leaves the canvas dropped on where it stands on screen, as the first one of its main canvas. */
export function cameraAfter({ projectId, viewId }: CanvasRef, { cell }: CanvasDrop): Camera | null {
    const place = placeOf(projectId);
    const canvas = place === null ? null : loadedCanvas(viewId, place.canvases);

    if (canvas === null || !isMeasured(canvas.viewport)) {
        return null;
    }

    return { ...canvas.camera, x: canvas.camera.x + cell.x, y: canvas.camera.y + cell.y };
}

/* The canvas that is dragged, whichever project it is of; null while it is another view, or the bar of a cell with every tab in it. */
export function draggedCanvas(): CanvasRef | null {
    const dragged = draggedInProject();

    if (dragged === null || draggingWholeCell()) {
        return null;
    }

    const place = placeOf(dragged.projectId);
    const isCanvas = place === null || place.document.getState().views.some((view) => view.id === dragged.viewId && view.kind === 'canvas');

    return isCanvas ? dragged : null;
}

/* The canvas a drop would put on the main canvas; null for a drag it cannot take. */
export function canvasJoining(mainCanvas: MainCanvas): CanvasRef | null {
    const canvas = draggedCanvas();

    return canvas !== null && canJoin(mainCanvas, canvas) ? canvas : null;
}
