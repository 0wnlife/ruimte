import type { ProjectPanels } from '@ruimte/contracts';
import type { PanelsAccess } from './panels-port';

/*
 * The panels of a project whose canvases stand on the main canvas of another one. The panels on screen are those of the
 * window's own project, so what this one had is handed back as it came and nothing here is ever drawn.
 */
export function keptPanels(): PanelsAccess {
    let kept: ProjectPanels = {};

    return {
        load(stored) {
            kept = stored ?? {};
        },
        export: () => kept,
        sessionIds: () => new Set(),
        subscribe: () => () => undefined
    };
}
