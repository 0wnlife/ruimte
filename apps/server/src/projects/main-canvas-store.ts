import { join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { MainCanvasListSchema, type MainCanvas, type MainCanvasChange, type MainCanvasMember } from '@ruimte/contracts';
import { ClientSinks } from '../client-sinks.ts';
import { JsonFileStore } from '../json-file-store.ts';
import type { SessionSink } from '../wire.ts';

interface MainCanvasStoreOptions {
    /* Without a home it keeps nothing, which is how a test runs it in memory. */
    home?: string;
    /* Whether a project of this machine has this view and a person can put it on a main canvas. */
    isCanvas(projectId: string, viewId: string): boolean;
}

type Membership = Pick<MainCanvasMember, 'projectId' | 'viewId'>;

function keyOf({ projectId, viewId }: Membership): string {
    return JSON.stringify([projectId, viewId]);
}

/*
 * The main canvases of this machine. All in one file, since a canvas that moves from one to another changes
 * two of them and a write that landed for half of that would leave it in both. A member whose project or
 * canvas is gone stays until a person takes it out: it may come back with an undo or a mounted disk.
 */
export class MainCanvasStore {
    private mainCanvases: readonly MainCanvas[];
    private readonly file: JsonFileStore<{ mainCanvases: MainCanvas[] }>;
    private readonly sinks = new ClientSinks();
    private readonly isCanvas: MainCanvasStoreOptions['isCanvas'];

    constructor({ home, isCanvas }: MainCanvasStoreOptions) {
        this.file = new JsonFileStore(home === undefined ? undefined : join(home, 'main-canvases.json'), MainCanvasListSchema, 'main canvases start empty');
        this.mainCanvases = this.file.read()?.mainCanvases ?? [];
        this.isCanvas = isCanvas;
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    list(): MainCanvas[] {
        return [...this.mainCanvases];
    }

    /* Every change lands or none does. Answers the main canvases as they then stand. */
    save(changes: readonly MainCanvasChange[]): MainCanvas[] {
        const next = changes.reduce<readonly MainCanvas[]>(changed, this.mainCanvases);
        this.refuseNewMembers(next);
        refuseSharedMembers(next);
        this.file.write({ mainCanvases: [...next] });
        this.mainCanvases = next;
        this.sinks.emit({ event: 'canvas.mainCanvasesChanged', payload: { mainCanvases: this.list() } });

        return this.list();
    }

    /* Only a canvas that joins has to be there: one that went missing since does not keep the others from moving. */
    private refuseNewMembers(next: readonly MainCanvas[]): void {
        const known = new Set(this.mainCanvases.flatMap(({ members }) => members.map(keyOf)));
        const missing = next.flatMap(({ members }) => members).find((member) => !known.has(keyOf(member)) && !this.isCanvas(member.projectId, member.viewId));

        if (missing !== undefined) {
            throw new CodedError('canvas-not-found', `No project here has a canvas ${missing.viewId} that can join a main canvas`);
        }
    }
}

function changed(mainCanvases: readonly MainCanvas[], { id, baseRev, content }: MainCanvasChange): readonly MainCanvas[] {
    const rev = mainCanvases.find((mainCanvas) => mainCanvas.id === id)?.rev ?? null;

    if (rev !== baseRev) {
        throw new CodedError('rev-conflict', `The main canvas ${id} is at revision ${rev ?? 'none'}, the change was based on ${baseRev ?? 'none'}`);
    }

    if (content === null) {
        return mainCanvases.filter((mainCanvas) => mainCanvas.id !== id);
    }

    const saved: MainCanvas = { ...content, id, rev: (rev ?? 0) + 1 };

    return rev === null ? [...mainCanvases, saved] : mainCanvases.map((mainCanvas) => (mainCanvas.id === id ? saved : mainCanvas));
}

/* A canvas stands in one main canvas at most, and once there. */
function refuseSharedMembers(mainCanvases: readonly MainCanvas[]): void {
    const seen = new Set<string>();

    for (const member of mainCanvases.flatMap(({ members }) => members)) {
        const key = keyOf(member);

        if (seen.has(key)) {
            throw new CodedError('canvas-taken', `The canvas ${member.viewId} already stands on a main canvas`);
        }

        seen.add(key);
    }
}
