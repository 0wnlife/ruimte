import { join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { MainCanvasListSchema, type MainCanvas, type MainCanvasChange, type MainCanvasGround, type MainCanvasMember } from '@ruimte/contracts';
import { ClientSinks } from '../client-sinks.ts';
import { JsonFileStore } from '../json-file-store.ts';
import type { SessionSink } from '../wire.ts';

interface MainCanvasStoreOptions {
    /* Without a home it keeps nothing, which is how a test runs it in memory. */
    home?: string;
    /* Whether a project of this machine has this view and a person can put it on a main canvas. */
    isCanvas(projectId: string, viewId: string): boolean;
    grounds: Grounds;
}

/* What keeps the nodes a person put on a main canvas itself. */
interface Grounds {
    make(mainCanvasId: string): Promise<MainCanvasGround>;
    end(mainCanvasId: string, ground: MainCanvasGround): Promise<void>;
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
    private readonly grounds: Grounds;
    private changing: Promise<unknown> = Promise.resolve();

    constructor({ home, isCanvas, grounds }: MainCanvasStoreOptions) {
        this.file = new JsonFileStore(home === undefined ? undefined : join(home, 'main-canvases.json'), MainCanvasListSchema, 'main canvases start empty');
        this.mainCanvases = this.file.read()?.mainCanvases ?? [];
        this.isCanvas = isCanvas;
        this.grounds = grounds;
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    list(): MainCanvas[] {
        return [...this.mainCanvases];
    }

    /* Every change lands or none does. Answers the main canvases as they then stand. */
    save(changes: readonly MainCanvasChange[]): Promise<MainCanvas[]> {
        return this.inTurn(async () => {
            const next = changes.reduce<readonly MainCanvas[]>(changed, this.mainCanvases);
            this.refuseNewMembers(next);
            refuseSharedMembers(next);

            for (const { id, ground } of this.mainCanvases) {
                // First, so a stop in between leaves a main canvas without its nodes and never nodes without their main canvas.
                if (ground !== undefined && !next.some((mainCanvas) => mainCanvas.id === id)) {
                    await this.grounds.end(id, ground);
                }
            }

            return this.keep(next);
        });
    }

    /* The main canvases, with this one holding nodes of its own from now on. */
    makeGround(id: string): Promise<MainCanvas[]> {
        return this.inTurn(async () => {
            const mainCanvas = this.mainCanvases.find((candidate) => candidate.id === id);

            if (mainCanvas === undefined) {
                throw new CodedError('main-canvas-not-found', `No main canvas ${id} here`);
            }

            // Asked also when it has one, since a person may have removed that canvas in an older Ruimte.
            const ground = await this.grounds.make(id);

            if (mainCanvas.ground?.projectId === ground.projectId && mainCanvas.ground.viewId === ground.viewId) {
                return this.list();
            }

            const rev = mainCanvas.rev + 1;

            return this.keep(this.mainCanvases.map((candidate) => (candidate === mainCanvas ? { ...mainCanvas, rev, ground } : candidate)));
        });
    }

    private keep(next: readonly MainCanvas[]): MainCanvas[] {
        this.file.write({ mainCanvases: [...next] });
        this.mainCanvases = next;
        this.sinks.emit({ event: 'canvas.mainCanvasesChanged', payload: { mainCanvases: this.list() } });

        return this.list();
    }

    /* One change at a time: ending a ground writes a project, and no other save may decide on the list meanwhile. */
    private inTurn<Result>(run: () => Promise<Result>): Promise<Result> {
        const next = this.changing.then(run, run);
        this.changing = next.catch(() => null);

        return next;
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
    const current = mainCanvases.find((mainCanvas) => mainCanvas.id === id);
    const rev = current?.rev ?? null;

    if (rev !== baseRev) {
        throw new CodedError('rev-conflict', `The main canvas ${id} is at revision ${rev ?? 'none'}, the change was based on ${baseRev ?? 'none'}`);
    }

    if (content === null) {
        return mainCanvases.filter((mainCanvas) => mainCanvas.id !== id);
    }

    const { ground: _named, ...decided } = content;
    const saved: MainCanvas = { ...decided, id, rev: (rev ?? 0) + 1, ...(current?.ground === undefined ? {} : { ground: current.ground }) };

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
