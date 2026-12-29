import i18next from 'i18next';
import { defineBehaviors, type Command } from '@/commands/behavior';
import type { CommandMoment } from '@/commands/moment';
import { combineCanvases, joinMainCanvas, leaveMainCanvas, mainCanvasOf, offersMainCanvases, takeMainCanvasApart } from '@/main-canvas/actions';
import { renameMainCanvasDialog } from '@/main-canvas/dialog';
import { currentNameOf } from '@/main-canvas/names';
import { combineTargetsOf } from '@/main-canvas/targets';
import { useDocument } from '@/state/document';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { useProject } from '@/state/project';

function shownId(): string | null {
    return useDocument.getState().plane?.id ?? null;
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

            return view !== null && mainCanvasOf(view.id) !== null && { hint: view.name };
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
    if (view === null || projectId === undefined) {
        return [];
    }
    const mainCanvases = mainCanvasesOf(useMainCanvases.getState(), moment.endpointId);
    const targets = combineTargetsOf(view.id, projectId, moment.document.views, mainCanvases);
    const row = (id: string, name: string, run: () => void): Command => ({
        id: `main-canvas-combine-${id}`,
        label: i18next.t('canvas:mainCanvas.combineWithNamed', { name }),
        hint: view.name,
        run
    });

    return [
        ...targets.canvases.map((target) => row(target.id, target.name, () => void combineCanvases(view.id, target.id))),
        ...targets.mainCanvases.map((target) => row(target.id, currentNameOf(target), () => void joinMainCanvas(target.id, view.id)))
    ];
}
