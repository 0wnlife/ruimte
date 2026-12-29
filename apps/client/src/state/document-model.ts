import {
    isCanvasView,
    isShownCanvasView,
    isDiagramView,
    isDrawingView,
    isOpenableView,
    isUnknownNode,
    type DeviceReference,
    type NodeTitleSource,
    type ProjectView,
    type ProjectViewLocal,
    type SplitLayout,
    type StandaloneNode
} from '@ruimte/contracts';
import type { StoreApi } from 'zustand';
import {
    cellAt,
    collapseTabHosts,
    dropAsTab,
    dropView,
    focusedViewId,
    locateView,
    showViewIn,
    shownViewIdsIn,
    singleLayout,
    viewIdsIn,
    type CellAt,
    type ShownView,
    type SplitZone
} from '@/layout/split';
import type { CanvasState } from '@/state/canvas';
import type { DiagramState } from '@/state/diagram';
import type { DocumentState } from '@/state/document';
import type { DrawingState } from '@/state/drawing';
import type { EditorRegistry } from '@/state/editors';

export interface TrashedView {
    view: ProjectView;
    index: number;
    local: ProjectViewLocal | undefined;
    /* The grid on either side of the deletion, so an undo with nothing moved in between puts back the very same one. */
    layout: { before: SplitLayout; after: SplitLayout | null } | null;
}

/*
 * A main canvas over the whole grid, which stays as it is under it. The document knows only its id and which canvases
 * of this project stand on it; the machine keeps the rest (`state/main-canvases.ts`).
 */
export interface Plane {
    id: string;
    members: readonly string[];
    /* The canvas a person works in, or null while the main canvas itself has the keyboard. */
    focused: string | null;
}

/* What showing a view did, with the main canvas that made way for it, so the way back leads there again. */
export interface ShownInGrid extends ShownView {
    plane: Plane | null;
}

/* The plane with the members that are still canvases of the project. */
export function planeWithin(plane: Plane | null, views: readonly ProjectView[]): Plane | null {
    if (plane === null) {
        return null;
    }

    const canvases = new Set(views.filter(isCanvasView).map((view) => view.id));
    const members = plane.members.filter((id) => canvases.has(id));

    if (members.length === plane.members.length) {
        return plane;
    }

    return { ...plane, members, focused: plane.focused !== null && canvases.has(plane.focused) ? plane.focused : null };
}

/* The view with the focus, which is none while a main canvas itself has it. */
export function focusedIdOf(state: Pick<DocumentState, 'layout' | 'plane'>): string | null {
    if (state.plane !== null) {
        return state.plane.focused;
    }

    return state.layout === null ? null : focusedViewId(state.layout);
}

/* The views a person has in front of them: those of the main canvas while one is up, else the front tab of every cell. */
export function shownViewIds(state: Pick<DocumentState, 'layout' | 'plane'>): readonly string[] {
    if (state.plane !== null) {
        return state.plane.members;
    }

    return state.layout === null ? [] : shownViewIdsIn(state.layout);
}

/* What a view list holds of the trashed views: the list without them, and their copies as the list has them now. */
export function splitTrash(views: ProjectView[], trashed: TrashedView[]): { views: ProjectView[]; trashed: TrashedView[] } {
    if (trashed.length === 0) {
        return { views, trashed };
    }
    const byId = new Map(views.map((view) => [view.id, view]));
    const hidden = new Set(trashed.map((entry) => entry.view.id));
    return {
        views: views.filter((view) => !hidden.has(view.id)),
        // A view another writer deleted meanwhile has nothing left to come back to.
        trashed: trashed.flatMap((entry) => {
            const current = byId.get(entry.view.id);
            return current === undefined ? [] : [{ ...entry, view: current }];
        })
    };
}

/* What a new standalone view needs: a chat and a terminal carry a node, a browser carries a page. */
export type StandaloneRequest =
    | { kind: 'chat' | 'terminal'; name: string; node: StandaloneNode }
    | { kind: 'design'; name: string; node: StandaloneNode; path: string }
    | { kind: 'browser'; name: string; url: string; browserOwner?: string }
    | { kind: 'device'; name: string; device: DeviceReference };

/* Null when the name and its source are already there, so a blur that keeps the name claims no edit. */
export function withRenamedNode(
    views: readonly ProjectView[],
    viewId: string,
    nodeId: string,
    title: string,
    source: NodeTitleSource | null
): ProjectView[] | null {
    const view = views.find((candidate) => candidate.id === viewId);
    if (!view || !isCanvasView(view)) {
        return null;
    }
    const node = view.nodes.find((candidate) => candidate.id === nodeId);
    if (!node || isUnknownNode(node) || (node.title === title && (node.titleSource ?? null) === source)) {
        return null;
    }
    const renamed = { ...node, title, titleSource: source ?? undefined };
    const nodes = view.nodes.map((candidate) => (candidate.id === nodeId ? renamed : candidate));
    return views.map((candidate) => (candidate.id === viewId ? { ...view, nodes } : candidate));
}

/*
 * Handed in rather than imported, so a test with stores of its own moves its views into its own
 * editors. An editor exists for exactly the views the document puts on screen.
 */
export interface DocumentPeers {
    canvases: EditorRegistry<CanvasState>;
    drawings: EditorRegistry<DrawingState>;
    diagrams: EditorRegistry<DiagramState>;
}

/* The editor of a canvas view while it is on screen, null otherwise. */
function canvasOf(viewId: string, peers: DocumentPeers): CanvasState | null {
    return peers.canvases.peek(viewId)?.getState() ?? null;
}

/*
 * Canvas editors follow the visible views. Drawing and diagram clients own their editors and may
 * still have unsaved file state, so this function only updates their shared focus.
 */
export function openEditors(
    views: ProjectView[],
    viewLocal: Record<string, ProjectViewLocal>,
    open: string[],
    focus: string | null,
    peers: DocumentPeers
): void {
    peers.canvases.keep(open);
    for (const viewId of open) {
        if (peers.canvases.peek(viewId) !== null) {
            continue;
        }
        const view = views.find((candidate) => candidate.id === viewId);
        if (view && isCanvasView(view)) {
            peers.canvases
                .of(viewId)
                .getState()
                .loadView(view, viewLocal[viewId] ?? null);
        }
    }
    peers.canvases.focus(focus);
    peers.drawings.focus(focus);
    peers.diagrams.focus(focus);
}

/* Every view that has an editor: all of the grid, background tabs included, and the canvases of the main canvas over it. */
export function openViewIds(state: Pick<DocumentState, 'layout' | 'plane'>): string[] {
    return [...new Set([...(state.layout === null ? [] : viewIdsIn(state.layout)), ...(state.plane?.members ?? [])])];
}

/*
 * A canvas on a main canvas looks through the camera of the main canvas; in a cell it looks again at what it did there.
 * It waits for the size of that cell, which its editor learns only once it is drawn there.
 */
function restoreCameras(viewIds: readonly string[], viewLocal: Record<string, ProjectViewLocal>, peers: DocumentPeers): void {
    for (const viewId of viewIds) {
        const store = peers.canvases.peek(viewId);

        if (store !== null) {
            const view = viewLocal[viewId]?.camera ?? null;
            store.setState({ pendingCamera: view === null ? { kind: 'fit' } : { kind: 'view', view } });
        }
    }
}

/* Where a view on screen stands. A drawing and a diagram keep their camera in their own editor, a canvas in its own. */
export function localOfView(view: ProjectView, peers: DocumentPeers): ProjectViewLocal {
    if (isDrawingView(view)) {
        return { camera: peers.drawings.peek(view.id)?.getState().viewCamera() ?? null, focusedNodeId: null };
    }
    if (isDiagramView(view)) {
        return { camera: peers.diagrams.peek(view.id)?.getState().viewCamera() ?? null, focusedNodeId: null };
    }
    const canvas = canvasOf(view.id, peers);
    if (canvas === null) {
        return { camera: null, focusedNodeId: null };
    }
    const locked = Object.values(canvas.locks).some(Boolean);
    return { camera: canvas.viewCamera(), focusedNodeId: canvas.bodyFocusId, ...(locked ? { locks: canvas.locks } : {}) };
}

/*
 * Where a node lands when it moves to another view: the middle of what that view looks at, live when
 * it stands in a cell and as it was stored otherwise.
 */
export function centerOfView(
    viewId: string,
    local: ProjectViewLocal | undefined,
    node: { w: number; h: number },
    peers: DocumentPeers
): { x: number; y: number } | null {
    const camera = canvasOf(viewId, peers)?.viewCamera() ?? local?.camera ?? null;
    if (camera === null) {
        return null;
    }
    return { x: Math.round(camera.center.x - node.w / 2), y: Math.round(camera.center.y - node.h / 2) };
}

/*
 * The layout and everything derived from which cell has the focus. Every mutation of the grid goes
 * through here, so the derived fields never drift from the layout.
 */
export function settledOn(
    views: ProjectView[],
    viewLocal: Record<string, ProjectViewLocal>,
    layout: SplitLayout | null,
    was: Pick<DocumentState, 'lastCanvasViewId'>,
    plane: Plane | null = null
): Pick<DocumentState, 'views' | 'viewLocal' | 'layout' | 'plane' | 'emptyLayout' | 'activeViewId' | 'lastCanvasViewId' | 'bodyFocused'> {
    layout = collapseTabHosts(layout);
    const activeViewId = focusedIdOf({ layout, plane });
    const active = cellViewOf({ views }, activeViewId);
    const canvas = active !== null && isCanvasView(active);
    return {
        views,
        viewLocal,
        layout,
        plane,
        emptyLayout: layout === null,
        activeViewId,
        lastCanvasViewId: canvas && isShownCanvasView(active) ? activeViewId : was.lastCanvasViewId,
        /* A view of its own has no canvas to fall back to, so the keyboard starts inside its body.
           A loose view is not in the list, and is no canvas either. */
        bodyFocused: activeViewId !== null && !canvas
    };
}

/* The ids standing in cells that are not views of the project: loose views, whose content the files hold. */
export function looseIdsOf(state: Pick<DocumentState, 'views' | 'layout'>): string[] {
    return state.layout === null ? [] : viewIdsIn(state.layout).filter((id) => !state.views.some((view) => view.id === id));
}

export function canStandInCell(state: Pick<DocumentState, 'views' | 'layout' | 'isElsewhere'>, id: string): boolean {
    const view = cellViewOf(state, id);
    const standing = state.layout !== null && locateView(state.layout, id) !== null;
    // A view that stands here may move within this grid, whatever the list of windows says at this moment.
    return view === null ? standing : isOpenableView(view) && (standing || !state.isElsewhere(id));
}

let heldInCell: (viewId: string) => boolean = () => false;

/* Handed in by `state/files.ts`, which knows the pins and the edits and stands above the document. */
export function provideHeldInCell(check: (viewId: string) => boolean): void {
    heldInCell = check;
}

/* Whether another view may not take the place of this one: a pinned loose tab, or edits that would go with it. */
export function isHeldInCell(viewId: string | null): boolean {
    return viewId !== null && heldInCell(viewId);
}

/*
 * Shows a view in the grid, which takes the place of a main canvas over it. Null when there is nothing to go back to: the
 * view was in front already, or the grid was empty.
 */
export function showInGrid({ get, commit }: Pick<DocumentKit, 'get' | 'commit'>, id: string, newTab = false): ShownInGrid | null {
    const { layout, plane } = get();
    const moved = layout === null ? null : showViewIn(layout, id, { newTab: newTab || isHeldInCell(focusedViewId(layout)) });

    if (moved !== null) {
        commit(moved.layout);

        return { ...moved, plane };
    }

    const next = layout ?? singleLayout(id);

    if (layout === null || plane !== null) {
        commit(next);
    }

    return plane === null ? null : { layout: next, at: next.focus, replaced: null, from: next.focus, plane };
}

/* A view into a cell's zone. One that would take the place of a held view becomes a tab beside it. */
export function dropBesideHeld(layout: SplitLayout, viewId: string, at: CellAt, zone: SplitZone): SplitLayout {
    const target = cellAt(layout, at);
    const replaces = zone === 'center' && target !== null && locateView(layout, viewId) === null;
    return replaces && isHeldInCell(target.viewId) ? dropAsTab(layout, viewId, at, null) : dropView(layout, viewId, at, zone);
}

/* The view of the project with this id; a loose view is none, since the document does not hold it. */
export function cellViewOf(state: Pick<DocumentState, 'views'>, id: string | null): ProjectView | null {
    return state.views.find((view) => view.id === id) ?? null;
}

export interface DocumentKit {
    set: StoreApi<DocumentState>['setState'];
    get: () => DocumentState;
    peers: DocumentPeers;
    /* Without a `plane` the grid is what a person sees next, so a main canvas over it makes way. */
    commit(layout: SplitLayout | null, plane?: Plane | null): void;
    change(move: (layout: SplitLayout) => SplitLayout | null): void;
    write(views: ProjectView[] | null): void;
}

export function createDocumentKit(set: DocumentKit['set'], get: DocumentKit['get'], peers: DocumentPeers): DocumentKit {
    /*
     * The one way the grid moves. Every editor on screen writes itself back first, because the
     * cell that is about to close may be holding edits and a camera that are only in that editor;
     * then the layout moves and the editors are opened and let go of to match it.
     */
    const commit = (layout: SplitLayout | null, plane: Plane | null = null): void => {
        const state = get();
        const views = state.exportViews();
        const viewLocal = { ...state.viewLocal, ...state.exportLocal().views };
        const settled = settledOn(views, viewLocal, layout, state, plane);
        set({ ...settled, maximized: null });
        openEditors(views, viewLocal, openViewIds(settled), settled.activeViewId, peers);
        restoreCameras(state.plane?.members.filter((id) => plane?.members.includes(id) !== true) ?? [], viewLocal, peers);
    };

    const change = (move: (layout: SplitLayout) => SplitLayout | null): void => {
        const { layout } = get();
        const next = layout === null ? layout : move(layout);
        // A cell or a tab that closes under a main canvas does not take the main canvas away.
        if (next !== layout) {
            commit(next, get().plane);
        }
    };

    /* What the pure operations in contracts hand back: a new list, or null for a call that asked
       for what is already there, which claims no edit and so does not make the project dirty. */
    const write = (views: ProjectView[] | null): void => {
        if (views !== null) {
            set((state) => ({ views, edits: state.edits + 1 }));
        }
    };

    return { set, get, peers, commit, change, write };
}
