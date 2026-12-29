import { defineBehaviors } from '@/commands/behavior';
import { diffInFront, openFileAtDiffCaret } from '@/files/diff-caret';
import { currentEndpointId } from '@/state/current-endpoint';
import { useFiles } from '@/state/files';
import { isInsideProject, shownFolderOf, useProject } from '@/state/project';
import { fileManagerName, serverInfoOf } from '@/state/server';
import { useUi } from '@/state/ui';
import { revealFile } from '@/surface/reveal-file';
import { transportFor } from '@/transport';

export const FILE_BEHAVIORS = defineBehaviors({
    'file-new': {
        run: () => useFiles.getState().requestCreate('file'),
        offered: (moment) => moment.inWorkspace && moment.folder !== null,
        afterClose: true
    },
    'folder-new': {
        run: () => useFiles.getState().requestCreate('directory'),
        offered: (moment) => moment.inWorkspace && moment.folder !== null,
        afterClose: true
    },
    reveal: {
        run: () => {
            const path = shownFolderOf(useProject.getState().current);
            const transport = transportFor(currentEndpointId());

            if (path !== null && transport !== null) {
                revealFile(transport, path);
            }
        },
        // A folder inside an environment has no place in the machine's file manager.
        offered: (moment) =>
            moment.folder !== null &&
            !isInsideProject(useProject.getState().current) && { values: { app: fileManagerName(serverInfoOf(moment.endpointId).platform) } }
    },
    'open-file-at-line': { run: openFileAtDiffCaret, offered: (moment) => moment.inWorkspace && diffInFront(), afterClose: true },
    'panel-files': { run: () => useUi.getState().togglePanel('files'), offered: (moment) => moment.inWorkspace && !moment.scratch }
});
