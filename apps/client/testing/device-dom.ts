import { deviceReferenceOf, type ProjectCanvasView, type ProjectNode } from '@ruimte/contracts';
import { useDocument } from '@/state/document';
import { FAKE_SIMULATOR } from './fake-devices';

export function phoneCanvas(machine?: string): ProjectCanvasView {
    const phone: ProjectNode = {
        id: 'phone',
        kind: 'device',
        title: FAKE_SIMULATOR.name,
        x: 0,
        y: 0,
        w: 420,
        h: 860,
        device: deviceReferenceOf(FAKE_SIMULATOR),
        ...(machine === undefined ? {} : { machine })
    };
    return { kind: 'canvas', id: 'main', name: 'Main', nodes: [phone], texts: [], edges: [], layouts: [] };
}

/* The paths of the file nodes on the canvases of the open project. */
export function filesOnCanvas(): (string | undefined)[] {
    return useDocument
        .getState()
        .exportViews()
        .flatMap((view) => (view.kind === 'canvas' ? view.nodes : []))
        .flatMap((node) => (node.kind === 'file' ? [node.path] : []));
}
