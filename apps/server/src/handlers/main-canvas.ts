import type { Area } from '../area.ts';
import type { MainCanvasStore } from '../projects/main-canvas-store.ts';

interface MainCanvasDeps {
    mainCanvases: MainCanvasStore;
}

/* Requests of a person's client alone: what stands together is theirs to decide, so no peer asks this and no tool reaches it. */
export function mainCanvasArea({ mainCanvases }: MainCanvasDeps): Area {
    return {
        name: 'mainCanvas',
        sources: [mainCanvases],
        handlers: (dispatcher) => {
            dispatcher.register('canvas.mainCanvases', () => ({ mainCanvases: mainCanvases.list() }));
            dispatcher.register('canvas.saveMainCanvases', async ({ changes }) => ({ mainCanvases: await mainCanvases.save(changes) }));
            dispatcher.register('canvas.makeGround', async ({ id }) => ({ mainCanvases: await mainCanvases.makeGround(id) }));
        }
    };
}
