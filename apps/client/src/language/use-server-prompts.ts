import type { ProjectSummary } from '@ruimte/contracts';
import { useEffect } from 'react';
import { followPlaces } from '@/state/places';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { openProjectFile } from '@/surface/panels/file-links';
import type { Transport } from '@/transport-api/transport';
import { watchServerPrompts } from './server-prompts';

/* Answers what the language servers of every project on this page ask, also while no editor is open. Mounted once by the workspace. */
export function useServerPrompts(transport: Transport): void {
    useEffect(() => followPlaces((stores) => watchPlace(transport, stores)), [transport]);
}

function watchPlace(transport: Transport, { project }: WorkspaceStores): () => void {
    let watched: ProjectSummary | null = null;
    let stop = (): void => undefined;

    const follow = (): void => {
        const { current } = project.getState();

        if (current?.projectId === watched?.projectId && current?.folder === watched?.folder) {
            return;
        }

        stop();
        watched = current;
        stop =
            current === null
                ? () => undefined
                : watchServerPrompts(transport, current.projectId, current.folder, (root, path, line) => openProjectFile(current.projectId, root, path, line));
    };

    follow();
    const off = project.subscribe(follow);

    return () => {
        off();
        stop();
    };
}
