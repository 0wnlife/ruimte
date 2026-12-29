import { isPathBelow, type FsChangedEvent } from '@ruimte/contracts';

/* A directory change invalidates its descendants; old or incomplete events invalidate every reader. */
export function pathAffected(path: string, changedPaths: readonly string[] | undefined): boolean {
    return changedPaths === undefined || changedPaths.some((changed) => changed === path || isPathBelow(changed, path));
}

/* Whether a watch says that anything below its root may have changed, this path included, without naming what did. */
export function unnamedChange({ root, paths, changedPaths }: FsChangedEvent, path: string): boolean {
    return changedPaths === undefined && paths.includes(root) && (path === root || isPathBelow(root, path));
}
