import { isInsideProject, useProject } from '@/state/project';
import type { Transport } from '@/transport-api/transport';

/*
 * The path on the machine of a file or folder of the open project, for what reads only the machine's disk: its file
 * manager, Quick Look, the clipboard and a browser. A project on the machine has the file itself. For a project that
 * lives inside an environment the machine copies it out to its temporary folder and answers the copy, a snapshot that
 * is never written back; the request takes the project's id on its way (`transport/project-scope.ts`).
 */
export async function machinePathOf(transport: Transport, path: string): Promise<string> {
    if (!isInsideProject(useProject.getState().current)) {
        return path;
    }
    const { copy } = await transport.request('fs.reveal', { path, copyOnly: true });
    return copy ?? path;
}
