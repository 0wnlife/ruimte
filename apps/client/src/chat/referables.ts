import type { OutsideReference } from '@adecore/agents-react';
import { REFERENCE_ICONS, type Referable, type ReferableKind, type Referables } from '@adecore/agents-react/chat';
import {
    artifactOfReference,
    artifactReferenceId,
    canvasesOn,
    canvasTextName,
    designNodeChats,
    isAgentKind,
    isCanvasView,
    isChatNode,
    isDividerView,
    isExternalActor,
    isGroundView,
    isSameCanvas,
    isUnlistedView,
    mainCanvasUnder,
    type ArtifactSummary,
    type MainCanvas,
    type MainCanvasGround,
    type ProjectNode,
    type ProjectReferablesResult,
    type ProjectText,
    type ProjectView
} from '@ruimte/contracts';
import { Package, Plug } from 'lucide-react';
import { useRef, useSyncExternalStore } from 'react';
import { useReachedProjects, useReachedReferables } from '@/chat/reached-referables';
import { useExtensionReferables } from '@/extensions/chat-references';
import { useChatDrawers } from '@/extensions/drawn-chats';
import { listedArtifacts, useArtifactList } from '@/output/artifacts';
import { openArtifact } from '@/output/open';
import { showInProject } from '@/project/open';
import { readProjectSource, subscribeProjectSource, type ProjectSource } from '@/project/project-source';
import { revealNode, showInPlace } from '@/project/views';
import { loadedCanvas, type TextElement } from '@/state/canvas';
import { showGround } from '@/state/ground';
import { memoByIdentity } from '@/state/identity-memo';
import { isThisMachine } from '@/state/local-machine';
import { mainCanvasesOf, useMainCanvases } from '@/state/main-canvases';
import { projectIdIn, placeOf, placeInFront } from '@/state/places';
import { useProject } from '@/state/project';
import { useServers } from '@/state/server';
import { useUi } from '@/state/ui';
import type { NodesOfView } from '@/state/view-nodes';
import { useProjectStores, defaultWorkspaceStores } from '@/state/workspace';
import type { WorkspaceStores } from '@/state/workspace-stores';

type ReachedProject = ProjectReferablesResult['projects'][number];
type Trail = NonNullable<Referable['trail']>;

/* What a `#` reads of a node. The project source hands over each of these, and a drag or a resize changes none. */
type ReferableNode = Pick<ProjectNode, 'id' | 'kind' | 'title' | 'viewId' | 'path' | 'device' | 'machine' | 'chats'>;

/* A reader of a canvas view's texts, handed in so a test can pass its own. */
type TextsOfView = (view: ProjectView) => readonly ProjectText[];

/*
 * A node as a `#` reaches it, or null for one no verb reaches: a group, a node with nothing to read,
 * one on another machine. A node showing a drawing or a diagram stands for that view.
 */
function nodeReferable(node: ReferableNode): Omit<Referable, 'group'> | null {
    if (node.machine !== undefined) {
        return null;
    }
    switch (node.kind) {
        case 'chat':
        case 'terminal':
        case 'note':
        case 'browser':
            return { id: node.id, name: node.title, kind: node.kind };
        case 'design':
            return { id: node.id, name: node.title, kind: 'design' };
        case 'drawing':
        case 'diagram':
            return node.viewId ? { id: node.viewId, name: node.title, kind: node.kind } : null;
        case 'file':
            return node.path ? { id: node.id, name: node.title, kind: 'file' } : null;
        case 'device':
            return node.device ? { id: node.id, name: node.title, kind: 'device' } : null;
        default:
            return null;
    }
}

/* True for the chat or design node whose chat this is, a later chat of a design included. */
function holdsChat(node: ReferableNode, chatId: string): boolean {
    if (!isChatNode(node)) {
        return false;
    }

    return node.id === chatId || (node.kind === 'design' && designNodeChats(node).some((chat) => chat.id === chatId));
}

const VIEW_KINDS: ReadonlySet<string> = new Set<ReferableKind>([
    'canvas',
    'design',
    'chat',
    'terminal',
    'browser',
    'device',
    'drawing',
    'diagram',
    'file',
    'database'
]);

function viewReferable(view: ProjectView, draws?: (extensionId: string) => boolean): Referable | null {
    if (isDividerView(view) || isUnlistedView(view, draws) || !VIEW_KINDS.has(view.kind)) {
        return null;
    }
    return { id: view.id, name: view.name, kind: view.kind as ReferableKind, group: 'views' };
}

/*
 * The later chats of a design, which are no view or node of their own and stand under the design, itself under
 * `above`. The design's id is its first chat, so for that chat the design is left out and these stand on their own.
 */
function laterDesignChats(design: { id: string; name: string; chats?: ProjectNode['chats'] }, group: Referable['group'], above: Trail = []): Referable[] {
    const trail = [...above, { id: design.id, name: design.name, kind: 'design' as const }];

    return designNodeChats(design).map((chat) => ({ id: chat.id, name: chat.name, kind: 'chat' as const, group, trail }));
}

/* A node on a canvas as a `#` reaches it, with the later chats of a design node under it. */
function nodeReferables(node: ReferableNode, group: Referable['group'], above: Trail = []): Referable[] {
    const found = nodeReferable(node);

    if (found === null) {
        return [];
    }

    const own: Referable = { ...found, group, ...(above.length === 0 ? {} : { trail: above }) };

    return node.kind === 'design' ? [own, ...laterDesignChats({ id: node.id, name: node.title, chats: node.chats }, group, above)] : [own];
}

const NO_CANVASES: ReadonlySet<string> = new Set();

/* The canvas a chat stands on. A later chat of a design node is no node of its own, so it is the one its design stands on. */
function canvasOfChat(views: readonly ProjectView[], nodesOf: NodesOfView<ReferableNode>, chatId: string): ProjectView | undefined {
    return views.find((view) => isCanvasView(view) && view.hidden !== true && nodesOf(view).some((node) => holdsChat(node, chatId)));
}

/*
 * What a message of `chatId` may point at with `#`: the nodes and texts of the canvas it is a node of,
 * then the views in sidebar order, never the chat itself. Two of one name and kind are told apart by
 * the canvas the node stands on. `besides` are the other canvases of its main canvas, whose terminals and
 * chats it may message once pointed at them. Of what stands on a main canvas itself another chat is offered no more
 * than those, since it is on no canvas of the project.
 */
export function projectReferables(
    views: readonly ProjectView[],
    nodesOf: NodesOfView<ReferableNode>,
    textsOf: TextsOfView,
    chatId: string,
    draws?: (extensionId: string) => boolean,
    besides: (canvasId: string) => ReadonlySet<string> = () => NO_CANVASES
): Referable[] {
    const canvas = canvasOfChat(views, nodesOf, chatId);
    const beside = canvas === undefined ? NO_CANVASES : besides(canvas.id);
    const onCanvas: Referable[] =
        canvas === undefined
            ? []
            : [
                  ...nodesOf(canvas)
                      .flatMap((node) => nodeReferables(node, 'canvas'))
                      .filter((item) => item.id !== chatId),
                  ...textsOf(canvas).map((text) => ({ id: text.id, name: canvasTextName(text.text), kind: 'text' as const, group: 'canvas' as const }))
              ];
    const taken = new Set([chatId, ...onCanvas.map((item) => item.id)]);
    // A chat view stands on no canvas, so it reaches a node through the canvas that node stands on.
    const nodesUnder = (view: ProjectView): Referable[] => {
        if ((canvas !== undefined && !beside.has(view.id)) || chatId === '' || !isCanvasView(view) || view.hidden === true) {
            return [];
        }

        const trail = [{ id: view.id, name: view.name, kind: 'canvas' as const }];

        const items = nodesOf(view).flatMap((node) => nodeReferables(node, 'views', trail));

        return canvas === undefined && !isGroundView(view) ? items : items.filter(({ kind }) => isAgentKind(kind));
    };
    const offered = views.flatMap((view) => {
        const own = viewReferable(view, draws);

        return own === null ? nodesUnder(view) : [own, ...(view.kind === 'design' ? laterDesignChats(view, 'views') : []), ...nodesUnder(view)];
    });
    // A node showing a drawing or a diagram has the id of that view, which is offered once, as a view.
    const viewIds = new Set(views.map((view) => view.id));
    const items = [...onCanvas, ...offered.filter((item) => !taken.has(item.id) && (item.trail === undefined || !viewIds.has(item.id)))];

    if (canvas === undefined) {
        return items;
    }

    const labelCounts = new Map<string, number>();

    for (const item of items) {
        const key = `${item.kind}\0${item.name.toLowerCase()}`;

        labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
    }

    return items.map((item) =>
        item.group === 'canvas' && (labelCounts.get(`${item.kind}\0${item.name.toLowerCase()}`) ?? 0) > 1 ? { ...item, detail: canvas.name } : item
    );
}

/* Where a chat stands, as far as it decides what a `#` opens for it in another project. */
interface ChatStanding {
    /* It stands on no canvas, so it messages any terminal or chat a person points it at. */
    loose: boolean;
    /* Every canvas of the main canvas it stands on, the one with the nodes of the main canvas itself included; none for a canvas by itself. */
    canvases: readonly MainCanvasGround[];
    /* The machine lets agents reach all open projects, which also opens reading there. */
    reachesAll: boolean;
}

/*
 * What of the other projects a chat may point at. Chats is there for a loose chat alone: an agent reads
 * nothing in it, and a chat on a canvas messages nobody there but what stands on its main canvas itself.
 */
export function referablesElsewhere(reached: readonly ReachedProject[], { loose, canvases, reachesAll }: ChatStanding): readonly ReachedProject[] {
    return reached.flatMap((entry) => {
        const { project, items } = entry;

        if (loose || (reachesAll && project.scratch !== true)) {
            return [entry];
        }

        const beside = items.filter(({ kind, canvas }) => {
            const on = canvas === undefined ? null : { projectId: project.projectId, viewId: canvas.id };

            return isAgentKind(kind) && on !== null && canvases.some((other) => isSameCanvas(other, on));
        });

        return beside.length === 0 ? [] : [{ project, items: beside }];
    });
}

/*
 * The other open projects under a heading each, behind the chat's own project, which keeps the first
 * place. Nothing changes while there is no other project to tell it apart from.
 */
export function withReachedProjects(
    items: readonly Referable[],
    own: { projectId: string; name: string } | null,
    reached: readonly ReachedProject[]
): readonly Referable[] {
    const others = reached.filter(({ project }) => project.projectId !== own?.projectId);

    if (others.length === 0 || own === null) {
        return items;
    }

    const section = { id: own.projectId, name: own.name, current: true };

    return [
        ...items.map((item) => (item.group === 'canvas' ? item : { ...item, section })),
        ...others.flatMap(({ project, items: offered }) => {
            const step = { id: project.projectId, name: project.name, kind: 'project' as const };

            return offered.flatMap((item) => {
                if (!(item.kind in REFERENCE_ICONS) || item.kind === 'project') {
                    return [];
                }

                const inside = item.canvas === undefined ? [] : [{ ...item.canvas, kind: 'canvas' as const }];

                return [
                    {
                        id: item.id,
                        name: item.name,
                        kind: item.kind as ReferableKind,
                        group: 'views' as const,
                        trail: [step, ...inside],
                        section: { id: project.projectId, name: project.name }
                    }
                ];
            });
        })
    ];
}

const NO_TEXTS: readonly ProjectText[] = [];

/* One list per state of an editor's texts, so the list is a new one only once a text changed. */
const liveTexts = memoByIdentity((texts: Record<string, TextElement>): readonly ProjectText[] => Object.values(texts));

/* The texts of a canvas view: what its editor holds while it is on screen, else what the document has. */
function textsOfView(view: ProjectView, canvases: WorkspaceStores['canvases']): readonly ProjectText[] {
    if (!isCanvasView(view)) {
        return NO_TEXTS;
    }

    const live = loadedCanvas(view.id, canvases);

    return live === null ? view.texts : liveTexts(live.texts);
}

/* A `#` reads a text's id and body alone, and moving any node hands a canvas a new record of its texts. */
function sameTexts(before: readonly ProjectText[], next: readonly ProjectText[] | undefined): boolean {
    if (before === next) {
        return true;
    }

    return next !== undefined && before.length === next.length && before.every((text, at) => text.id === next[at]!.id && text.text === next[at]!.text);
}

function sameReferables(before: readonly Referable[], next: readonly Referable[]): boolean {
    return (
        before.length === next.length &&
        before.every((item, i) => {
            const other = next[i]!;

            return (
                item.id === other.id &&
                item.name === other.name &&
                item.kind === other.kind &&
                item.group === other.group &&
                item.detail === other.detail &&
                item.trail?.map((step) => step.name).join() === other.trail?.map((step) => step.name).join()
            );
        })
    );
}

interface ReferablesRead {
    readonly source: ProjectSource;
    readonly texts: readonly (readonly ProjectText[])[];
    readonly chatId: string;
    readonly draws: (extensionId: string) => boolean;
    readonly canvasesBeside: CanvasesBeside;
    readonly found: ProjectReferables;
}

/* Every canvas of the main canvas that a canvas of the open project stands on. */
type CanvasesBeside = (canvasId: string) => readonly MainCanvasGround[];

interface ProjectReferables {
    readonly items: readonly Referable[];
    /* The canvas the chat stands on; null for none. */
    readonly canvasId: string | null;
}

/*
 * The project's referables, read again only once a row of the project or a text changed: a canvas
 * tells every frame of a drag, which changes neither. A change that leaves every item as it was,
 * such as a node's status, hands back the list a composer already has.
 */
function useProjectReferables(
    chatId: string,
    draws: (extensionId: string) => boolean,
    projectId: string | undefined,
    canvasesBeside: CanvasesBeside
): ProjectReferables {
    const stores = useProjectStores();
    const textsOf = (view: ProjectView) => textsOfView(view, stores.canvases);
    const last = useRef<ReferablesRead | null>(null);
    const snapshot = (): ProjectReferables => {
        const source = readProjectSource(stores);
        const texts = source.views.map(textsOf);
        const known = last.current;

        if (
            known !== null &&
            known.source === source &&
            known.chatId === chatId &&
            known.draws === draws &&
            known.canvasesBeside === canvasesBeside &&
            known.texts.every((list, at) => sameTexts(list, texts[at]))
        ) {
            return known.found;
        }

        const besides = (canvasId: string): ReadonlySet<string> =>
            new Set(
                canvasesBeside(canvasId)
                    .filter((canvas) => canvas.projectId === projectId && canvas.viewId !== canvasId)
                    .map((canvas) => canvas.viewId)
            );
        const items = projectReferables(source.views, source.nodesOf, textsOf, chatId, draws, besides);
        const canvasId = canvasOfChat(source.views, source.nodesOf, chatId)?.id ?? null;
        const found = known !== null && known.found.canvasId === canvasId && sameReferables(known.found.items, items) ? known.found : { items, canvasId };

        last.current = { source, texts, chatId, draws, canvasesBeside, found };

        return found;
    };

    return useSyncExternalStore((listener) => subscribeProjectSource(listener, stores), snapshot);
}

/* A chip's click: a view opens, a node is zoomed to on its canvas, which comes to the front first. */
function openHere(id: string, place: WorkspaceStores): void {
    if (place.document.getState().views.some((view) => view.id === id)) {
        showInPlace(id, place);
        return;
    }
    revealNode(id, place);
}

/* An artifact in the Output of the open project, which `useOutputReferables` keeps read while a chat is on screen. */
function keptArtifact(endpointId: string, artifactId: string, place: WorkspaceStores): ArtifactSummary | undefined {
    const projectId = projectIdIn(place);

    return projectId === null ? undefined : listedArtifacts(endpointId, { projectId }).find((artifact) => artifact.artifactId === artifactId);
}

/* A reference in another project opens that project first. Two projects can hold one id, such as the `main` canvas, and then the one on screen wins. */
export function openReference(endpointId: string, id: string): void {
    const place = placeInFront();
    const named = artifactOfReference(id);

    if (named !== null) {
        const kept = keptArtifact(endpointId, named.artifactId, place);

        // The latest is opened as the latest, so the view goes on to the next version by itself.
        openArtifact(place, named.artifactId, kept?.title ?? '', named.versionId === kept?.latest.versionId ? null : named.versionId);
        return;
    }

    const holders = (useReachedReferables.getState().byEndpoint[endpointId] ?? []).filter(({ items }) => items.some((item) => item.id === id));
    const own = projectIdIn(place);
    const elsewhere = holders[0];

    if (elsewhere === undefined || holders.some(({ project }) => project.projectId === own)) {
        openHere(id, place);
        return;
    }

    const beside = placeOf(elsewhere.project.projectId, endpointId);

    // On the same main canvas already, so a person stays where they are.
    if (beside !== null) {
        openHere(id, beside);
        return;
    }

    // Another window is told of a view, so a node there comes up as its canvas.
    const viewId = elsewhere.items.find((item) => item.id === id)?.canvas?.id ?? id;
    const ground = showGround({ endpointId, projectId: elsewhere.project.projectId, viewId });

    // What stands on a main canvas itself is found there, not in Chats.
    if (ground !== null) {
        void ground.then((open) => {
            if (open !== null) {
                openHere(id, open.stores);
            }
        });
        return;
    }

    void showInProject(endpointId, elsewhere.project.projectId, viewId, () => openHere(id, defaultWorkspaceStores));
}

/* What a chip stands for that is none of the items. An external MCP client that sent a message: the MCP tab lists it, and only this machine's settings show its clients. */
export function outsideReference(endpointId: string, id: string): OutsideReference | null {
    const named = artifactOfReference(id);

    // The list names each artifact at its latest version, so an earlier one is found here.
    if (named !== null) {
        return keptArtifact(endpointId, named.artifactId, placeInFront()) === undefined ? null : { icon: Package, open: () => openReference(endpointId, id) };
    }

    if (!isExternalActor(id)) {
        return null;
    }

    return {
        icon: Plug,
        open: isThisMachine(endpointId) ? () => useUi.getState().setSettings({ open: true, section: 'mcp', target: 'tunnels.mcp' }) : null
    };
}

/* An array per list the machine sent, so every row of every chat reads the same one. */
const outputReferables = memoByIdentity((artifacts: readonly ArtifactSummary[]): readonly Referable[] =>
    artifacts.map(({ artifactId, title, latest }) => ({
        id: artifactReferenceId(artifactId, latest.versionId),
        name: title,
        kind: 'artifact',
        group: 'output'
    }))
);

const NO_ARTIFACTS: readonly ArtifactSummary[] = [];

/* The Output of the open project, each artifact at its latest version. */
function useOutputReferables(endpointId: string, projectId: string | undefined): readonly Referable[] {
    const answers = useServers((s) => s.byEndpoint[endpointId]?.outputReferences === true) && projectId !== undefined;
    const list = useArtifactList(endpointId, projectId === undefined ? {} : { projectId }, answers);

    return outputReferables(list?.artifacts ?? NO_ARTIFACTS);
}

const NONE_BESIDE: readonly MainCanvasGround[] = [];

/* One reader per list the machine sent and project, so a composer reads its list again only once one of them changed. */
const readersOf = memoByIdentity((mainCanvases: readonly MainCanvas[]) => {
    const readers = new Map<string, CanvasesBeside>();

    return (projectId: string): CanvasesBeside => {
        const read = (canvasId: string): readonly MainCanvasGround[] => {
            const mainCanvas = mainCanvasUnder(mainCanvases, { projectId, viewId: canvasId });

            return mainCanvas === null ? NONE_BESIDE : canvasesOn(mainCanvas);
        };
        const reader = readers.get(projectId) ?? read;

        readers.set(projectId, reader);

        return reader;
    };
});

function canvasesBesideOf(mainCanvases: readonly MainCanvas[], projectId: string | undefined): CanvasesBeside {
    return readersOf(mainCanvases)(projectId ?? '');
}

/* The open project's views, nodes and Output for a chat's `#`; a machine from before `viewReferences` is offered its chats only. */
export function useReferables(endpointId: string, chatId: string): Referables {
    const draws = useChatDrawers();
    const own = useProject((s) => s.current);
    const mainCanvases = useMainCanvases((s) => mainCanvasesOf(s, endpointId));
    const canvasesBeside = canvasesBesideOf(mainCanvases, own?.projectId);
    const { items, canvasId } = useProjectReferables(chatId, draws, own?.projectId, canvasesBeside);
    const chatsOnly = useServers((s) => s.byEndpoint[endpointId]?.viewReferences !== true);
    const reachesAll = useServers((s) => s.byEndpoint[endpointId]?.reachOpenProjects === true);
    const reached = useReachedProjects(endpointId);
    const output = useOutputReferables(endpointId, own?.projectId);
    const fromExtensions = useExtensionReferables();
    const inProject = output.length === 0 ? items : [...items, ...output];

    const elsewhere = referablesElsewhere(reached, {
        loose: chatId !== '' && canvasId === null,
        canvases: canvasId === null ? NONE_BESIDE : canvasesBeside(canvasId),
        reachesAll
    });

    return { items: [...withReachedProjects(inProject, own, elsewhere), ...fromExtensions], chatsOnly };
}
