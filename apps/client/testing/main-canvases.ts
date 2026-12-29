import type { MainCanvas, MainCanvasMember } from '@ruimte/contracts';
import { TransportError } from '@/transport-api/transport';
import type { FakeMachine } from './fake-machine';

export interface KeptMainCanvases {
    list(): readonly MainCanvas[];
    /* What another client saved meanwhile, which every client hears. */
    changeElsewhere(change: (mainCanvases: readonly MainCanvas[]) => MainCanvas[]): void;
    /* The canvas left its project's file, so it can no longer join. */
    dropCanvas(viewId: string): void;
}

/*
 * A machine that keeps main canvases as the daemon's store does: it refuses a change made on an older revision and a canvas
 * no project has, answers a save with the list as it became, and tells every client.
 */
export function keepMainCanvases(machine: FakeMachine, start: MainCanvas[] = []): KeptMainCanvases {
    let mainCanvases: readonly MainCanvas[] = start;
    const dropped = new Set<string>();
    const tell = (): void => machine.emit('canvas.mainCanvasesChanged', { mainCanvases: [...mainCanvases] });
    const keyOf = ({ projectId, viewId }: MainCanvasMember): string => JSON.stringify([projectId, viewId]);

    machine.answer('canvas.mainCanvases', () => ({ mainCanvases: [...mainCanvases] }));
    machine.answer('canvas.saveMainCanvases', ({ changes }) => {
        const known = new Set(mainCanvases.flatMap(({ members }) => members.map(keyOf)));
        let next = mainCanvases;

        for (const { id, baseRev, content } of changes) {
            const rev = next.find((candidate) => candidate.id === id)?.rev ?? null;

            if (rev !== baseRev) {
                throw new TransportError('rev-conflict', `The main canvas ${id} is at another revision`);
            }

            const others = next.filter((candidate) => candidate.id !== id);
            next = content === null ? others : [...others, { ...content, id, rev: (rev ?? 0) + 1 }];
        }

        if (next.flatMap(({ members }) => members).some((member) => !known.has(keyOf(member)) && dropped.has(member.viewId))) {
            throw new TransportError('canvas-not-found', 'No project here has this canvas');
        }

        mainCanvases = next;
        tell();

        return { mainCanvases: [...mainCanvases] };
    });

    return {
        list: () => mainCanvases,
        changeElsewhere(change) {
            mainCanvases = change(mainCanvases);
            tell();
        },
        dropCanvas: (viewId) => void dropped.add(viewId)
    };
}
