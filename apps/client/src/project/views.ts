import { offerDraft } from '@adecore/agents-react/chat';
import {
    designOfChat,
    isDrawnChatView,
    isGroundView,
    isOpenableView,
    sessionNodesOfView,
    type AgentKind,
    type ProjectView,
    storedPathOf
} from '@ruimte/contracts';
import i18next from 'i18next';
import {
    createNodeAction,
    createViewAction,
    deleteViewAction,
    focusNodeAction,
    focusViewAction,
    openInNewTabAction,
    linkNodesAction,
    moveViewAction,
    promoteNodeAction,
    shareViewAction,
    showViewOnCanvasAction
} from '@/action-port/person-actions';
import { askBeforeEndingAgents } from '@/agents/end-children';
import { GRID } from '@/canvas-model/math';
import { basenameOf } from '@/paths/file-path';
import { renamingView, viewDialog } from '@/project/dialogs';
import { filesOfView } from '@/project/view-deletion';
import { revealWhenItLands } from '@/state/canvas';
import { databaseTargetOf, databaseViewName } from '@/state/database-view-name';
import { useDesignChat } from '@/state/design-chat';
import { canStandInCell, useDocument, viewOfNode } from '@/state/document';
import { showDrawnChat } from '@/state/drawn-chat-shows';
import { fileTabOf, isDatabaseTab, useFiles } from '@/state/files';
import { showGround } from '@/state/ground';
import { announceActivation } from '@/state/node-activation';
import { endpointOfNodeId } from '@/state/node-endpoint';
import { defaultNodeSize } from '@/state/node-size';
import { placeInFront, placeOfNode } from '@/state/places';
import { leaveRoutines } from '@/state/routines-stage';
import { useToasts } from '@/state/toasts';
import { closeAfterSaving } from '@/state/unsaved-close';
import { reachElsewhere } from '@/state/view-homes';
import { nodesOfViewIn } from '@/state/view-nodes';
import { defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { transportFor } from '@/transport';

/*
 * What follows works in one project, `place`, taken as the call is made: two projects on a main canvas may each have a view
 * of the same id, and another one may be in front by the time something lands.
 */
export function showView(id: string, options: { newTab?: boolean }, place: WorkspaceStores): void {
    // Picking a view is how a person leaves Routines, so it goes before the view shows.
    leaveRoutines();
    // Another window has the view, so that window comes to the front with it.
    const document = place.document.getState();
    if (!canStandInCell(document, id) && document.isElsewhere(id)) {
        reachElsewhere(id);
        return;
    }
    if (options.newTab) {
        openInNewTabAction(id, place);
        return;
    }
    focusViewAction(id, place);
}

/*
 * Brings a view in front to work on something in it. A canvas on the main canvas on screen takes the focus there; only
 * picking the canvas itself opens it alone.
 */
export function showInPlace(id: string, place: WorkspaceStores): void {
    leaveRoutines();
    if (!place.document.getState().focusMember(id)) {
        showView(id, {}, place);
    }
}

/*
 * Opens a view the machine writes (a fork) once it is in the document, which may be before or after
 * the answer to the request that made it. The next `project.changed` is what carries it.
 */
export function showViewWhenItLands(id: string, place: WorkspaceStores): void {
    if (place.document.getState().views.some((view) => view.id === id)) {
        showView(id, {}, place);
        return;
    }
    const off = place.document.subscribe((state) => {
        if (state.views.some((view) => view.id === id)) {
            // Before the open, which is a change this listener would otherwise hear again.
            off();
            state.setActiveView(id);
        }
    });
}

/*
 * The node or view that draws an id. A chat of a design has neither of its own (a later one) or shares
 * the design's, so the design is put on that chat and its id comes back; any other id draws itself.
 */
export function designChatInFront(id: string, place: WorkspaceStores): string {
    const found = designOfChat(place.document.getState().views, id);
    if (found === null) {
        return id;
    }
    useDesignChat.getState().pick(found.design.id, id);
    return found.design.id;
}

/* A node that stands on a main canvas itself, which is then shown first. */
function revealOnMainCanvas(viewId: string, nodeId: string, place: WorkspaceStores): void {
    const { current, currentEndpointId } = place.project.getState();
    if (current === null || currentEndpointId === null) {
        return;
    }
    void showGround({ endpointId: currentEndpointId, projectId: current.projectId, viewId })?.then((ground) => {
        if (ground !== null) {
            revealNode(nodeId, ground.stores);
        }
    });
}

export function revealNode(id: string, place: WorkspaceStores = placeOfNode(id)): void {
    leaveRoutines();
    const nodeId = designChatInFront(id, place);
    const { views, activeViewId, plane } = place.document.getState();
    const view = viewOfNode(views, nodesOfViewIn(place), nodeId);
    if (view && isDrawnChatView(view) && showDrawnChat(view.drawnBy, view.id)) {
        return;
    }
    if (view && isGroundView(view) && plane?.members.includes(view.id) !== true) {
        revealOnMainCanvas(view.id, nodeId, place);
        return;
    }
    if (view && view.id !== activeViewId) {
        showInPlace(view.id, place);
    }
    const viewId = view?.id ?? activeViewId;
    if (viewId !== null) {
        focusNodeAction(viewId, nodeId, place);
    }
    announceActivation(nodeId);
}

/*
 * Reveals a fork the machine writes once it is in the document: a node on its canvas (see
 * `revealWhenItLands`), or a later chat of a design, which never lands as a node, so whichever comes
 * first ends the wait for the other.
 */
export function revealForkWhenItLands(viewId: string, chatId: string, place: WorkspaceStores): void {
    const isLaterChat = (views: readonly ProjectView[]): boolean => {
        const found = designOfChat(views, chatId);
        return found !== null && found.design.id !== chatId;
    };

    if (isLaterChat(place.document.getState().views)) {
        revealNode(chatId, place);
        return;
    }
    let offCanvas = (): void => {};
    const offDocument = place.document.subscribe((state) => {
        if (isLaterChat(state.views)) {
            // Before the reveal, which is a change this listener would otherwise hear again.
            offDocument();
            offCanvas();
            revealNode(chatId, place);
        } else if (viewOfNode(state.views, nodesOfViewIn(place), chatId) !== null) {
            offDocument();
        }
    });
    offCanvas = revealWhenItLands(viewId, chatId, place.canvases, offDocument);
}

/* Goes to a design the machine writes, a view or a node on a canvas, once it is in the document. */
export function revealDesignWhenItLands(designId: string, place: WorkspaceStores): void {
    if (designOfChat(place.document.getState().views, designId) !== null) {
        revealNode(designId, place);
        return;
    }
    const off = place.document.subscribe((state) => {
        if (designOfChat(state.views, designId) !== null) {
            // Before the reveal, which is a change this listener would otherwise hear again.
            off();
            revealNode(designId, place);
        }
    });
}

/* A heading over the rows under it. It lands with a name it can be read by, and the sidebar puts the
   caret in it at once, since a heading is nothing but what it says. */
export async function newSubheaderView(place: WorkspaceStores): Promise<void> {
    const id = await createViewAction('subheader', {}, place);
    if (id !== null) {
        renamingView.set(id);
    }
}

/*
 * An empty diagram handed to an agent: the diagram goes on the canvas, a chat next to it with a line
 * from the diagram into it, and a first question in its prompt that the person finishes and sends.
 */
export async function askAgentAboutDiagram(viewId: string, place: WorkspaceStores): Promise<string | null> {
    const view = place.document.getState().views.find((candidate) => candidate.id === viewId);
    const mirror = await showViewOnCanvasAction(viewId, place);
    if (!view || mirror === null) {
        return null;
    }
    const [canvasViewId, canvas] = place.canvases.live().find(([, store]) => store.getState().nodes[mirror] !== undefined) ?? [];
    const box = canvas?.getState().nodes[mirror];
    if (canvasViewId === undefined || !box) {
        return null;
    }
    const at = { x: box.x - GRID * 4 - defaultNodeSize('chat').w / 2, y: box.y + box.h / 2 };
    const chat = await createNodeAction('chat', { viewId: canvasViewId, at }, place);
    if (chat === null) {
        return null;
    }
    await linkNodesAction(canvasViewId, mirror, chat, place);
    offerDraft(chat, i18next.t('project:diagram.draft', { name: view.name ?? viewId, viewId }));
    focusNodeAction(canvasViewId, chat, place);
    return chat;
}

export async function newFileViewsAfter(paths: readonly string[], after: string | null, place: WorkspaceStores): Promise<void> {
    let previous = after;
    for (const path of paths) {
        const id = await createViewAction('file', { path }, place);
        if (id === null) {
            continue;
        }
        await moveViewAction(id, previous, place);
        previous = id;
    }
}

/*
 * A loose file dropped on the list becomes a view of the project, standing where the loose one stood.
 * The view is added without opening, so nothing else in the grid moves; false for what cannot become one
 * yet, a diff or a commit.
 */
export async function promoteLooseFile(key: string, after: string | null): Promise<boolean> {
    const files = useFiles.getState();
    const tab = fileTabOf(files, key);
    if (tab === undefined || tab.view !== undefined) {
        return false;
    }
    // The files a person has open are of the window's own project, whichever is in front.
    const { document, project } = defaultWorkspaceStores;
    const id = document.getState().addFileView(basenameOf(tab.path), storedPathOf(project.getState().current?.folder ?? null, tab.path), false);
    // Out of the pool first: the key is no loose view any more, and a close here would remember it as one.
    files.release(key);
    document.getState().replaceViewKey(key, id);
    await moveViewAction(id, after, defaultWorkspaceStores);
    return true;
}

/*
 * A loose table or structure tab becomes a database view of the project, standing where the loose one
 * stood. `after` is the row it goes under (null for the top), and without one it goes last. A table with
 * edits nobody submitted stays loose, since the view would start from the stored rows; false for that
 * and for what is no table, such as a designer.
 */
export async function promoteLooseDatabase(key: string, after?: string | null): Promise<boolean> {
    const files = useFiles.getState();
    const tab = files.tabs.find((entry) => entry.key === key);
    const target = tab !== undefined && isDatabaseTab(tab) ? databaseTargetOf(tab) : null;
    if (tab === undefined || target === null || files.unsubmitted[key] === true) {
        return false;
    }
    const { document } = defaultWorkspaceStores;
    const id = document.getState().addDatabaseView(databaseViewName(target), target, false);
    files.release(key);
    document.getState().replaceViewKey(key, id);
    if (after !== undefined) {
        await moveViewAction(id, after, defaultWorkspaceStores);
    }
    return true;
}

/*
 * Puts a view in the shared file, or takes it back out, and says so with a way back. No dialog:
 * nothing reaches anyone until the person commits.
 */
export async function setViewShared(viewId: string, shared: boolean, place: WorkspaceStores): Promise<void> {
    const done = await shareViewAction(viewId, shared, place);
    if (done === null) {
        return;
    }
    useToasts.getState().show({
        kind: 'success',
        title: i18next.t(shared ? 'shell:share.shared' : 'shell:share.private', { name: done.view }),
        action: { label: i18next.t('common:action.undo'), run: done.undo }
    });
}

export interface SessionHandoff {
    provider: AgentKind;
    resume: string;
    cwd?: string;
    // Another account's folder does not hold the conversation.
    account?: string;
}

/*
 * The same CLI session in the other kind of view: a chat for what a terminal is running, a terminal
 * for the CLI's own screen of a chat. Both read the one session, and the daemon owns the resume. It
 * lands right under the view it came from, the way a fork does.
 */
export async function openSessionInKind(viewId: string, kind: 'chat' | 'terminal', handoff: SessionHandoff, place: WorkspaceStores): Promise<string | null> {
    const source = place.document.getState().views.find((view) => view.id === viewId);
    if (!source) {
        return null;
    }
    // A chat that goes on with a terminal's session is fixed to that CLI, which the action gives every agent chat.
    const id = await createViewAction(kind, { name: source.name ?? i18next.t('project:view.fallbackName'), ...handoff }, place);
    if (id !== null) {
        await moveViewAction(id, viewId, place);
    }
    return id;
}

/* The nth view, one-based, for Cmd+1 through Cmd+9. A divider is no place to go, so it is not counted. */
export function viewAtIndex(index: number): ProjectView | undefined {
    return useDocument.getState().views.filter(isOpenableView)[index - 1];
}

export function viewStepTarget(delta: -1 | 1): ProjectView | null {
    const views = useDocument.getState().views.filter(isOpenableView);
    const { activeViewId } = useDocument.getState();
    const at = views.findIndex((view) => view.id === activeViewId);
    if (at === -1 || views.length < 2) {
        return null;
    }

    return views[(at + delta + views.length) % views.length]!;
}

export function stepView(delta: -1 | 1): void {
    const target = viewStepTarget(delta);

    if (target !== null) {
        showView(target.id, {}, placeInFront());
    }
}

/*
 * A node becomes a view of its own, keeping its id and so its session. The lines drawn into it stay
 * behind, because an edge lives on a canvas, so a node that has any asks before it goes.
 */
export function askOpenAsView(nodeId: string, place: WorkspaceStores): void {
    const view = viewOfNode(place.document.getState().views, nodesOfViewIn(place), nodeId);
    const canvas = view === null ? null : (place.canvases.peek(view.id)?.getState() ?? null);
    if (canvas !== null && canvas.edges.some((edge) => edge.from === nodeId || edge.to === nodeId)) {
        viewDialog.set({ kind: 'promote', place, nodeId });
        return;
    }
    promoteNodeAction(nodeId, place);
}

/*
 * Deleting asks only when the chats and terminals of the view opened agents that would end with it;
 * anything else goes at once, with a toast to take it back. A file it shows with unsaved changes is
 * saved first (`unsaved-close.ts`).
 */
export function askDeleteView(id: string, place: WorkspaceStores): void {
    const { document, project } = place;
    const view = document.getState().views.find((each) => each.id === id);
    if (!view) {
        return;
    }
    // The exported copy, so a canvas on screen is counted with what its editor holds now.
    const exported =
        document
            .getState()
            .exportViews()
            .find((each) => each.id === id) ?? view;
    const sessions = sessionNodesOfView(exported).map((node) => node.id);
    const { current, currentEndpointId: endpointId } = project.getState();
    if (endpointId === null) {
        return;
    }
    closeAfterSaving(place, endpointId, filesOfView(exported, current?.folder ?? null), () => {
        void askBeforeEndingAgents(
            (nodeId) => transportFor(endpointOfNodeId(nodeId)),
            sessions,
            ('name' in view ? view.name : undefined) ?? i18next.t('project:view.fallbackName'),
            () => deleteViewAction(id, place)
        );
    });
}

export function askViewSettings(id: string, place: WorkspaceStores): void {
    return viewDialog.set({ kind: 'settings', place, viewId: id });
}
