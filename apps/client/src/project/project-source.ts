import { isCanvasView, type ProjectView } from '@ruimte/contracts';
import { useSyncExternalStore } from 'react';
import { type CanvasNode } from '@/state/canvas';
import { openViewIds } from '@/state/document';
import { memoByIdentity } from '@/state/identity-memo';
import { nodesOfViewIn, type NodesOfView } from '@/state/view-nodes';
import { useProjectStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';

/* What a reader of the project's rows takes of a node: its chrome, who it talks to and what it shows. A drag or a resize changes none of it. */
const ROW_FIELDS = [
    'id',
    'kind',
    'title',
    'titleSource',
    'provider',
    'cwd',
    'status',
    'machine',
    'chats',
    'viewId',
    'path',
    'device'
] as const satisfies readonly (keyof CanvasNode)[];

export type ProjectSourceNode = Pick<CanvasNode, (typeof ROW_FIELDS)[number]>;

export interface ProjectSource {
    views: ProjectView[];
    activeViewId: string | null;
    openViewIds: string[];
    nodes: Record<string, readonly ProjectSourceNode[]>;
    nodesOf: NodesOfView<ProjectSourceNode>;
}

const cached = new WeakMap<WorkspaceStores, ProjectSource>();

function project(node: CanvasNode): ProjectSourceNode {
    // The type is the list's own, so a field added to `ROW_FIELDS` is copied here and compared below.
    return Object.fromEntries(ROW_FIELDS.map((field) => [field, node[field]])) as ProjectSourceNode;
}

const rowNodes = memoByIdentity((nodes: readonly CanvasNode[]): readonly ProjectSourceNode[] => nodes.map(project));

function sameNode(before: ProjectSourceNode | undefined, next: ProjectSourceNode): boolean {
    return before !== undefined && ROW_FIELDS.every((field) => before[field] === next[field]);
}

function sameNodes(before: readonly ProjectSourceNode[] | undefined, next: readonly ProjectSourceNode[]): boolean {
    return before === next || (before !== undefined && before.length === next.length && next.every((node, at) => sameNode(before[at], node)));
}

/* The camera, the selection, geometry and the save state change no sidebar row. */
export function sameProjectSource(before: ProjectSource, next: ProjectSource): boolean {
    return (
        before.views === next.views &&
        before.activeViewId === next.activeViewId &&
        before.openViewIds.length === next.openViewIds.length &&
        before.openViewIds.every((id, at) => id === next.openViewIds[at]) &&
        Object.keys(before.nodes).length === Object.keys(next.nodes).length &&
        Object.entries(next.nodes).every(([id, nodes]) => sameNodes(before.nodes[id], nodes))
    );
}

/* The source as it stands, the same object until a row changes; for a reader that derives its own snapshot from it. */
export function readProjectSource(stores: WorkspaceStores): ProjectSource {
    const document = stores.document.getState();
    const nodesOf = nodesOfViewIn(stores);
    const known = cached.get(stores);
    const nodes = Object.fromEntries(document.views.flatMap((view) => (isCanvasView(view) ? [[view.id, rowNodes(nodesOf(view))]] : [])));
    const next: ProjectSource = {
        views: document.views,
        activeViewId: document.activeViewId,
        openViewIds: openViewIds(document),
        nodes,
        nodesOf: (view) => nodes[view.id] ?? []
    };
    if (known !== undefined && sameProjectSource(known, next)) {
        return known;
    }
    cached.set(stores, next);
    return next;
}

export function subscribeProjectSource(listener: () => void, { document, canvases }: Pick<WorkspaceStores, 'document' | 'canvases'>): () => void {
    const offDocument = document.subscribe((state, previous) => {
        if (
            state.views !== previous.views ||
            state.layout !== previous.layout ||
            state.plane !== previous.plane ||
            state.activeViewId !== previous.activeViewId
        ) {
            listener();
        }
    });
    // Chat references also read the canvas texts. Measuring the new cell changes neither list.
    const offCanvases = canvases.subscribe((_viewId, state, previous) => {
        if (state.nodes !== previous.nodes || state.order !== previous.order || state.viewId !== previous.viewId || state.texts !== previous.texts) {
            listener();
        }
    });
    const offShape = canvases.subscribeShape(listener);
    return () => {
        offDocument();
        offCanvases();
        offShape();
    };
}

function noopSubscribe(): () => void {
    return () => {};
}

function emptySource(): null {
    return null;
}

export function useProjectSource(): ProjectSource;
export function useProjectSource(enabled: boolean): ProjectSource | null;
export function useProjectSource(enabled = true): ProjectSource | null {
    const stores = useProjectStores();

    return useSyncExternalStore(
        enabled ? (listener) => subscribeProjectSource(listener, stores) : noopSubscribe,
        enabled ? () => readProjectSource(stores) : emptySource
    );
}
