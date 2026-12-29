import { nodeChats, resolveStoredPath, type Worktree } from '@ruimte/contracts';
import i18next from 'i18next';
import type { StoreApi } from 'zustand';
import { deleteNodesAction } from '@/action-port/person-actions';
import { askBeforeEndingAgents, type PendingEnd } from '@/agents/end-children';
import type { CanvasState } from '@/state/canvas';
import { goingWithDelete } from '@/state/canvas-model';
import { currentEndpointId } from '@/state/current-endpoint';
import { endpointOfNode } from '@/state/keys';
import { closeAfterSaving } from '@/state/unsaved-close';
import { nodesOfViewIn } from '@/state/view-nodes';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { transportFor } from '@/transport';
import type { Transport } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';
import { worktreeSessionsOf, worktreesLeftBy } from '@/worktree-rules/worktree-rows';
import { withoutSetMembers } from '@/worktree-rules/worktree-sets';

/*
 * Deletes what is selected on a canvas, the way `deleteSelected` does, but asks first when the chats
 * and terminals going with it opened agents on the machine: those end too. A file node with unsaved
 * changes is saved before anything is asked. The selection is kept, so the delete that runs after
 * the answer takes what the person picked, not what is selected by then.
 */
export function deleteSelectionAsking(
    store: StoreApi<CanvasState>,
    transport: Pick<Transport, 'request' | 'connection'> | null,
    place: WorkspaceStores
): Promise<void> {
    const folder = place.project.getState().current?.folder ?? null;
    const { nodes, texts, lines, selection } = store.getState();
    const picked = [...selection];
    // A collapsed group takes what it hid along, which `deleteSelected` does as well.
    const going = goingWithDelete(picked, nodes, texts, lines);
    // A design node ends every chat it holds, each of them asked about under its own id.
    const holderOf = new Map(
        going.flatMap((id): [string, string][] => {
            const node = nodes[id];
            if (node === undefined) {
                return [];
            }

            return node.kind === 'terminal' ? [[id, id]] : nodeChats(node).map((chat) => [chat.id, id]);
        })
    );
    const sessions = [...holderOf.keys()];
    const named = picked.filter((id) => nodes[id] !== undefined);
    const what = named.length === 1 ? nodes[named[0]!]!.title : i18next.t('canvas:delete.nodes', { count: named.length });
    const goingIds = new Set(going);
    // A node that runs on another machine asks that machine which agents it opened.
    const askerOf = (id: string): Pick<Transport, 'request'> | null => {
        const node = nodes[holderOf.get(id) ?? id];
        return node?.machine === undefined ? transport : transportFor(endpointOfNode(node, ''));
    };
    const leftBehind = async (): Promise<PendingEnd['worktrees']> => {
        if (transport === null || folder === null || sessions.length === 0) {
            return undefined;
        }
        const staying = [
            ...Object.values(nodes).filter((node) => !goingIds.has(node.id)),
            ...place.document
                .getState()
                .views.flatMap(nodesOfViewIn(place))
                .filter((node) => nodes[node.id] === undefined)
        ];
        const leftBy = (worktrees: readonly Worktree[]): Worktree[] =>
            worktreesLeftBy(worktrees, worktreeSessionsOf(going.map((id) => nodes[id]).filter((node) => node !== undefined)), worktreeSessionsOf(staying));
        // Counting the work runs git status in each worktree, so it waits until one is left behind and counts only those.
        const listed = await transport.request('git.worktree-list', { repo: folder });
        const leftListed = leftBy(listed.worktrees);

        if (leftListed.length === 0) {
            return { folder, worktrees: [] };
        }

        // A worktree set goes only as a whole, from its own dialog, so none of its worktrees is offered here. Which those are takes no count.
        const { sets } = machineAnswers(transport.connection, 'git.worktreeSets')
            ? await transport.request('git.worktreeSets', { folder, inspect: false })
            : { sets: [] };
        const left = withoutSetMembers(leftListed, sets);

        if (left.length === 0) {
            return { folder, worktrees: [] };
        }

        const { worktrees } = await transport.request('git.worktree-list', { repo: folder, inspect: true, paths: left.map((worktree) => worktree.path) });

        return { folder, worktrees: leftBy(worktrees) };
    };
    const files = going.flatMap((id) => {
        const node = nodes[id];
        return node?.kind === 'file' && node.path ? (resolveStoredPath(folder, node.path) ?? []) : [];
    });
    return new Promise((resolve) => {
        closeAfterSaving(place, currentEndpointId(), files, () => {
            void askBeforeEndingAgents(askerOf, sessions, what, () => deleteNodesAction(store, picked), leftBehind).finally(resolve);
        });
    });
}
