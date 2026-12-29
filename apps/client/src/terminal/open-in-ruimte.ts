import { createNodeAction, createViewAction } from '@/action-port/person-actions';
import { browserBeside } from '@/browser/open-beside';
import { machinePageRouteAvailable } from '@/clients/browser/owner-route';
import { canvasOfNode } from '@/state/canvas';
import { placeInFront, placeOfNode } from '@/state/places';
import { windowWorkspace } from '@/workspace/window';

export function openTerminalLinkInRuimte(uri: string, endpointId: string, sourceId?: string): boolean {
    // Login terminals can belong to a different machine, or have no project to put a browser in.
    if (windowWorkspace()?.connection.endpointId !== endpointId) {
        return false;
    }
    const place = sourceId ? placeOfNode(sourceId) : placeInFront();
    const canvas = sourceId ? canvasOfNode(sourceId, place)?.getState() : undefined;
    const source = sourceId ? canvas?.nodes[sourceId] : undefined;
    if (source && canvas?.viewId) {
        void createNodeAction('browser', { viewId: canvas.viewId, url: uri, at: browserBeside(source) }, place);
    } else {
        void createViewAction('browser', { url: uri }, place);
    }
    return true;
}

/* A loopback address of a terminal on another machine, in a browser node that reaches that machine over its link. */
export function openTerminalLinkOnMachine(uri: string, endpointId: string, sourceId?: string): boolean {
    return machinePageRouteAvailable(endpointId, uri) && openTerminalLinkInRuimte(uri, endpointId, sourceId);
}
