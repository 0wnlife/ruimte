import { posix } from 'node:path';
import { MAX_LIST_ENTRIES } from '../disk/project-fs.ts';
import type { InsideDevicePlace } from './inside-place.ts';

// An app bundle has many files, but never this many.
const MAX_BUNDLE_ENTRIES = 20_000;

/*
 * Refuses a path a device inside may not read: one that lies, past every link, outside the folders of the projects
 * open in its instance. An app bundle is a folder whose links the device follows as it copies it, so each link in it
 * is held to the same folders.
 */
export async function refuseOutsideRoots(place: InsideDevicePlace, path: string): Promise<void> {
    if (!posix.isAbsolute(path)) {
        throw new Error(`${path} is not a path inside ${place.title}: name it from the root`);
    }
    const roots = await place.roots();
    const real = await Promise.all(roots.map((root) => place.fs.realpath(root).catch(() => root)));
    const within = new Set([...roots, ...real]);
    const top = await realWithin(place, path, within);
    if ((await place.fs.stat(top)).kind === 'directory') {
        await refuseLinksOut(place, top, within);
    }
}

async function realWithin(place: InsideDevicePlace, path: string, roots: ReadonlySet<string>): Promise<string> {
    const real = await place.fs.realpath(path).catch(() => {
        throw new Error(`${path} does not exist inside ${place.title}`);
    });
    if (![...roots].some((root) => holds(root, real))) {
        throw new Error(`${path} lies outside the project folders inside ${place.title}, and a device there takes files only from them`);
    }
    return real;
}

function holds(root: string, path: string): boolean {
    const relative = posix.relative(root, path);
    return relative === '' || (relative !== '..' && !relative.startsWith('../'));
}

async function refuseLinksOut(place: InsideDevicePlace, bundle: string, roots: ReadonlySet<string>): Promise<void> {
    const folders = [bundle];
    let seen = 0;
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
        const entries = await place.fs.list(folder, { depth: 1, hidden: true });
        seen += entries.length;
        // A list this long may be cut, and what was left out would go unjudged.
        if (entries.length >= MAX_LIST_ENTRIES || seen > MAX_BUNDLE_ENTRIES) {
            throw new Error(`${bundle} holds too many files to hand to a device`);
        }
        for (const entry of entries) {
            const path = posix.join(folder, entry.name);
            if (entry.kind === 'directory') {
                folders.push(path);
            } else if (entry.kind === 'symlink') {
                await realWithin(place, path, roots);
            }
        }
    }
}
