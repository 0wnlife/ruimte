import type { MainCanvas } from '@ruimte/contracts';
import type { FakeMachine } from './fake-machine';

/* A machine that keeps main canvases: it answers a save with the list as it became, and tells every client. */
export function keepMainCanvases(machine: FakeMachine, start: MainCanvas[] = []): { list(): readonly MainCanvas[] } {
    let mainCanvases = start;
    machine.answer('canvas.mainCanvases', () => ({ mainCanvases }));
    machine.answer('canvas.saveMainCanvases', ({ changes }) => {
        for (const { id, content } of changes) {
            const rev = (mainCanvases.find((candidate) => candidate.id === id)?.rev ?? 0) + 1;
            const others = mainCanvases.filter((candidate) => candidate.id !== id);
            mainCanvases = content === null ? others : [...others, { ...content, id, rev }];
        }

        machine.emit('canvas.mainCanvasesChanged', { mainCanvases });

        return { mainCanvases };
    });

    return { list: () => mainCanvases };
}
