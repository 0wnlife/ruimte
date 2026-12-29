import { mkdir } from 'node:fs/promises';
import { CodedError } from '@adecore/agents';
import {
    emptyCanvasView,
    isGroundView,
    nodeChats,
    outlivesMainCanvas,
    withNodeAsView,
    withView,
    type MainCanvasGround,
    type ProjectCanvasView,
    type ProjectNode,
    type ProjectView
} from '@ruimte/contracts';
import { isOwnFolder } from '../canvas/own-folder.ts';
import { withoutGroundMark } from '../projects/ground-marks.ts';
import { newId } from '../projects/ids.ts';
import type { GroundEnding } from '../projects/main-canvas-store.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { ensureScratchProject } from './scratch-project.ts';

interface MainCanvasGroundDeps {
    store: ProjectStore;
    endSession(kind: 'terminal' | 'chat', nodeId: string): Promise<void>;
    insideCheckout?(folder: string): Promise<boolean>;
}

function groundIn(views: readonly ProjectView[], mainCanvasId: string): (ProjectCanvasView & { mainCanvas: string }) | null {
    return views.filter(isGroundView).find((view) => view.mainCanvas === mainCanvasId) ?? null;
}

/* Everything a person or an agent can put on it; a line between two nodes goes with them. */
function idsOn({ nodes, texts, lines = [] }: ProjectCanvasView): string[] {
    return [...nodes, ...texts, ...lines].map(({ id }) => id);
}

function movedToChats(views: readonly ProjectView[], { id }: Pick<ProjectNode, 'id'>): readonly ProjectView[] {
    const moved = withNodeAsView(views, id);

    if (moved === null) {
        throw new Error(`${id} cannot go on in Chats, so its main canvas stays`);
    }

    return moved.views;
}

/*
 * The canvases that hold what a person put on a main canvas itself. Each is a canvas of the Chats project, so its nodes are
 * saved, run and found like any other, and its chats can go on in Chats once the main canvas ends. A ground names its main
 * canvas, so one that a stop left behind halfway is found again.
 */
export class MainCanvasGrounds {
    private readonly deps: MainCanvasGroundDeps;

    constructor(deps: MainCanvasGroundDeps) {
        this.deps = deps;
    }

    /* The ground of a main canvas, made when it has none. */
    async make(mainCanvasId: string): Promise<MainCanvasGround> {
        const { store, insideCheckout } = this.deps;
        const { projectId } = await ensureScratchProject(store, insideCheckout);
        const viewId = await store.mutate(projectId, (content) => {
            const there = groundIn(content.views, mainCanvasId);

            if (there !== null) {
                return { content: null, result: there.id };
            }

            // An older Ruimte lists it in Chats, where this name says what it is.
            const view: ProjectView = { ...emptyCanvasView(newId('canvas', content), 'Main canvas'), mainCanvas: mainCanvasId };

            return { content: { ...content, views: withView(content.views, view) }, result: view.id };
        });

        return { projectId, viewId };
    }

    /*
     * Ends the grounds of these main canvases: their chats go on in Chats, under the same id and in the same folder, and
     * every other node closes. One write for all, so no moment has a chat in neither place and one that is refused ends
     * nothing. `confirmed` names what the person was asked about, and anything else on a ground refuses it.
     */
    async end(endings: readonly GroundEnding[]): Promise<void> {
        const { store, endSession } = this.deps;
        const projectId = this.chats();

        if (projectId === null) {
            return;
        }

        await store.mutate(projectId, async (content) => {
            const grounds = endings.flatMap(({ mainCanvasId, confirmed }) => {
                const ground = groundIn(content.views, mainCanvasId);

                return ground === null ? [] : [{ ground, confirmed: new Set(confirmed) }];
            });

            if (grounds.length === 0) {
                return { content: null, result: undefined };
            }

            if (grounds.some(({ ground, confirmed }) => idsOn(ground).some((id) => !confirmed.has(id)))) {
                throw new CodedError('ground-changed', 'Something was put on the main canvas itself since the person was asked');
            }

            const nodes = grounds.flatMap(({ ground }) => ground.nodes);
            const going = nodes.filter(outlivesMainCanvas);
            const views = going.reduce<readonly ProjectView[]>(movedToChats, content.views);
            const goingIds = new Set(going.map(({ id }) => id));
            const groundIds = new Set(grounds.map(({ ground }) => ground.id));

            for (const { id, cwd } of going) {
                // One that never started has no folder yet, and nothing makes it once it is a chat of Chats.
                if (cwd !== undefined && isOwnFolder(store.scratchFolder, id, cwd)) {
                    await mkdir(cwd, { recursive: true });
                }
            }

            return {
                content: {
                    ...content,
                    // On top, as a new chat.
                    views: [...views.filter(({ id }) => goingIds.has(id)), ...views.filter(({ id }) => !goingIds.has(id) && !groundIds.has(id))]
                },
                result: undefined,
                // Only after the write, so one that fails has ended nothing.
                landed: async () => {
                    for (const node of nodes.filter(({ id }) => !goingIds.has(id))) {
                        if (node.kind === 'terminal') {
                            await endSession('terminal', node.id);
                        }

                        for (const chat of nodeChats(node)) {
                            await endSession('chat', chat.id);
                        }
                    }
                }
            };
        });
    }

    /*
     * Makes every ground whose main canvas is not among these an ordinary canvas of Chats, and answers the others by their
     * main canvas. Nothing on it closes: the list may be short because its file could not be read, and then nobody asked.
     * Null when Chats itself could not be read, which says nothing about the grounds in it.
     */
    async release(mainCanvasIds: ReadonlySet<string>): Promise<ReadonlyMap<string, MainCanvasGround> | null> {
        const { store } = this.deps;
        const projectId = this.chats();
        if (projectId === null) {
            return (await store.hasProjectIn(store.scratchFolder)) ? null : new Map();
        }

        const grounds = (store.index.viewsOf(projectId) ?? []).filter(isGroundView);

        const isGone = (view: ProjectView): boolean => isGroundView(view) && !mainCanvasIds.has(view.mainCanvas);

        if (grounds.some(isGone)) {
            await store.mutate(projectId, (content) => ({
                content: { ...content, views: content.views.map((view) => (isGone(view) ? withoutGroundMark(view) : view)) },
                result: undefined
            }));
        }

        return new Map(grounds.filter((view) => !isGone(view)).map((view) => [view.mainCanvas, { projectId, viewId: view.id }]));
    }

    /*
     * Makes the folder of its own a chat or terminal on a ground starts in (`ownFolderOn`), or a hidden agent opened from
     * there with the design folder it writes in. A client names it for a node a
     * person adds, since that starts before the machine hears of the node. Any other folder is left as it is.
     */
    async prepareFolder(nodeId: string, cwd: string): Promise<void> {
        const { store } = this.deps;
        const place = store.locate(nodeId);

        if (isOwnFolder(store.scratchFolder, nodeId, cwd) && place?.standing !== 'view') {
            await mkdir(cwd, { recursive: true });

            for (const folder of this.grantedBeside(nodeId, cwd)) {
                await mkdir(folder, { recursive: true });
            }
        }
    }

    /* What a chat that works in a folder of its own may reach outside it: the folder of its design, which lies beside it in Chats. */
    grantedBeside(chatId: string, cwd: string): string[] {
        const { store } = this.deps;
        const design = isOwnFolder(store.scratchFolder, chatId, cwd) ? store.index.designFolderOfChat(chatId) : null;

        return design === null ? [] : [design];
    }

    /* The Chats project; null while this machine has none or could not read it. */
    private chats(): string | null {
        return this.deps.store.index.projectOfFolder(this.deps.store.scratchFolder);
    }
}
