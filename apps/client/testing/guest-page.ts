import type { MainCanvas, ProjectView } from '@ruimte/contracts';
import { foldList } from '@/clients/project/list';
import { defaultDocumentStore } from '@/state/document';
import { guestStores } from '@/state/front';
import { useMainCanvases } from '@/state/main-canvases';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { startGuests } from '@/workspace/guests';
import { until } from './dom';
import { FakeMachine } from './fake-machine';
import { FAKE_PROJECT, openFakeWorkspace } from './fake-workspace';
import { canvasOf, projectSummary, terminalNode } from './project-fixtures';

export const GUEST_MACHINE = 'fake-machine';
export const GUEST_PROJECT = projectSummary('project-api', 'Api', '/work/api');

export const SHARED_MAIN_CANVAS: MainCanvas = {
    id: 'both',
    rev: 1,
    members: [
        { projectId: FAKE_PROJECT.projectId, viewId: 'main', x: 0, y: 0 },
        { projectId: GUEST_PROJECT.projectId, viewId: 'main', x: 1000, y: 0 }
    ]
};

export interface GuestPage {
    machine: FakeMachine;
    close(): Promise<void>;
}

/* The window's own project open, and a machine that opens the other one with a canvas of the same id. No page is drawn. */
export async function openGuestPage(
    own: ProjectView[] = [canvasOf('main', [terminalNode('own')]), canvasOf('notes')],
    theirs: ProjectView[] = [canvasOf('main', [terminalNode('theirs')])]
): Promise<GuestPage> {
    const machine = new FakeMachine();
    const workspace = await openFakeWorkspace(machine, { views: own }, { activeViewId: 'main', views: {} });
    machine.answer('project.open', ({ projectId }) => {
        const summary = projectId === GUEST_PROJECT.projectId ? GUEST_PROJECT : FAKE_PROJECT;

        return {
            summary,
            document: { version: 3, rev: 1, name: summary.name, color: summary.color, views: summary === GUEST_PROJECT ? theirs : own },
            local: { activeViewId: null, views: {} }
        } as never;
    });
    machine.answer('project.save', ({ baseRev }) => ({ rev: baseRev + 1 }) as never);
    const stop = startGuests();

    return {
        machine,
        async close() {
            stop();
            await until(() => guestStores().length === 0);
            workspace.close();
            useMainCanvases.setState({ byEndpoint: {} });
        }
    };
}

/* The main canvas on screen with both projects on it, once the other one is open. */
export async function showGuest(): Promise<WorkspaceStores> {
    foldList(GUEST_MACHINE, [FAKE_PROJECT, GUEST_PROJECT]);
    useMainCanvases.getState().receive(GUEST_MACHINE, [SHARED_MAIN_CANVAS]);
    defaultDocumentStore.getState().showPlane(SHARED_MAIN_CANVAS.id, ['main']);
    await until(() => guestStores().length === 1);

    return guestStores()[0]!;
}
