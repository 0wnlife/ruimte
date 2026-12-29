import type { MainCanvas, MainCanvasGround, MainCanvasMember } from '@ruimte/contracts';
import { TransportError } from '@/transport-api/transport';
import type { FakeMachine } from './fake-machine';

export interface KeptMainCanvases {
    list(): readonly MainCanvas[];
    /* What another client saved meanwhile, which every client hears. */
    changeElsewhere(change: (mainCanvases: readonly MainCanvas[]) => MainCanvas[]): void;
    /* What stands on the main canvas itself by now, as the machine has it: an end that does not name all of it is refused. */
    standsOnIt(ids: string[]): void;
    /* The canvas left its project's file, so it can no longer join. */
    dropCanvas(viewId: string): void;
}

function noGround(id: string): MainCanvasGround {
    throw new Error(`This test gives ${id} no canvas for nodes of its own`);
}

/*
 * A machine that keeps main canvases as the daemon's store does: it refuses a change made on an older revision and a canvas
 * no project has, answers a save with the list as it became, and tells every client.
 * `groundFor` says where what a person puts on a main canvas itself goes.
 */
export function keepMainCanvases(machine: FakeMachine, start: MainCanvas[] = [], groundFor: (id: string) => MainCanvasGround = noGround): KeptMainCanvases {
    let mainCanvases: readonly MainCanvas[] = start;
    const dropped = new Set<string>();
    let standing: string[] = [];
    const tell = (): void => machine.emit('canvas.mainCanvasesChanged', { mainCanvases: [...mainCanvases] });
    const keyOf = ({ projectId, viewId }: MainCanvasMember): string => JSON.stringify([projectId, viewId]);

    machine.answer('canvas.mainCanvases', () => ({ mainCanvases: [...mainCanvases] }));
    machine.answer('canvas.saveMainCanvases', ({ changes }) => {
        const known = new Set(mainCanvases.flatMap(({ members }) => members.map(keyOf)));
        let next = mainCanvases;

        for (const change of changes) {
            const { id, baseRev, content } = change;
            const current = next.find((candidate) => candidate.id === id);
            const rev = current?.rev ?? null;

            if (rev !== baseRev) {
                throw new TransportError('rev-conflict', `The main canvas ${id} is at another revision`);
            }

            if (change.content === null && standing.some((nodeId) => !change.confirmed?.includes(nodeId))) {
                throw new TransportError('ground-changed', 'Something was put on the main canvas itself');
            }

            const others = next.filter((candidate) => candidate.id !== id);
            next =
                content === null
                    ? others
                    : [...others, { ...content, id, rev: (rev ?? 0) + 1, ...(current?.ground === undefined ? {} : { ground: current.ground }) }];
        }

        if (next.flatMap(({ members }) => members).some((member) => !known.has(keyOf(member)) && dropped.has(member.viewId))) {
            throw new TransportError('canvas-not-found', 'No project here has this canvas');
        }

        mainCanvases = next;
        tell();

        return { mainCanvases: [...mainCanvases] };
    });

    machine.answer('canvas.makeGround', ({ id }) => {
        const ground = groundFor(id);
        mainCanvases = mainCanvases.map((mainCanvas) => (mainCanvas.id === id ? { ...mainCanvas, rev: mainCanvas.rev + 1, ground } : mainCanvas));
        tell();

        return { mainCanvases: [...mainCanvases] };
    });

    return {
        list: () => mainCanvases,
        changeElsewhere(change) {
            mainCanvases = change(mainCanvases);
            tell();
        },
        standsOnIt: (ids) => void (standing = ids),
        dropCanvas: (viewId) => void dropped.add(viewId)
    };
}
