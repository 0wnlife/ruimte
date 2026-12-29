import { canvasesOn, isCanvasView, isSameCanvas, nodeChats } from '@ruimte/contracts';
import type { AgentHost } from './host.ts';
import { mayMessage } from './talk-rule.ts';
import { messageBlock, standingAt, talkPlace, tiesOf } from './talk.ts';

/* A terminal or chat an agent may message on its main canvas, off its own canvas: where it is, never what is in it. */
interface MainCanvasAgent {
    id: string;
    kind: 'chat' | 'terminal';
    title: string;
    canvas: string;
}

/*
 * Those agents: always for one on the main canvas itself, and for one on a canvas there while the machine lets agents
 * reach all open projects; without that only a person's `#` names one.
 */
export async function mainCanvasAgents(host: Pick<AgentHost, 'projects' | 'lineage' | 'reach' | 'talk'>, caller: string): Promise<MainCanvasAgent[]> {
    const from = talkPlace(host, caller);
    const reachesAll = host.reach?.enabled() === true;

    if (from.canvasId === null || from.mainCanvas === null || (!reachesAll && !from.mainCanvas.itself)) {
        return [];
    }

    const own = { projectId: from.projectId, viewId: from.canvasId };
    const mainCanvas = host.talk.mainCanvasOf(own.projectId, own.viewId);
    const others = mainCanvas === null ? [] : canvasesOn(mainCanvas).filter((canvas) => !isSameCanvas(canvas, own));

    if (others.length === 0) {
        return [];
    }

    const open = new Set((await host.talk.projects()).filter((project) => project.open).map((project) => project.projectId));
    const agents: MainCanvasAgent[] = [];

    for (const { projectId, viewId } of others) {
        // A project that cannot be read stays on the main canvas, and must not hide the views and agents of the others.
        const content = await host.projects.read(projectId).catch(() => null);
        const canvas = content?.views.find((view) => view.id === viewId);

        if (canvas === undefined || !isCanvasView(canvas)) {
            continue;
        }

        const to = standingAt(host, projectId, viewId);
        const project = { own: projectId === from.projectId, open: open.has(projectId) };

        const standing = canvas.nodes.flatMap((node) => [
            ...(node.kind === 'terminal' ? [{ id: node.id, kind: 'terminal' as const, title: node.title }] : []),
            ...nodeChats(node).map((chat) => ({ id: chat.id, kind: 'chat' as const, title: chat.name }))
        ]);

        for (const agent of standing) {
            const ties = tiesOf(host, caller, agent.id, reachesAll);

            if (mayMessage(from, to, ties) && messageBlock(host, agent.id, project, ties) === null) {
                agents.push({ ...agent, canvas: canvas.name });
            }
        }
    }

    return agents;
}
