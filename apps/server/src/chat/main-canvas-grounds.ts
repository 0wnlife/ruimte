import { mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
    emptyCanvasView,
    isChatHostView,
    isGroundView,
    nodeChats,
    outlivesMainCanvas,
    withNodeAsView,
    withoutView,
    withView,
    type MainCanvasGround,
    type ProjectCanvasView,
    type ProjectView
} from '@ruimte/contracts';
import { newId } from '../projects/ids.ts';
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
     * Ends the ground with its main canvas: its chats go on in Chats, under the same id and in the same folder, and every
     * other node closes. One write, so no moment has a chat in neither place.
     */
    async end(mainCanvasId: string, { projectId }: MainCanvasGround): Promise<void> {
        const { store, endSession } = this.deps;

        await store.mutate(projectId, async (content) => {
            const ground = groundIn(content.views, mainCanvasId);

            if (ground === null) {
                return { content: null, result: undefined };
            }

            const going = ground.nodes.filter(outlivesMainCanvas);
            let views: readonly ProjectView[] = content.views;

            for (const { id } of going) {
                const moved = withNodeAsView(views, id);

                if (moved === null) {
                    throw new Error(`${id} cannot go on in Chats, so its main canvas stays`);
                }

                views = moved.views;
            }

            const ids = new Set(going.map(({ id }) => id));
            const chats = views.filter((view) => ids.has(view.id)).map((view) => this.inOwnFolder(view));
            const others = views.filter((view) => !ids.has(view.id));

            for (const node of ground.nodes.filter(({ id }) => !ids.has(id))) {
                // Before the write, as every close does: a shell that outlived its node would answer to nothing.
                if (node.kind === 'terminal') {
                    await endSession('terminal', node.id);
                }

                for (const chat of nodeChats(node)) {
                    await endSession('chat', chat.id);
                }
            }

            // On top, as a new chat.
            return { content: { ...content, views: [...chats, ...(withoutView(others, ground.id)?.views ?? others)] }, result: undefined };
        });
    }

    /*
     * Makes the folder a chat or terminal on a ground starts in: one of its own under Chats, named after it. The client only
     * names it, since the node is on the canvas before the machine hears of it. Any other folder is left as it is.
     */
    async prepareFolder(nodeId: string, cwd: string): Promise<void> {
        const { store } = this.deps;
        const place = store.locate(nodeId);

        if (dirname(cwd) === store.scratchFolder && basename(cwd) === nodeId && (place === null || place.canvasId !== null)) {
            await mkdir(cwd, { recursive: true });
        }
    }

    /* A chat without a folder ran in that of Chats itself, which no chat view there does. */
    private inOwnFolder(view: ProjectView): ProjectView {
        return isChatHostView(view) && view.node.cwd === undefined
            ? { ...view, node: { ...view.node, cwd: join(this.deps.store.scratchFolder, view.id) } }
            : view;
    }
}
