import { isCanvasView, type CanvasNodeKind, type ProjectView } from '@ruimte/contracts';
import { browserRegistry } from '@/clients/browser/registry';
import { watchNodes, type NodeExit } from '@/clients/terminal/lifecycle-watch';
import { forgetScreen } from '@/clients/terminal/registry';
import type { CanvasNode } from '@/state/canvas';
import { useChatTextSizes } from '@/state/chat-text-size';
import { endpointKey, endpointOfNode } from '@/state/keys';
import { nodeRefsOfView } from '@/state/view-nodes';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { fireAndForget } from '@/transport-api/transport';
import { browserClientFor, chatClientFor, sessionClientFor } from '@/workspace/connections';

/* The node names the machine it ran on, so a node that leaves is ended there and not on the machine that is active now. */
function end(endpointId: string, id: string, kind: CanvasNodeKind, exit: NodeExit): void {
    useChatTextSizes.getState().reset(endpointKey(endpointId, id));
    if (kind === 'terminal') {
        forgetScreen(endpointId, id);
    } else if (kind === 'browser') {
        browserRegistry.destroy(endpointKey(endpointId, id));
    }
    if (exit !== 'closed') {
        return;
    }
    const client =
        kind === 'terminal'
            ? sessionClientFor(endpointId)
            : kind === 'chat'
              ? chatClientFor(endpointId)
              : kind === 'browser'
                ? browserClientFor(endpointId)
                : null;
    void fireAndForget('client.kill', client?.kill(id));
}

/* The nodes of the window's own project, or of the one whose stores are given. */
export function startSessionLifecycle(stores?: WorkspaceStores): () => void {
    return watchNodes(end, stores);
}

/* Out of the view itself: the editors on screen may be those of another project, with a canvas of the same id. */
function nodesInView(view: ProjectView): readonly CanvasNode[] {
    return isCanvasView(view) ? view.nodes : [];
}

/*
 * What a closing project leaves behind inside this client. Ending the sessions themselves is the
 * daemon's: a project can be closed from a client that never had it on screen, and one that another
 * client still has open keeps its sessions running. The last screen of a terminal is a cache either
 * way, and a reattach fills it again. A page of the project is this client's own, a guest process
 * nothing shows again before the project opens, which loads it anew.
 */
export function forgetProjectSessions(endpointId: string, views: readonly ProjectView[]): void {
    for (const node of views.flatMap((view) => nodeRefsOfView(view, nodesInView))) {
        const machine = endpointOfNode(node, endpointId);

        if (node.kind === 'terminal') {
            forgetScreen(machine, node.id);
        } else if (node.kind === 'browser') {
            browserRegistry.destroy(endpointKey(machine, node.id));
        }
    }
}
