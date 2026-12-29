import { ignoreRefusal, perform } from '@/action-port/perform';
import { desktop } from '@/desktop/bridge';
import { shownMainCanvas } from '@/main-canvas/shown';
import { endpointKey } from '@/state/keys';
import { defaultProjectStore } from '@/state/project';
import type { WorkspaceStores } from '@/state/workspace-stores';

/*
 * Opens the project of a canvas on the main canvas as the project of the window, and runs `show` there for what the person
 * asked to see of it: a new view, a file, another canvas. The grid is always of the window's own project, so there is no
 * other place for it. False when the window stays where it was. A project another window has stays there, and that window
 * gets the view with `viewId`.
 */
export async function openInWindow({ project }: Pick<WorkspaceStores, 'project'>, show: () => void, viewId: string | null = null): Promise<boolean> {
    const { currentEndpointId: endpointId, current } = project.getState();

    if (endpointId === null || current === null) {
        return false;
    }

    const { projectId } = current;
    const stored = shownMainCanvas(endpointId, projectId);
    const before = stored.read();
    stored.remove();
    const answer = await perform('project.switch', { endpointId, projectId }).catch(ignoreRefusal);
    const shown = defaultProjectStore.getState();

    if (shown.current?.projectId === projectId && shown.currentEndpointId === endpointId) {
        show();

        return true;
    }

    if (before !== null) {
        stored.write(before);
    }

    if (answer !== null && viewId !== null) {
        desktop()?.openWindow?.(endpointKey(endpointId, projectId), viewId);
    }

    return false;
}
