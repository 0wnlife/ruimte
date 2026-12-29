import { centerOf } from '@adecore/utils/geometry';
import { ActionRefusal, type ActionHandlers } from '@ruimte/actions';
import {
    clipText,
    isCanvasView,
    isDiagramView,
    isDrawingView,
    isGroundView,
    isSessionView,
    isUnknownNode,
    lineEndOf,
    nodeColorOf,
    nodeColorPatch,
    type ProjectNode,
    type ProjectView,
    type ProviderInfo,
    nodeChats
} from '@ruimte/contracts';
import i18next from 'i18next';
import {
    agentFor,
    canvasNow,
    canvasOnScreen,
    deletionConsequences,
    hasNode,
    historyUndo,
    isOnScreen,
    lastStep,
    nodeOnScreen,
    quoted,
    refuseResumeWithout,
    refuseUnreachableBrowser,
    sessionOf,
    sessionsEnded,
    storedFilePath,
    unknownCanvas
} from '@/actions/action-reach';
import { crossMoveSteps, itemsMover, moveItemsActions, type WholeSaving } from '@/actions/move-items-actions';
import { agentNodeOptions } from '@/agents/nodes';
import { centerWorld, isMeasured, visibleRect, type Point, type Rect } from '@/canvas-model/math';
import { LOCK_KEYS } from '@/canvas/locks';
import { liesWithin, nearestFreeNodeRect } from '@/canvas/place-node';
import { basenameOf } from '@/paths/file-path';
import { nodeDeletionFacts, saveNodeFiles, type ViewDeletionMachine } from '@/project/view-deletion';
import { type AddNodeOptions, type CanvasState, type Locks, type NodeKind } from '@/state/canvas';
import { goingWithDelete } from '@/state/canvas-model';
import { useDesignChat } from '@/state/design-chat';
import { defaultNodeSize } from '@/state/node-size';
import { nodesOfViewIn } from '@/state/view-nodes';
import type { WorkspaceStores } from '@/state/workspace-stores';

/* What the canvas actions reach outside the document; a test hands in a fake of each. */
interface CanvasReach {
    /* The agent CLIs of the machine the project runs on. */
    providers(): readonly ProviderInfo[];
    viewDeletion: ViewDeletionMachine;
    /* The project file, for a move that is saved whole or not at all. */
    saving: WholeSaving;
    /* What stands around a canvas on its main canvas, which a node without a place stays clear of. */
    around(viewId: string): readonly Rect[];
}

/* A name needs no editor, so a rename also reaches a canvas on no cell, through the view the document keeps. */
function nodeToName(stores: WorkspaceStores, viewId: string, nodeId: string): ProjectNode | undefined {
    const view = stores.document.getState().views.find((candidate) => candidate.id === viewId);
    if (!view || !isCanvasView(view)) {
        throw unknownCanvas(viewId);
    }
    return nodesOfViewIn(stores)(view).find((node) => node.id === nodeId);
}

/* Enough for the first words of a text, which has no size until it holds some. */
const TEXT_ROOM = { w: 240, h: 48 };

/* Where a chat or terminal gets a folder of its own: in Chats, on a main canvas itself. Undefined on any other canvas. */
function homeFolderOn(view: ProjectView, stores: WorkspaceStores): string | undefined {
    return isGroundView(view) ? stores.project.getState().current?.folder : undefined;
}

function addNodeInFreeSpace(canvas: CanvasState, around: readonly Rect[], kind: NodeKind, options: AddNodeOptions): string | null {
    const visible = isMeasured(canvas.viewport) ? visibleRect(canvas.camera, canvas.viewport) : undefined;
    const placed = nearestFreeNodeRect([...Object.values(canvas.nodes), ...around], defaultNodeSize(kind), centerWorld(canvas), visible);
    const id = canvas.addNode(kind, centerOf(placed), options);
    // With no free room in view it lands beside the rest, and the camera goes to it.
    if (id !== null && visible !== undefined && !liesWithin(visible, placed)) {
        canvas.goToNode(id);
    }
    return id;
}

/* The middle of what the canvas shows, for a text, or the nearest point to it that is not in the frame of another canvas. */
function middleClearOf(canvas: CanvasState, around: readonly Rect[]): Point {
    const middle = centerWorld(canvas);

    return around.length === 0 ? middle : centerOf(nearestFreeNodeRect(around, TEXT_ROOM, middle));
}

/* The editor of a view on screen: a canvas, a drawing and a diagram each keep their own history and camera. */
function editorOnScreen({ document, canvases, drawings, diagrams }: WorkspaceStores, viewId: string, doing: string) {
    const state = document.getState();
    const view = state.views.find((candidate) => candidate.id === viewId);
    const refusal = () => new ActionRefusal('inactive-view', `Open the target canvas, drawing or diagram before ${doing}.`);
    if (!view || !(isCanvasView(view) || isDrawingView(view) || isDiagramView(view))) {
        throw refusal();
    }
    const editors = isCanvasView(view) ? canvases : isDrawingView(view) ? drawings : diagrams;
    const live = () => editors.peek(viewId)?.getState() ?? null;
    if (!isOnScreen(state, viewId) || live() === null) {
        throw refusal();
    }
    return { view, editor: () => live()! };
}

function linesOf(canvas: CanvasState, nodeId: string): number {
    return canvas.edges.filter((edge) => edge.from === nodeId || edge.to === nodeId).length;
}

function linesRemoved(lines: number): string {
    return `${lines} ${lines === 1 ? 'line' : 'lines'} drawn to it will be removed.`;
}

/* The nodes a delete takes: the ones named, and what a collapsed group among them hides. */
function goingWith(canvas: CanvasState, nodeIds: readonly string[]): ProjectNode[] {
    return goingWithDelete(nodeIds, canvas.nodes, canvas.texts, canvas.lines).flatMap((id) => canvas.nodes[id] ?? []);
}

export function canvasActions(stores: WorkspaceStores, reach: CanvasReach): ActionHandlers<void> {
    const { document } = stores;
    const { providers, viewDeletion, saving, around } = reach;
    const moves = crossMoveSteps(stores, saving);
    const moveItems = itemsMover(document, moves);
    return {
        ...moveItemsActions(moveItems),
        'node.focus': ({ viewId, nodeId }) => {
            // A later chat of a design is no node: the design that holds it goes in front, on that chat.
            const holderId = lineEndOf(Object.values(canvasOnScreen(stores, viewId).canvas.nodes), nodeId);
            const { view, canvas, node } = nodeOnScreen(stores, viewId, holderId);
            if (holderId !== nodeId) {
                useDesignChat.getState().pick(holderId, nodeId);
            }
            canvas.goToNode(holderId);
            return {
                output: {
                    viewId,
                    view: view.name,
                    nodeId,
                    node: node.title,
                    kind: node.kind
                }
            };
        },
        'node.rename': ({ viewId, nodeId, name }) => {
            const node = nodeToName(stores, viewId, nodeId);
            if (!node || isUnknownNode(node)) {
                throw new ActionRefusal('unknown-node', `No renameable node with id “${nodeId}” exists on this canvas.`);
            }
            const previousName = node.title;
            const previousSource = node.titleSource ?? null;
            document.getState().renameNodeOnView(viewId, nodeId, name);
            const changed = nodeToName(stores, viewId, nodeId)?.title === name && (previousName !== name || previousSource !== 'user');
            return {
                output: {
                    viewId,
                    nodeId,
                    kind: node.kind,
                    previousName,
                    name,
                    changed
                },
                ...(changed
                    ? {
                          undo: () => {
                              const current = nodeToName(stores, viewId, nodeId);
                              if (!current || current.title !== name || current.titleSource !== 'user') {
                                  throw new ActionRefusal('stale-undo', `“${name}” is no longer the current name of this node.`);
                              }
                              document.getState().renameNodeOnView(viewId, nodeId, previousName, previousSource);
                          }
                      }
                    : {})
            };
        },
        'node.setColor': ({ viewId, nodeId, color }) => {
            const { canvas } = canvasOnScreen(stores, viewId);
            const node = canvas.nodes[nodeId];
            if (!node || isUnknownNode(node)) {
                throw new ActionRefusal('unknown-node', `No node with id “${nodeId}” exists on this canvas to color.`);
            }
            const patch = nodeColorPatch(node, color);
            // A note that already shows the color still changes when an old paper goes, so the file says what it shows.
            const changed = node.accent !== patch.accent || ('color' in patch && node.color !== undefined);
            const output = { viewId, nodeId, kind: node.kind, color, previousColor: nodeColorOf(node), changed };
            if (!changed) {
                return { output };
            }
            const colorAfter = 'color' in patch ? undefined : node.color;
            canvas.setNodeColor(nodeId, color);
            return {
                output,
                undo: historyUndo(stores, viewId, (current) => {
                    const now = current.nodes[nodeId];
                    return now !== undefined && now.accent === patch.accent && now.color === colorAfter;
                })
            };
        },
        'node.create': ({
            viewId,
            kind,
            title,
            content,
            url,
            browserOwner,
            command,
            path,
            provider,
            account,
            at,
            cwd,
            resume,
            artifact,
            artifactVersion,
            routine
        }) => {
            refuseUnreachableBrowser(kind, url, browserOwner);
            const { view, canvas } = canvasOnScreen(stores, viewId);
            refuseResumeWithout(resume, provider);
            const agent = agentFor(providers(), kind, provider, command, account ?? null);
            if (kind === 'file' && path === null) {
                throw new ActionRefusal('missing-path', 'Name the file a file node shows.');
            }
            if (kind === 'artifact' && artifact == null) {
                throw new ActionRefusal('missing-artifact', 'Name the artifact an artifact node shows.');
            }
            if (kind === 'routine' && routine == null) {
                throw new ActionRefusal('missing-routine', 'Name the routine a routine node shows.');
            }
            const options: AddNodeOptions = {
                ...(agent === null ? {} : agentNodeOptions(agent.target, agent.info, sessionOf(resume, cwd))),
                ...(agent !== null && account != null ? { account } : {}),
                ...(agent === null && cwd != null && (kind === 'chat' || kind === 'terminal') ? { cwd } : {}),
                ...(title
                    ? { title }
                    : kind === 'note' && content
                      ? { title: clipText(content.split('\n')[0]!, 48) }
                      : kind === 'file' && path
                        ? { title: basenameOf(path) }
                        : {}),
                ...(kind === 'browser' ? { ...(url ? { url } : {}), ...(browserOwner ? { browserOwner } : {}) } : {}),
                ...(command && kind === 'terminal' ? { command } : {}),
                ...(path && kind === 'file' ? { path: storedFilePath(stores, path) } : {}),
                ...(kind === 'artifact' && artifact != null
                    ? { artifact: { id: artifact, ...(artifactVersion == null ? {} : { version: artifactVersion }) } }
                    : {}),
                ...(kind === 'routine' && routine != null ? { routine } : {}),
                ...(kind === 'chat' || kind === 'terminal' ? { homeFolder: homeFolderOn(view, stores) } : {})
            };
            const nodeId = at === null ? addNodeInFreeSpace(canvas, around(viewId), kind, options) : canvas.addNode(kind, at, options);
            if (!nodeId) {
                throw new ActionRefusal('node-create-failed', `Ruimte could not create the ${kind} node.`);
            }
            if (kind === 'note' && content !== null) {
                canvasNow(stores, viewId).updateNode(nodeId, { body: content });
            }
            const node = canvasNow(stores, viewId).nodes[nodeId]!;
            return {
                output: {
                    viewId,
                    view: view.name,
                    nodeId,
                    node: node.title,
                    kind
                },
                undo: historyUndo(stores, viewId, hasNode(nodeId))
            };
        },
        'node.duplicate': ({ viewId, nodeId }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const source = canvas.nodes[nodeId];
            if (!source || isUnknownNode(source) || source.kind === 'design') {
                throw new ActionRefusal('unknown-node', `No duplicable node with id “${nodeId}” exists on this canvas.`);
            }
            canvas.duplicateNode(nodeId, homeFolderOn(view, stores));
            const copyId = canvasNow(stores, viewId).selection[0];
            const copy = copyId ? canvasNow(stores, viewId).nodes[copyId] : undefined;
            if (!copy) {
                throw new ActionRefusal('node-duplicate-failed', `Ruimte could not duplicate “${source.title}”.`);
            }
            return {
                output: {
                    viewId,
                    view: view.name,
                    sourceNodeId: nodeId,
                    nodeId: copy.id,
                    node: copy.title,
                    kind: copy.kind
                },
                undo: historyUndo(stores, viewId, hasNode(copy.id))
            };
        },
        'canvas.select': ({ viewId, nodeIds }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const names = nodeIds.map((id) => canvas.nodes[id]?.title ?? canvas.texts[id]?.text ?? (canvas.lines[id] ? 'Line' : undefined));
            const missing = nodeIds.find((_id, index) => names[index] === undefined);
            if (missing) {
                throw new ActionRefusal('unknown-node', `No node or text with id “${missing}” exists on “${view.name}”.`);
            }
            canvas.select([...nodeIds]);
            return { output: { viewId, view: view.name, nodeIds, nodes: names.map((name) => name!) } };
        },
        'node.delete': async ({ viewId, nodeIds }, { confirmed }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const nodes = nodeIds.map((nodeId) => canvas.nodes[nodeId]);
            const missing = nodeIds.find((_nodeId, index) => nodes[index] === undefined);
            if (missing) {
                throw new ActionRefusal('unknown-node', `No node with id “${missing}” exists on “${view.name}”.`);
            }
            const titles = nodes.map((node) => node!.title);
            const what = nodeIds.length === 1 ? `“${titles[0]}”` : `${nodeIds.length} nodes`;
            const going = goingWith(canvas, nodeIds);
            if (!confirmed) {
                const facts = await nodeDeletionFacts(going, document.getState().exportViews(), viewDeletion);
                return {
                    confirmation: {
                        title: `Delete ${what}?`,
                        consequences: [
                            nodeIds.length === 1 ? 'The node and its connections will be removed.' : 'The nodes and their connections will be removed.',
                            ...sessionsEnded(going.reduce((count, node) => count + (node.kind === 'terminal' ? 1 : nodeChats(node).length), 0)),
                            ...deletionConsequences(facts, nodeIds.length === 1 ? 'this node' : 'these nodes')
                        ]
                    }
                };
            }
            const unsaved = await saveNodeFiles(going, viewDeletion);
            if (unsaved.length > 0) {
                throw new ActionRefusal(
                    'unsaved-files',
                    `${quoted(unsaved.map(basenameOf))} could not be saved, so ${what} ${nodeIds.length === 1 ? 'was' : 'were'} kept.`
                );
            }
            // Saving waits on the machine, and the canvas may have moved on in the meantime.
            const current = canvasNow(stores, viewId);
            if (nodeIds.some((nodeId) => current.nodes[nodeId] === undefined)) {
                throw new ActionRefusal('unknown-node', `${nodeIds.length === 1 ? what : 'A node to delete'} is no longer on “${view.name}”.`);
            }
            current.select(nodeIds);
            current.deleteSelected();
            return {
                output: { viewId, view: view.name, nodeIds, nodes: titles },
                undo: historyUndo(stores, viewId)
            };
        },
        'group.create': ({ viewId, nodeIds }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const missing = nodeIds.find((id) => !canvas.nodes[id]);
            if (missing) {
                throw new ActionRefusal('unknown-node', `No node with id “${missing}” exists on this canvas.`);
            }
            canvas.select(nodeIds);
            const groupId = canvas.groupSelection();
            if (!groupId) {
                throw new ActionRefusal('group-create-failed', 'Select one or more non-group nodes before grouping them.');
            }
            return {
                output: { viewId, view: view.name, groupId, members: nodeIds.filter((id) => canvas.nodes[id]?.kind !== 'group') },
                undo: historyUndo(stores, viewId, hasNode(groupId))
            };
        },
        'group.arrange': ({ viewId, groupId }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            if (canvas.nodes[groupId]?.kind !== 'group') {
                throw new ActionRefusal('unknown-node', `No group with id “${groupId}” exists on this canvas.`);
            }
            const result = canvas.arrangeGroup(groupId);
            if ('refused' in result) {
                const reasons = {
                    collapsed: i18next.t('canvas:group.arrangeCollapsed'),
                    empty: i18next.t('canvas:group.arrangeEmpty'),
                    locked: i18next.t('canvas:group.arrangeLocked'),
                    membership: i18next.t('canvas:group.arrangeRefused')
                };
                throw new ActionRefusal('arrange-refused', reasons[result.refused]);
            }
            const changed = lastStep(canvasNow(stores, viewId)) !== lastStep(canvas);
            return {
                output: { viewId, view: view.name, groupId, nodeIds: result.moved, changed },
                ...(changed ? { undo: historyUndo(stores, viewId) } : {})
            };
        },
        'link.create': ({ viewId, from, to }) => {
            if (from === null) {
                throw new ActionRefusal('missing-from', 'Name the node the line starts from.');
            }
            const { canvas } = canvasOnScreen(stores, viewId);
            const targets = [...new Set(to)];
            const missing = [from, ...targets].find((id) => !canvas.nodes[id]);
            if (missing) {
                throw new ActionRefusal('unknown-node', `No node with id “${missing}” exists on this canvas.`);
            }
            if (targets.includes(from)) {
                throw new ActionRefusal('self-link', 'A line runs between two nodes, and this one names the same node at both ends.');
            }
            const before = new Set(canvas.edges.map((edge) => edge.id));
            let steps = 0;

            for (const target of targets) {
                if (canvasNow(stores, viewId).addEdge(from, target) !== null) {
                    steps += 1;
                }
            }

            const after = canvasNow(stores, viewId);
            const lineOf = (tail: string, head: string) => after.edges.find((edge) => edge.from === tail && edge.to === head);
            const edges = targets.flatMap((target) => {
                const out = lineOf(from, target)!;
                const back = lineOf(target, from);
                return [
                    { edgeId: out.id, from, to: target, state: before.has(out.id) ? ('existing' as const) : ('new' as const), way: 'out' as const },
                    ...(back === undefined || before.has(back.id)
                        ? []
                        : [{ edgeId: back.id, from: target, to: from, state: 'new' as const, way: 'back' as const }])
                ];
            });
            return {
                output: { viewId, edges },
                ...(steps === 0 ? {} : { undo: historyUndo(stores, viewId, undefined, steps) })
            };
        },
        'canvas.fit': ({ viewId }) => {
            const { view, editor } = editorOnScreen(stores, viewId, 'fitting it in view');
            editor().fitAll();
            return { output: { viewId, view: view.name } };
        },
        // A move between canvases is one step on both of them: its own way back or again runs in place of the canvas's.
        'history.undo': async ({ viewId }) => {
            const { view, editor } = editorOnScreen(stores, viewId, 'undoing or redoing a change in it');
            if (isCanvasView(view) && (await moves.undoOn(viewId))) {
                return { output: { viewId, view: view.name, changed: true } };
            }
            const before = editor().past.length;
            editor().undo();
            return { output: { viewId, view: view.name, changed: editor().past.length !== before } };
        },
        'history.redo': async ({ viewId }) => {
            const { view, editor } = editorOnScreen(stores, viewId, 'undoing or redoing a change in it');
            if (isCanvasView(view) && (await moves.redoOn(viewId))) {
                return { output: { viewId, view: view.name, changed: true } };
            }
            const before = editor().future.length;
            editor().redo();
            return { output: { viewId, view: view.name, changed: editor().future.length !== before } };
        },
        'canvasText.create': ({ viewId, text, at }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const textId = canvas.addText(at ?? middleClearOf(canvas, around(viewId)));
            if (text !== null) {
                const written = canvasNow(stores, viewId);
                written.updateText(textId, text);
                written.setEditingText(null);
            }
            return {
                output: { viewId, view: view.name, textId },
                undo: historyUndo(stores, viewId, (current) => current.texts[textId] !== undefined)
            };
        },
        'node.promoteToView': ({ viewId, nodeId }, { confirmed }) => {
            const { canvas, node } = nodeOnScreen(stores, viewId, nodeId);
            if (node.kind !== 'chat' && node.kind !== 'terminal' && node.kind !== 'browser' && node.kind !== 'device' && node.kind !== 'design') {
                throw new ActionRefusal(
                    'node-not-promotable',
                    `“${node.title}” is a ${node.kind} node; only a chat, terminal, browser, device or design becomes a view.`
                );
            }
            const lines = linesOf(canvas, nodeId);
            if (lines > 0 && !confirmed) {
                return { confirmation: { title: `Open “${node.title}” as a view?`, consequences: [linesRemoved(lines)] } };
            }
            if (document.getState().openAsView(nodeId) === null) {
                throw new ActionRefusal('node-promote-failed', `Ruimte could not open “${node.title}” as a view.`);
            }
            return {
                output: { viewId, nodeId, view: node.title, kind: node.kind },
                undo: () => {
                    const current = document.getState();
                    const promoted = current.views.find((candidate) => candidate.id === nodeId);
                    if (!promoted || !isSessionView(promoted) || !current.views.some((candidate) => candidate.id === viewId && isCanvasView(candidate))) {
                        throw new ActionRefusal('stale-undo', `“${node.title}” is no longer a view of its own, or its canvas is gone.`);
                    }
                    current.putOnCanvas(nodeId, viewId);
                }
            };
        },
        // The move every surface makes (`itemsMover`), so it asks and refuses as the menu does; only the place differs: the middle of the target as it was last seen.
        'node.moveToView': async ({ viewId, nodeId, targetViewId }, { confirmed }) => {
            const { view, node } = nodeOnScreen(stores, viewId, nodeId);
            if (node.kind === 'group') {
                throw new ActionRefusal('node-not-movable', `The group “${node.title}” stays on its canvas; move the nodes in it one by one.`);
            }
            const target = document.getState().views.find((candidate) => candidate.id === targetViewId);
            if (!target || !isCanvasView(target)) {
                throw unknownCanvas(targetViewId);
            }
            if (targetViewId === viewId) {
                throw new ActionRefusal('same-view', `“${node.title}” is already on “${view.name}”.`);
            }

            const made = await moveItems({ viewId, ids: [nodeId], targetViewId, newViewName: null, at: null }, confirmed, () =>
                document.getState().moveNodeToView(nodeId, targetViewId)
            );

            if ('confirmation' in made) {
                return made;
            }

            return { output: { viewId, nodeId, node: node.title, targetViewId, target: target.name }, undo: made.undo };
        },
        'layout.save': ({ viewId, name }, { confirmed }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const previous = canvas.layouts.find((layout) => layout.name === name) ?? null;
            if (previous !== null && !confirmed) {
                return {
                    confirmation: {
                        title: `Replace layout “${name}”?`,
                        consequences: [`The layout saved as “${name}” will be replaced by where everything on “${view.name}” is now.`]
                    }
                };
            }
            canvas.saveLayout(name);
            const saved = canvasNow(stores, viewId).layouts.find((layout) => layout.name === name);
            return {
                output: { viewId, view: view.name, name, replaced: previous !== null },
                undo: () => {
                    const current = canvasNow(stores, viewId);
                    if (current.layouts.find((layout) => layout.name === name) !== saved) {
                        throw new ActionRefusal('stale-undo', `The layout “${name}” changed after this action.`);
                    }
                    if (previous === null) {
                        current.deleteLayout(name);
                    } else {
                        current.putLayout(previous);
                    }
                }
            };
        },
        'layout.apply': ({ viewId, name }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            if (!canvas.layouts.some((layout) => layout.name === name)) {
                throw new ActionRefusal('unknown-layout', `“${view.name}” has no layout saved as “${name}”.`);
            }
            canvas.applyLayout(name);
            return { output: { viewId, view: view.name, name }, undo: historyUndo(stores, viewId) };
        },
        'layout.delete': ({ viewId, name }, { confirmed }) => {
            const { view, canvas } = canvasOnScreen(stores, viewId);
            const layout = canvas.layouts.find((candidate) => candidate.name === name);
            if (!layout) {
                throw new ActionRefusal('unknown-layout', `“${view.name}” has no layout saved as “${name}”.`);
            }
            if (!confirmed) {
                return {
                    confirmation: { title: `Delete layout “${name}”?`, consequences: ['The saved arrangement will be removed. The nodes stay where they are.'] }
                };
            }
            canvas.deleteLayout(name);
            return {
                output: { viewId, view: view.name, name },
                undo: () => {
                    const current = canvasNow(stores, viewId);
                    if (current.layouts.some((candidate) => candidate.name === name)) {
                        throw new ActionRefusal('stale-undo', `A layout called “${name}” was saved again after this action.`);
                    }
                    current.putLayout(layout);
                }
            };
        },
        'canvas.setLocks': ({ viewId, locked, gestures }) => {
            const { view } = canvasOnScreen(stores, viewId);
            for (const key of gestures ?? LOCK_KEYS) {
                const current = canvasNow(stores, viewId);
                if (current.locks[key] !== locked) {
                    current.toggleLock(key);
                }
            }
            const locks: Locks = canvasNow(stores, viewId).locks;
            return { output: { viewId, view: view.name, locks: { ...locks } } };
        }
    };
}
