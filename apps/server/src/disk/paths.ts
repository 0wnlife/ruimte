import { posix, win32 } from 'node:path';

/* How paths are taken apart where they live: the machine's own way, or POSIX inside an environment. */
export type PathFlavor = typeof posix | typeof win32;

/* The flavor an absolute path is written in: one from the root is POSIX on every machine, since Windows names a drive or a share first. */
export function pathsOf(path: string): PathFlavor {
    return path.startsWith('/') ? posix : win32;
}

/* Whether `path` is `folder` or lies in it. Both are absolute in this flavor and links are not followed, so real paths go in where a link could lead out. */
export function isInside(paths: PathFlavor, folder: string, path: string): boolean {
    const rel = paths.relative(folder, path);

    return rel !== '..' && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}

/* `isInside` without the folder itself. */
export function isBelow(paths: PathFlavor, folder: string, path: string): boolean {
    return paths.relative(folder, path) !== '' && isInside(paths, folder, path);
}

// Names Windows keeps for devices, with or without an extension.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³])(?:\..*)?$/i;

/*
 * Whether a name is one segment of a path in this flavor, so joining it onto a folder stays in that folder. A name
 * that crosses to another file system is asked in the flavor it is written in: `a\b` is one name on Linux and two on
 * Windows, which also reads a colon as a drive or a stream, keeps some names for devices, and drops a dot or space at the end.
 */
export function isSegment(paths: PathFlavor, name: string): boolean {
    if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
        return false;
    }

    return paths.sep === '/' || !(/[\\:]|[. ]$/.test(name) || WINDOWS_DEVICE.test(name));
}
