import { outlivesMainCanvas, type MainCanvas, type MainCanvasChange, type MainCanvasGround } from '@ruimte/contracts';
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

/* What ending this main canvas does to its own nodes, with the ids of all that stands there. Null when nothing does. */
async function endingOf(
    mainCanvas: MainCanvas,
    { projectId, viewId }: MainCanvasGround,
    place: WorkspaceStores,
    transport: Transport
): Promise<{ ending: Ending; ids: string[] } | null> {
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

    const ending: Ending = {
        name: currentNameOf(mainCanvas),
        goesOn: nodes.filter(outlivesMainCanvas).map(nameOf),
        closes: closing.map((node) => ({ id: node.id, name: nameOf(node), programs: programs.get(node.id) ?? [] })),
        writing: texts.length + lines.length > 0,
        agents: agents.length
    };

    return { ending, ids: [...nodes, ...texts, ...lines].map(({ id }) => id) };
}

function ask(ending: Ending): Promise<boolean> {
    endMainCanvasDialog.get()?.answer(false);

    return new Promise((resolve) => endMainCanvasDialog.set({ ...ending, answer: resolve }));
}

/* The ids of what the person was asked about, none when nothing stands there. Null when the main canvas stays. */
async function confirmedOn(endpointId: string, transport: Transport, mainCanvas: MainCanvas, ground: MainCanvasGround): Promise<string[] | null> {
    const letGo = placeOf(ground.projectId, endpointId) === null ? await holdMemberProject(endpointId, ground.projectId) : null;

    try {
        const place = placeOf(ground.projectId, endpointId);

        if (place === null) {
            throw new Error(i18next.t('canvas:mainCanvas.end.unread'));
        }

        const found = await endingOf(mainCanvas, ground, place, transport);

        if (found !== null && !(await ask(found.ending))) {
            return null;
        }

        // The machine ends what is in the file, so what a person just put there has to be in it.
        await clientsOf(place).projects.flush();

        return found?.ids ?? [];
    } catch (e) {
        toastFailure(i18next.t('canvas:mainCanvas.saveFailed'), e);

        return null;
    } finally {
        letGo?.();
    }
}

/*
 * These changes, with what the person confirmed on each main canvas that ends, asked for each that holds something itself.
 * `asked` says whether there was anything to ask. Null when one stays, which is told here unless the person said no.
 */
export async function confirmEnding(
    endpointId: string,
    transport: Transport,
    mainCanvases: readonly MainCanvas[],
    changes: readonly MainCanvasChange[]
): Promise<{ changes: MainCanvasChange[]; asked: boolean } | null> {
    const answered: MainCanvasChange[] = [];
    let asked = false;

    for (const change of changes) {
        const mainCanvas = change.content === null ? mainCanvases.find(({ id }) => id === change.id) : undefined;

        if (change.content !== null || mainCanvas?.ground === undefined) {
            answered.push(change);
            continue;
        }

        const confirmed = await confirmedOn(endpointId, transport, mainCanvas, mainCanvas.ground);

        if (confirmed === null) {
            return null;
        }

        asked ||= confirmed.length > 0;
        answered.push({ ...change, confirmed });
    }

    return { changes: answered, asked };
}
