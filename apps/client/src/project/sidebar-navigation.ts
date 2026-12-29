import { useSubagentView, type SubagentTrail } from '@adecore/agents-react/chat';
import { isDrawnChatView } from '@ruimte/contracts';
import i18next from 'i18next';
import { ignoreRefusal, perform } from '@/action-port/perform';
import { revealNode, showInPlace, showView } from '@/project/views';
import { viewOfNode } from '@/state/document';
import { showDrawnChat } from '@/state/drawn-chat-shows';
import { showGround } from '@/state/ground';
import { endpointKey } from '@/state/keys';
import { placeOf } from '@/state/places';
import { useProject } from '@/state/project';
import { showRoutineRun } from '@/state/routines-stage';
import { useToasts } from '@/state/toasts';
import { useUi } from '@/state/ui';
import { nodesOfViewIn } from '@/state/view-nodes';
import { sidebarNavigator, type SidebarTarget } from '@/surface/sidebar-target';
import { sidebarProjectKey, useSidebarProjects } from './sidebar-projects';

async function openProject(endpointId: string, projectId: string): Promise<'done' | 'failed'> {
    return (await perform('project.switch', { endpointId, projectId }).catch(ignoreRefusal)) === null ? 'failed' : 'done';
}

function currentProject(): { endpointId: string | null; projectId: string | null } {
    return { endpointId: useProject.getState().currentEndpointId, projectId: useProject.getState().current?.projectId ?? null };
}

/* True once this window shows the project, which it may not when the project went to another window. */
export async function showSidebarProject(endpointId: string, projectId: string): Promise<boolean> {
    return (await openProject(endpointId, projectId)) === 'done' && placeOf(projectId, endpointId) !== null;
}

/* Puts the conversation at the end of a trail of sub-agents in front in its chat, or with an empty one the chat's own. */
export function showInChat(endpointId: string, chatId: string, trail: SubagentTrail): void {
    useSubagentView.getState().show(endpointKey(endpointId, chatId), trail);
}

/*
 * Goes to something on a canvas that stands on the main canvas on screen, whichever project it is of, so a person stays
 * where they are. A canvas picked by itself is not that: it opens by itself.
 */
function focusOnMainCanvas({ endpointId, projectId, viewId, nodeId, subagent }: SidebarTarget): boolean {
    const place = placeOf(projectId);

    return (
        (nodeId !== undefined || subagent !== undefined) &&
        place !== null &&
        place.project.getState().currentEndpointId === endpointId &&
        place.document.getState().focusMember(viewId)
    );
}

async function openTarget(target: SidebarTarget): Promise<'done' | 'failed'> {
    if (focusOnMainCanvas(target)) {
        return 'done';
    }

    // What stands on a main canvas itself is found there, not in the project that holds it.
    const ground = showGround(target);

    return ground === null ? openProject(target.endpointId, target.projectId) : (await ground) === null ? 'failed' : 'done';
}

export const openSidebarTarget = sidebarNavigator({
    open: openTarget,
    current: currentProject,
    reveal(target) {
        if (target.run) {
            showRoutineRun(target.run);
            return;
        }

        const place = placeOf(target.projectId, target.endpointId);
        const view = place?.document.getState().views.find((view) => view.id === target.viewId);
        // A later chat of a design is found where its design is.
        const found = place && view && (!target.nodeId || viewOfNode([view], nodesOfViewIn(place), target.nodeId) !== null);
        if (!found) {
            useToasts.getState().show({ kind: 'error', title: i18next.t('shell:sidebar.targetGone') });
            return;
        }
        if (isDrawnChatView(view) && showDrawnChat(view.drawnBy, view.id)) {
            return;
        }
        // A canvas picked by itself opens by itself; what is on it is found where it stands.
        if (target.nodeId || target.subagent) {
            showInPlace(target.viewId, place);
        } else {
            showView(target.viewId, {}, place);
        }
        if (target.subagent) {
            showInChat(target.endpointId, target.viewId, [target.subagent]);
        }
        if (target.nodeId) {
            useSidebarProjects.getState().collapse(sidebarProjectKey(target.endpointId, target.projectId), false);
            const expanded = useUi.getState().sidebarExpanded ?? [];
            useUi.getState().setSidebarExpanded([...new Set([...expanded, target.viewId])]);
            if (view.kind === 'canvas' || view.kind === 'design') {
                revealNode(target.nodeId, place);
            }
        }
    }
});
