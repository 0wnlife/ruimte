import { isShownCanvasView } from '@ruimte/contracts';
import i18next from 'i18next';
import { defineBehaviors, type Command } from '@/commands/behavior';
import type { CommandMoment } from '@/commands/moment';
import { combineCanvases, joinMainCanvas, leaveMainCanvas, mainCanvasOf, offersMainCanvases, takeMainCanvasApart } from '@/main-canvas/actions';
import { renameMainCanvasDialog } from '@/main-canvas/dialog';
import { canvasKeyOf } from '@/main-canvas/members';
import { currentNameOf } from '@/main-canvas/names';
import { canvasesOnPage, combineTargetsOf } from '@/main-canvas/targets';
import { defaultDocumentStore, useDocument } from '@/state/document';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { viewsByProjectNow } from '@/state/places';
import { useProject } from '@/state/project';

function shownId(): string | null {
    return defaultDocumentStore.getState().plane?.id ?? null;
}

export const MAIN_CANVAS_BEHAVIORS = defineBehaviors({
    'main-canvas-remove': {
        run: () => {
            const { activeViewId } = useDocument.getState();
            const projectId = useProject.getState().current?.projectId;
            if (activeViewId !== null && projectId !== undefined) {
                void leaveMainCanvas({ projectId, viewId: activeViewId });
            }
        },
        offered: (moment) => {
            const view = moment.onCanvas && offersMainCanvases() ? moment.activeView : null;
            const projectId = useProject.getState().current?.projectId;

            return view !== null && projectId !== undefined && mainCanvasOf({ projectId, viewId: view.id }) !== null && { hint: view.name };
        }
    },
    'main-canvas-rename': {
        run: () => renameMainCanvasDialog.set(shownId()),
        offered: () => shownId() !== null
    },
    'main-canvas-take-apart': {
        run: () => {
            const id = shownId();
            if (id !== null) {
                void takeMainCanvasApart(id);
            }
        },
        offered: () => shownId() !== null
    }
});

/* Combining the canvas with the focus is one command per target, since the palette has no second step. */
export function combinePaletteRows(moment: CommandMoment): Command[] {
    const view = moment.onCanvas && offersMainCanvases() ? moment.activeView : null;
    const projectId = useProject.getState().current?.projectId;
    if (view === null || !isShownCanvasView(view) || projectId === undefined) {
        return [];
    }
    const mainCanvases = mainCanvasesOf(useMainCanvases.getState(), moment.endpointId);
    const canvas = { projectId, viewId: view.id };
    const targets = combineTargetsOf(canvas, canvasesOnPage(viewsByProjectNow()), mainCanvases);
    const row = (id: string, name: string, run: () => void): Command => ({
        id: `main-canvas-combine-${id}`,
        label: i18next.t('canvas:mainCanvas.combineWithNamed', { name }),
        hint: view.name,
        run
    });

    return [
        ...targets.canvases.map((target) => row(canvasKeyOf(target), target.name, () => void combineCanvases(canvas, target))),
        ...targets.mainCanvases.map((target) => row(target.id, currentNameOf(target), () => void joinMainCanvas(target.id, canvas)))
    ];
}
