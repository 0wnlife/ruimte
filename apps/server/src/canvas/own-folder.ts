import { basename, dirname, join } from 'node:path';
import { isGroundView, type ProjectCanvasView, type ProjectContent } from '@ruimte/contracts';

/*
 * The folder a chat or terminal on a main canvas itself works in: one of its own under Chats, named after it. The folder of
 * its project holds every other chat's, so it is never the one an agent starts in by default. Undefined on any other canvas.
 */
export function ownFolderOn(canvas: ProjectCanvasView | null, projectFolder: string, nodeId: string): string | undefined {
    return canvas !== null && isGroundView(canvas) ? join(projectFolder, nodeId) : undefined;
}

/*
 * The same for a hidden agent, which stands on no canvas: it gets a folder of its own when the agent that opens it stands on
 * a main canvas itself, or is hidden behind one that does and so works in one already.
 */
export function ownFolderBeside(
    content: Pick<ProjectContent, 'views'>,
    opener: { id: string; canvasId: string | null; hiddenCwd: string | undefined },
    projectFolder: string,
    nodeId: string
): string | undefined {
    const isOnGround = content.views.some((view) => view.id === opener.canvasId && isGroundView(view));
    const hasOwn = opener.hiddenCwd !== undefined && isOwnFolder(projectFolder, opener.id, opener.hiddenCwd);

    return isOnGround || hasOwn ? join(projectFolder, nodeId) : undefined;
}

export function isOwnFolder(scratchFolder: string, nodeId: string, cwd: string): boolean {
    return dirname(cwd) === scratchFolder && basename(cwd) === nodeId;
}
