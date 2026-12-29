import { useChats } from '@adecore/agents-react/state';
import { chatNameOf } from '@ruimte/contracts';
import { showSidebarProject } from '@/project/sidebar-navigation';
import { revealNode } from '@/project/views';
import { useWindowTabs } from '@/project/window-tabs';
import { sidebarWaitingNodes } from '@/state/attention';
import { currentEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { endpointKey, splitKey } from '@/state/keys';
import { placeOf, placeInFront } from '@/state/places';
import { useProject } from '@/state/project';
import { useSessions } from '@/state/sessions';
import { useSettings } from '@/state/settings';
import { useSnoozes } from '@/state/snooze';
import { useTasks } from '@/state/tasks';
import { projectNodes } from '@/state/view-nodes';
import { compareSince, nextWaiting, projectWaiting, useWaitingSince, type Waiting } from '@/state/waiting';
import { bringPromptToFront } from '@/surface/canvas/prompt-stack';
import { sidebarMachineSnapshot } from '../project/sidebar-projects';
import { currentCardWaits } from './card-waits';

interface ProjectWait extends Waiting {
    endpointId: string;
    projectId: string;
    nodeId: string;
    title: string;
}

let visited: Waiting | null = null;
let navigating = false;

function openProjectWaits(): ProjectWait[] {
    const current = useProject.getState().current;

    if (current === null) {
        return [];
    }

    const endpointId = currentEndpointId();
    const currentKey = endpointKey(endpointId, current.projectId);
    const tabs = useSettings.getState().projectNavigation === 'tabs' ? useWindowTabs.getState().tabs.keys : [currentKey];
    const nodes = projectNodes();
    const cardWaits = currentCardWaits();
    const live = projectWaiting(cardWaits, placeInFront());
    const snoozes = useSnoozes.getState().byKey;
    const delegated = { tasks: useTasks.getState().byEndpoint, sessions: useSessions.getState().byKey, chats: useChats.getState().statusByKey };
    const waits: ProjectWait[] = [];

    for (const key of [...new Set([...tabs, currentKey])]) {
        const project = splitKey(key);

        if (key === currentKey) {
            for (const entry of live) {
                waits.push({
                    id: JSON.stringify([endpointId, current.projectId, entry.id]),
                    endpointId,
                    projectId: current.projectId,
                    nodeId: entry.id,
                    since: entry.since,
                    title: nodes.find((node) => node.id === entry.id)?.title ?? chatNameOf(useDocument.getState().views, entry.id) ?? current.name
                });
            }

            continue;
        }

        const snapshot = sidebarMachineSnapshot(project.endpointId);
        const background = snapshot?.projects.find((row) => row.summary.projectId === project.id);

        if (snapshot?.state !== 'ready' || !background?.views || !background.summary.available || background.summary.closedAt != null) {
            continue;
        }

        for (const node of sidebarWaitingNodes([...background.views, ...(background.drawn ?? [])], snapshot.statuses, delegated, project.endpointId, snoozes)) {
            const nodeKey = endpointKey(project.endpointId, node.id);
            const seen = node.kind === 'terminal' ? useWaitingSince.getState().byKey.get(nodeKey) : undefined;

            waits.push({
                id: JSON.stringify([project.endpointId, project.id, node.id]),
                endpointId: project.endpointId,
                projectId: project.id,
                nodeId: node.id,
                since: Math.min(seen ?? snapshot.waitingSince[`${node.kind}:${node.id}`] ?? Infinity, cardWaits.get(nodeKey) ?? Infinity),
                title: `${background.summary.name} / ${node.title}`
            });
        }
    }

    return waits.sort((before, next) => compareSince(before.since, next.since));
}

/* The oldest wait across this window's observed tabs; a second press advances, while an in-flight switch consumes no new visit. */
export function revealNextWaiting(): boolean {
    if (navigating) {
        return true;
    }

    const target = nextWaiting(openProjectWaits(), visited);

    if (target === null) {
        return false;
    }

    // A project with a canvas on the main canvas is here as well, and going to it leaves the main canvas where it is.
    const here = placeOf(target.projectId, target.endpointId);

    if (here !== null) {
        visited = target;
        revealNode(target.nodeId, here);
        bringPromptToFront(target.nodeId);

        return true;
    }

    navigating = true;
    visited = target;

    void showSidebarProject(target.endpointId, target.projectId)
        .then((shown) => {
            const place = shown ? placeOf(target.projectId, target.endpointId) : null;

            if (place !== null && projectWaiting(currentCardWaits(), place).some((entry) => entry.id === target.nodeId)) {
                revealNode(target.nodeId, place);
                bringPromptToFront(target.nodeId);
            }
        })
        .finally(() => {
            navigating = false;
        });

    return true;
}

/* The next destination for the palette; background entries include their project name. */
export function nextWaitingTitle(): string | null {
    return navigating ? null : (nextWaiting(openProjectWaits(), visited)?.title ?? null);
}
