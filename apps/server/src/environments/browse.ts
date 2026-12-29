import { posix } from 'node:path';
import type { InsideRunner } from './inside-runner.ts';
import type { InsideExec } from './placement.ts';

const BROWSE_LIMIT = 5000;
const BROWSE_SCRIPT =
    'd="$1"; [ -z "$d" ] && d="$HOME"; cd -- "$d" 2>/dev/null || { echo "$d is no folder" >&2; exit 3; }; pwd -P; for e in * .[!.]* ..?*; do [ -d "$e" ] && printf "%s\\0" "$e"; done; exit 0';

export interface BrowsedFolder {
    path: string;
    // Null at the root.
    parent: string | null;
    folders: { name: string; path: string }[];
    truncated: boolean;
}

/*
 * The folders in one folder inside, for a person picking where a project lives; never files. It asks through a short exec,
 * since the file guest reaches only the projects that live there already. An empty path is the home folder inside.
 */
export async function browseInside(runner: InsideRunner, exec: InsideExec, path: string): Promise<BrowsedFolder> {
    if (path !== '' && !path.startsWith('/')) {
        throw new Error(`${path} is not an absolute path inside`);
    }

    const printed = await runner.run(exec, ['sh', '-c', BROWSE_SCRIPT, 'ruimte', path]);
    const end = printed.indexOf('\n');
    const folder = (end < 0 ? printed : printed.slice(0, end)).trim();
    const names = (end < 0 ? '' : printed.slice(end + 1))
        .split('\0')
        .filter((name) => name !== '' && name !== '.' && name !== '..')
        .sort((left, right) => left.localeCompare(right));

    if (!folder.startsWith('/')) {
        throw new Error(`${exec.title} did not say where ${path || 'its home folder'} is`);
    }

    return {
        path: folder,
        parent: folder === '/' ? null : posix.dirname(folder),
        folders: names.slice(0, BROWSE_LIMIT).map((name) => ({ name, path: posix.join(folder, name) })),
        truncated: names.length > BROWSE_LIMIT
    };
}
