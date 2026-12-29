import { isOpenableView, type ProjectShowViewEvent } from '@ruimte/contracts';
import { perform, ignoreRefusal } from '@/action-port/perform';
import { desktop } from '@/desktop/bridge';
import { guestViewNotice, callerName, showViewNotice } from '@/project/show-view';
import { showViewOnceThere } from '@/project/show-view-once';
import { openSidebarTarget } from '@/project/sidebar-navigation';
import { showInPlace } from '@/project/views';
import { canStandInCell, defaultDocumentStore } from '@/state/document';
import { placeOf } from '@/state/places';
import { defaultProjectStore } from '@/state/project';
import { useSettings } from '@/state/settings';
import { guestOffer, backOffer, goOffer, showMoveToast } from '@/state/show-toast';
import { nodesOfViewIn } from '@/state/view-nodes';
import { defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { watchPool } from '@/transport/pool-watch';
import { windowWorkspace } from '@/workspace/window';

function showInWorkspace(payload: ProjectShowViewEvent): void {
    const state = defaultDocumentStore.getState();
    const view = state.views.find((candidate) => candidate.id === payload.viewId);
    if (!view || !isOpenableView(view)) {
        return;
    }
    // Every window of the project hears the event, and only the one that may show the view answers.
    if (!canStandInCell(state, payload.viewId)) {
        return;
    }
    const follow = useSettings.getState().agentsShowViews;
    const notice = showViewNotice({
        agent: callerName(state.views, payload.by, nodesOfViewIn(defaultWorkspaceStores)),
        view: view.name ?? payload.viewId,
        follow,
        alreadyThere: state.activeViewId === payload.viewId
    });
    /* The grid moves first, so the way back is recorded against the grid as it stands after the move
       and a second `view_open` undoes the second one rather than the first. */
    const shown = notice.action === 'back' ? defaultDocumentStore.getState().showView(payload.viewId) : null;
    /* One toast, so three views in a row leave the last on screen. An empty grid has nothing to go
       back to, so that one only reports. */
    showMoveToast(notice.message, notice.action === 'go' ? goOffer(payload.viewId) : shown === null ? null : backOffer(shown));
}

/* The person pressed for it, so this may move what is on screen: to its canvas on the main canvas, or else to its project. */
function showOfGuest(endpointId: string, { projectId, viewId }: ProjectShowViewEvent): void {
    const place = placeOf(projectId, endpointId);

    // The main canvas went from the screen since, so its project opens as from the sidebar.
    if (place === null) {
        void openSidebarTarget({ endpointId, projectId, viewId });

        return;
    }

    showInPlace(viewId, place);

    // Only a canvas that stands on the main canvas is still of a guest now, and it may lie outside what is in sight.
    if (place.document.getState().plane?.focused === viewId) {
        void perform('canvas.fit', { viewId }, { place }).catch(ignoreRefusal);
    }
}

function askInGuest(place: WorkspaceStores, endpointId: string, payload: ProjectShowViewEvent): void {
    const { views, plane } = place.document.getState();
    const view = views.find((candidate) => candidate.id === payload.viewId);

    if (view === undefined || !isOpenableView(view)) {
        return;
    }

    const inUse = plane?.focused === payload.viewId;
    const notice = guestViewNotice({
        agent: callerName(views, payload.by, nodesOfViewIn(place)),
        project: place.project.getState().current?.name ?? '',
        view: view.name ?? payload.viewId,
        inUse
    });

    showMoveToast(notice, inUse ? null : guestOffer(payload.viewId, place, () => showOfGuest(endpointId, payload)));
}

function onShowView(endpointId: string, payload: ProjectShowViewEvent): void {
    // The same project id may be open on another machine, so the machine has to match as well.
    if (windowWorkspace()?.connection.endpointId === endpointId && defaultProjectStore.getState().current?.projectId === payload.projectId) {
        showInWorkspace(payload);

        return;
    }

    const guest = placeOf(payload.projectId, endpointId);

    if (guest !== null) {
        askInGuest(guest, endpointId, payload);
    }
}

/*
 * `view_open` on any machine this client is holding a socket to. The daemon only sends it
 * to the clients that have that project open, and this side still checks it is about a project
 * on screen, since the socket may outlive a switch to another project. A project that only stands on
 * the main canvas here asks, whatever the setting says: showing one of its views may take the window
 * to it, which only a person does.
 */
export function startShowViewWatch(): () => void {
    const stopLinks = watchPool((link, endpointId) => ({
        subscriptions: [link.on('project.showView', (payload) => onShowView(endpointId, payload))]
    }));
    // Another window of the app, raising this one for a view of the project it has: a new chat, for one.
    const stopShell = desktop()?.onShowView?.((viewId) => showViewOnceThere(viewId)) ?? (() => undefined);
    return () => {
        stopLinks();
        stopShell();
    };
}
