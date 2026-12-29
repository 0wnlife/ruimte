import { join } from 'node:path';
import { RecordDirectory } from '@adecore/agents';
import { isCanvasView, type NodeRunsIn, type ProjectContent, type ProjectNode, type ProjectView } from '@ruimte/contracts';
import { z } from 'zod';

/* Loose, so a file a newer daemon wrote keeps its other keys. */
const PlacedFileSchema = z.looseObject({
    projectId: z.string().min(1),
    // Node id to the id of the project of this machine the node runs in.
    nodes: z.record(z.string().min(1), z.string().min(1)).default({})
});

type PlacedFile = z.infer<typeof PlacedFileSchema>;

/*
 * Which node of a canvas runs in another project of this machine, under `$RUIMTE_HOME/placed`. Never in
 * a project file, for the reasons of `RemoteStore`: a saved file is one a colleague can push, a client of
 * an older release drops a field it does not know, and an agent with a shell can rewrite it. Only a
 * person's `project.save` sets or clears a binding; a child an agent in such a node opens inherits it.
 */
export class PlacedStore {
    private readonly files: RecordDirectory<PlacedFile>;

    constructor(home: string) {
        this.files = new RecordDirectory({ dir: join(home, 'placed'), schema: PlacedFileSchema, idOf: (file) => file.projectId });
    }

    /* Reads what an earlier run of the daemon wrote down. Call before any session is made. */
    load(): Promise<void> {
        return this.files.load();
    }

    nodesOf(projectId: string): Readonly<Record<string, string>> {
        return this.files.get(projectId)?.nodes ?? {};
    }

    projectOf(projectId: string, nodeId: string): string | null {
        const nodes = this.nodesOf(projectId);
        return Object.hasOwn(nodes, nodeId) ? nodes[nodeId]! : null;
    }

    /*
     * Sets what a save or a start named, for nodes the document holds: a project id binds, null takes the
     * binding away. A node it did not name keeps its binding, which is what an older client's save amounts to.
     */
    async bind(projectId: string, asked: ReadonlyMap<string, string | null>, alive: ReadonlySet<string>): Promise<void> {
        const nodes = { ...this.files.get(projectId)?.nodes };
        for (const [nodeId, placedIn] of asked) {
            if (placedIn === null) {
                delete nodes[nodeId];
            } else if (alive.has(nodeId)) {
                nodes[nodeId] = placedIn;
            }
        }
        await this.keep(projectId, nodes);
    }

    /* Puts the bindings back as they were before a save whose write failed. */
    restore(projectId: string, nodes: Readonly<Record<string, string>>): Promise<void> {
        return this.keep(projectId, { ...nodes });
    }

    async prune(projectId: string, alive: ReadonlySet<string>): Promise<void> {
        const file = this.files.get(projectId);
        if (file === undefined) {
            return;
        }
        await this.keep(projectId, Object.fromEntries(Object.entries(file.nodes).filter(([nodeId]) => alive.has(nodeId))));
    }

    forget(projectId: string): Promise<void> {
        return this.files.remove(projectId);
    }

    private async keep(projectId: string, nodes: Record<string, string>): Promise<void> {
        const file = this.files.get(projectId);
        const held = file?.nodes ?? {};
        const same = Object.keys(nodes).length === Object.keys(held).length && Object.entries(nodes).every(([nodeId, placedIn]) => held[nodeId] === placedIn);
        if (same) {
            return;
        }
        if (Object.keys(nodes).length === 0) {
            await this.files.remove(projectId);
            return;
        }
        await this.files.write({ ...file, projectId, nodes });
    }
}

function mapNodes<T extends ProjectContent>(content: T, map: (node: ProjectNode) => ProjectNode): T {
    return { ...content, views: content.views.map((view: ProjectView) => (isCanvasView(view) ? { ...view, nodes: view.nodes.map(map) } : view)) };
}

/* What a save names: a project id for a node it places, null for one it takes back; a node without the field is not in the map. */
export function placementsOf(content: ProjectContent): Map<string, string | null> {
    const placed = new Map<string, string | null>();
    for (const view of content.views) {
        if (isCanvasView(view)) {
            for (const node of view.nodes) {
                if (node.runsIn !== undefined) {
                    placed.set(node.id, node.runsIn === null ? null : node.runsIn.projectId);
                }
            }
        }
    }
    return placed;
}

/* The document as it goes on the wire: every placed node names its project, as the daemon reads it now. */
export function withPlacements<T extends ProjectContent>(content: T, nodes: Readonly<Record<string, string>>, describe: (projectId: string) => NodeRunsIn): T {
    if (Object.keys(nodes).length === 0) {
        return content;
    }
    return mapNodes(content, (node) => (Object.hasOwn(nodes, node.id) ? { ...node, runsIn: describe(nodes[node.id]!) } : withoutRunsIn(node)));
}

/* The daemon's form names no project: the store is the one place that says it, and a tool or a file never does. */
export function withoutPlacements<T extends ProjectContent>(content: T): T {
    if (!content.views.some((view) => isCanvasView(view) && view.nodes.some((node) => node.runsIn !== undefined))) {
        return content;
    }
    return mapNodes(content, withoutRunsIn);
}

function withoutRunsIn(node: ProjectNode): ProjectNode {
    if (node.runsIn === undefined) {
        return node;
    }
    const { runsIn: _runsIn, ...rest } = node;
    return rest as ProjectNode;
}
