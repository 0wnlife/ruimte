/*
 * A path that exists only inside an environment, as the machine writes it: `/.ruimte-inside/<owner>/workspaces/app`. The
 * owner names the project whose environment it is, so the same path inside two containers is two paths here, and it leads
 * to nothing on the machine. A machine that is Windows writes it with its drive and backslashes.
 */
export const INSIDE_PATH_FOLDER = '.ruimte-inside';

const INSIDE_ONLY = /^(?:[a-zA-Z]:)?[\\/]\.ruimte-inside[\\/]([0-9a-f]{12})(?:[\\/](.*))?$/s;

export interface InsideOnlyPath {
    owner: string;
    // The path in the environment.
    path: string;
}

/* The path inside an absolute path stands for; null for a path of the machine. */
export function insideOnlyPath(path: string): InsideOnlyPath | null {
    const [, owner, rest = ''] = INSIDE_ONLY.exec(path) ?? [];

    return owner === undefined ? null : { owner, path: `/${path.includes('\\') && !path.startsWith('/') ? rest.replaceAll('\\', '/') : rest}` };
}

/* A path as a person reads it: the real path inside for one that exists only there. */
export function shownPath(path: string): string {
    return insideOnlyPath(path)?.path ?? path;
}
