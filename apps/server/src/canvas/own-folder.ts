import { basename, dirname, join } from 'node:path';
import { isGroundView, type ProjectCanvasView } from '@ruimte/contracts';

/*
 * The folder a chat or terminal on a main canvas itself works in: one of its own under Chats, named after it. The folder of
 * its project holds every other chat's, so it is never the one an agent starts in by default. Undefined on any other canvas.
 */
export function ownFolderOn(canvas: ProjectCanvasView | null, projectFolder: string, nodeId: string): string | undefined {
    return canvas !== null && isGroundView(canvas) ? join(projectFolder, nodeId) : undefined;
}

export function isOwnFolder(scratchFolder: string, nodeId: string, cwd: string): boolean {
    return dirname(cwd) === scratchFolder && basename(cwd) === nodeId;
}
