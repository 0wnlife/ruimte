import { createNodeAction, createViewAction, linkNodesAction } from '@/action-port/person-actions';
import { browserBeside } from '@/browser/open-beside';
import { localBrowserRouteAvailable } from '@/clients/browser/owner-route';
import { canvasOfNode } from '@/state/canvas';
import { currentEndpointId } from '@/state/current-endpoint';
import { placeOfNode } from '@/state/places';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { readNodeHost } from '@/surface/nodes/node-host';

export async function openVerifiedSessionPort(id: string, url: string, machineId: string, place: WorkspaceStores = placeOfNode(id)): Promise<void> {
    const host = readNodeHost(id, place);
    if (host?.kind !== 'terminal') {
        return;
    }
    if (!localBrowserRouteAvailable(currentEndpointId(), url, machineId)) {
        throw new Error('The browser cannot reach the machine that owns this session port');
    }
    const canvas = canvasOfNode(id, place)?.getState();
    const source = canvas?.nodes[id];
    if (source && canvas?.viewId) {
        const browserId = await createNodeAction('browser', { viewId: canvas.viewId, url, browserOwner: machineId, at: browserBeside(source) }, place);
        if (!browserId) {
            throw new Error('Could not create the session browser');
        }
        await linkNodesAction(canvas.viewId, id, browserId, place);
    } else if (!host.onCanvas && !(await createViewAction('browser', { url, browserOwner: machineId }, place))) {
        throw new Error('Could not create the session browser view');
    }
}
