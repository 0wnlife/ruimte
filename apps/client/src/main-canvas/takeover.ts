import { ignoreRefusal, perform } from '@/action-port/perform';
import { shownMainCanvas } from '@/main-canvas/shown';
import { showView } from '@/project/views';
import { useFiles, type Tab } from '@/state/files';
import { defaultProjectStore } from '@/state/project';
import { useSettings } from '@/state/settings';
import type { WorkspaceStores } from '@/state/workspace-stores';

function showTabAgain(tab: Tab): void {
    const files = useFiles.getState();
    files.show({ tabs: [...files.tabs.filter(({ key }) => key !== tab.key), tab], active: tab.key }, useSettings.getState().filesTabLimit);
}

/*
 * Opens the project of a canvas on the main canvas as the project of the window, on what the person asked to see of it: a
 * new view, a file, another canvas. The grid is always of the window's own project, so there is no other place for it.
 * False when the window stays where it was.
 */
export async function openInWindow({ document, project }: WorkspaceStores): Promise<boolean> {
    const { activeViewId } = document.getState();
    const { currentEndpointId: endpointId } = project.getState();
    const projectId = project.getState().current?.projectId;

    if (endpointId === null || projectId === undefined) {
        return false;
    }

    // Taken along, since the files a person has open go with the project they opened them in.
    const tab = useFiles.getState().tabs.find(({ key }) => key === activeViewId);
    const stored = shownMainCanvas(endpointId, projectId);
    const before = stored.read();
    stored.remove();

    if ((await perform('project.switch', { endpointId, projectId }).catch(ignoreRefusal)) === null) {
        if (before !== null) {
            stored.write(before);
        }

        return false;
    }

    if (defaultProjectStore.getState().current?.projectId !== projectId) {
        return false;
    }

    if (tab !== undefined) {
        showTabAgain(tab);
    } else if (activeViewId !== null) {
        showView(activeViewId);
    }

    return true;
}
