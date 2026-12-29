import { canvasFrame, isCanvasView, isSameCanvas, shiftedFrame } from '@ruimte/contracts';
import type { MainCanvasHost } from '../agent-calls/host.ts';
import type { MainCanvasStore } from '../projects/main-canvas-store.ts';
import type { ProjectIndex } from '../projects/project-index.ts';

interface MainCanvasFramesDeps {
    mainCanvases: Pick<MainCanvasStore, 'list'>;
    index: Pick<ProjectIndex, 'viewsOf'>;
}

/* The frames an agent on a main canvas itself places around, measured as a client draws them. */
export function mainCanvasFrames({ mainCanvases, index }: MainCanvasFramesDeps): MainCanvasHost {
    return {
        framesAround: (projectId, canvasId) => {
            const members =
                mainCanvases.list().find(({ ground }) => ground !== undefined && isSameCanvas(ground, { projectId, viewId: canvasId }))?.members ?? [];

            return members.map((member) => {
                const canvas = index.viewsOf(member.projectId)?.find((view) => view.id === member.viewId);

                // One that cannot be read still stands there, and a client draws it with the least frame.
                return shiftedFrame(canvasFrame(canvas !== undefined && isCanvasView(canvas) ? canvas : null), member);
            });
        }
    };
}
