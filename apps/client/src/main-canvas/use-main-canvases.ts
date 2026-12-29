import type { MainCanvas } from '@ruimte/contracts';
import { useEndpointId } from '@/state/current-endpoint';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { useProject } from '@/state/project';
import { auxWindowId } from '@/state/window-target';
import { useMachineAnswers } from '@/transport/features';

/* The main canvases of the machine on screen. */
export function useMainCanvasList(): readonly MainCanvas[] {
    const endpointId = useEndpointId();

    return useMainCanvases((state) => mainCanvasesOf(state, endpointId));
}

export function useMainCanvas(id: string): MainCanvas | null {
    return useMainCanvasList().find((mainCanvas) => mainCanvas.id === id) ?? null;
}

export function useProjectId(): string | null {
    return useProject((state) => state.current?.projectId ?? null);
}

/* `offersMainCanvases` for a component. */
export function useOffersMainCanvases(): boolean {
    const answers = useMachineAnswers(useEndpointId(), 'canvas.saveMainCanvases');

    return answers && auxWindowId() === null;
}
