import { readdir } from 'node:fs/promises';
import type { posix, win32 } from 'node:path';

// Folders that hold dependencies or build output, never a project of a person's own.
const SKIPPED = new Set(['node_modules', 'target', 'vendor', 'dist', 'build', 'Pods']);

export type ReadDirectory = (folder: string) => Promise<{ name: string; directory: boolean }[]>;

export const readDirectory: ReadDirectory = async (folder) =>
    (await readdir(folder, { withFileTypes: true })).map((entry) => ({ name: entry.name, directory: entry.isDirectory() }));

/* Where manifests are looked for: how paths are made there, and how a folder is listed. */
export interface ManifestSource {
    paths: typeof posix | typeof win32;
    list: ReadDirectory;
}

/*
 * The files called `name` in a folder and the folders below it, at most `depth` folders deep, without
 * hidden folders and the ones that hold dependencies or build output. Reads only, in a stable order.
 */
export async function findManifests({ paths, list }: ManifestSource, folder: string, name: string, depth: number): Promise<string[]> {
    const found: string[] = [];
    const visit = async (directory: string, left: number): Promise<void> => {
        let entries: { name: string; directory: boolean }[];
        try {
            entries = await list(directory);
        } catch {
            return;
        }
        if (entries.some((entry) => !entry.directory && entry.name === name)) {
            found.push(paths.join(directory, name));
        }
        if (left === 0) {
            return;
        }
        const below = entries.filter((entry) => entry.directory && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)).map((entry) => entry.name);
        for (const child of below.sort()) {
            await visit(paths.join(directory, child), left - 1);
        }
    };
    await visit(folder, depth);
    return found;
}

/* The manifests that are no member of another one's folder: a workspace names its members itself. */
export function topmostManifests({ paths }: Pick<ManifestSource, 'paths'>, manifests: readonly string[]): string[] {
    const folders = manifests.map((manifest) => paths.dirname(manifest));
    return manifests.filter((_, index) => !folders.some((other, at) => at !== index && folders[index]!.startsWith(`${other}${paths.sep}`)));
}
