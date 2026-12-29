import { outlivesMainCanvas, type MainCanvas, type MainCanvasGround } from '@ruimte/contracts';
import i18next from 'i18next';
import { agentsEndedBy } from '@/agents/end-children';
import { endMainCanvasDialog, type EndMainCanvasRequest } from '@/main-canvas/dialog';
import { contentOfCanvas } from '@/main-canvas/members';
import { currentNameOf } from '@/main-canvas/names';
import { programsIn } from '@/processes/running';
import { placeOf } from '@/state/places';
import { toastFailure } from '@/state/toasts';
import { nodesOfViewIn } from '@/state/view-nodes';
import type { WorkspaceStores } from '@/state/workspace-stores';
import type { Transport } from '@/transport-api/transport';
import { clientsOf } from '@/workspace/connections';
import { holdMemberProject } from '@/workspace/guests';

/*
 * A main canvas that ends takes along what stands on it itself: its chats go on in Chats and everything else closes for
 * good, whatever Undo brings back. So the person says yes to that first, and only when there is something of that kind.
 */

type Ending = Omit<EndMainCanvasRequest, 'answer'>;

function nameOf(node: { title: string; kind: string }): string {
    return node.title.trim() || node.kind;
}

/* What ending this main canvas does to its own nodes, or null when it has none. */
async function endingOf(mainCanvas: MainCanvas, { projectId, viewId }: MainCanvasGround, place: WorkspaceStores, transport: Transport): Promise<Ending | null> {
    const view = place.document.getState().views.find((candidate) => candidate.id === viewId);
    const nodes = view === undefined ? [] : nodesOfViewIn(place)(view);
    const { texts = [], lines = [] } = contentOfCanvas({ projectId, viewId }) ?? {};

    if (nodes.length + texts.length + lines.length === 0) {
        return null;
    }

    const closing = nodes.filter((node) => !outlivesMainCanvas(node));
    const [programs, agents] = await Promise.all([
        programsIn(
            transport,
            closing.filter(({ kind }) => kind === 'terminal').map(({ id }) => id)
        ),
        agentsEndedBy(
            transport,
            closing.map(({ id }) => id)
        )
    ]);

    return {
        name: currentNameOf(mainCanvas),
        goesOn: nodes.filter(outlivesMainCanvas).map(nameOf),
        closes: closing.map((node) => ({ id: node.id, name: nameOf(node), programs: programs.get(node.id) ?? [] })),
        writing: texts.length + lines.length > 0,
        agents: agents.length
    };
}

function ask(ending: Ending): Promise<boolean> {
    endMainCanvasDialog.get()?.answer(false);

    return new Promise((resolve) => endMainCanvasDialog.set({ ...ending, answer: resolve }));
}

async function mayEnd(endpointId: string, transport: Transport, mainCanvas: MainCanvas, ground: MainCanvasGround): Promise<boolean> {
    const letGo = placeOf(ground.projectId, endpointId) === null ? await holdMemberProject(endpointId, ground.projectId) : null;

    try {
        const place = placeOf(ground.projectId, endpointId);

        if (place === null) {
            throw new Error(i18next.t('canvas:mainCanvas.end.unread'));
        }

        const ending = await endingOf(mainCanvas, ground, place, transport);

        if (ending !== null && !(await ask(ending))) {
            return false;
        }

        // The machine ends what is in the file, so what a person just put there has to be in it.
        await clientsOf(place).projects.flush();

        return true;
    } catch (e) {
        toastFailure(i18next.t('canvas:mainCanvas.saveFailed'), e);

        return false;
    } finally {
        letGo?.();
    }
}

/* Whether these main canvases may end, asked for each that holds something itself. What does not end is told here, unless the person said no. */
export async function confirmEnding(endpointId: string, transport: Transport, mainCanvases: readonly MainCanvas[]): Promise<boolean> {
    for (const mainCanvas of mainCanvases) {
        if (mainCanvas.ground !== undefined && !(await mayEnd(endpointId, transport, mainCanvas, mainCanvas.ground))) {
            return false;
        }
    }

    return true;
}
