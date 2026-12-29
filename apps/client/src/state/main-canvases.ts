import type { MainCanvas, MainCanvasChange, MainCanvasMember } from '@ruimte/contracts';
import { create } from 'zustand';
import { fireAndForget, readOnEveryOpen, type Transport } from '@/transport-api/transport';

interface MainCanvasesStore {
    /* By machine, which keeps them; a machine that keeps none has no entry. */
    byEndpoint: Readonly<Record<string, readonly MainCanvas[]>>;

    receive(endpointId: string, mainCanvases: readonly MainCanvas[]): void;
    forget(endpointId: string): void;
}

const NONE: readonly MainCanvas[] = [];

export const useMainCanvases = create<MainCanvasesStore>((set, get) => ({
    byEndpoint: {},
    receive(endpointId, mainCanvases) {
        set({ byEndpoint: { ...get().byEndpoint, [endpointId]: mainCanvases } });
    },
    forget(endpointId) {
        const { [endpointId]: _gone, ...byEndpoint } = get().byEndpoint;
        set({ byEndpoint });
    }
}));

export function mainCanvasesOf(state: Pick<MainCanvasesStore, 'byEndpoint'>, endpointId: string): readonly MainCanvas[] {
    return state.byEndpoint[endpointId] ?? NONE;
}

/* A view id names a canvas only within its project. */
export function isMember(member: MainCanvasMember, projectId: string, viewId: string): boolean {
    return member.projectId === projectId && member.viewId === viewId;
}

/* The one main canvas a canvas stands on, or null for a canvas by itself. */
export function mainCanvasHolding(mainCanvases: readonly MainCanvas[], projectId: string, viewId: string): MainCanvas | null {
    return mainCanvases.find((mainCanvas) => mainCanvas.members.some((member) => isMember(member, projectId, viewId))) ?? null;
}

/* One machine's main canvases: all of them on every fresh link and after every change. `answers` says whether it keeps any. */
export function watchMainCanvases(endpointId: string, transport: Transport, answers: () => boolean): () => void {
    let generation = 0;

    const refresh = (): void => {
        const current = ++generation;

        if (!answers()) {
            useMainCanvases.getState().forget(endpointId);

            return;
        }

        // A failed ask leaves the list as it was; the next open link asks again.
        void fireAndForget(
            'canvas.mainCanvases',
            transport.request('canvas.mainCanvases', {}).then(({ mainCanvases }) => {
                if (current === generation) {
                    useMainCanvases.getState().receive(endpointId, mainCanvases);
                }
            })
        );
    };

    const offEvent = transport.on('canvas.mainCanvasesChanged', ({ mainCanvases }) => {
        // What the event says is newer than an answer still on its way.
        generation++;
        useMainCanvases.getState().receive(endpointId, mainCanvases);
    });
    const offStatus = readOnEveryOpen(transport, refresh);

    return () => {
        generation++;
        offEvent();
        offStatus();
        useMainCanvases.getState().forget(endpointId);
    };
}

/* Has the machine make the canvas that holds what stands on this main canvas itself, unless it has one. */
export async function makeGround(endpointId: string, transport: Transport, id: string): Promise<void> {
    const { mainCanvases } = await transport.request('canvas.makeGround', { id });
    useMainCanvases.getState().receive(endpointId, mainCanvases);
}

/* Saves all changes or none. A change someone else made first is refused with `rev-conflict`, and the list here then follows by event. */
export async function saveMainCanvases(endpointId: string, transport: Transport, changes: MainCanvasChange[]): Promise<readonly MainCanvas[]> {
    const { mainCanvases } = await transport.request('canvas.saveMainCanvases', { changes });
    useMainCanvases.getState().receive(endpointId, mainCanvases);

    return mainCanvases;
}
