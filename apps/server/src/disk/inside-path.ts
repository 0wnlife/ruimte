import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { INSIDE_PATH_FOLDER, insideOnlyPath, type InsideOnlyPath } from '@ruimte/contracts';
import type { PlaceKey } from './place-key.ts';
import type { ProjectFs } from './project-fs.ts';

/*
 * The one place that writes and reads the paths of folders that exist only inside an environment (`insideOnlyPath`). They
 * go through the daemon and to the clients like any other path, and whoever takes a path asks here whether it is one.
 */

/* What names a project in such a path, the same after a restart. */
export function insideOwnerOf(place: PlaceKey): string {
    return createHash('sha1').update(place).digest('hex').slice(0, 12);
}

/* A path inside as the machine writes it, from its names in the environment. */
export function insideOnlyFrom(place: PlaceKey, names: readonly string[]): string {
    return join(resolve(sep), INSIDE_PATH_FOLDER, insideOwnerOf(place), ...names);
}

/* The path inside a path stands for, `..` taken out first so it cannot lead to another one; null for a path of the machine. */
export function readInsideOnly(path: string): InsideOnlyPath | null {
    return insideOnlyPath(resolve(path));
}

/*
 * Whether a real path of a file system is one of this machine: all of its own, and what lies in a folder of it that an
 * environment shows, however deep below a folder that exists only inside.
 */
export function isOnMachine(fs: Pick<ProjectFs, 'place' | 'toProgram' | 'fromProgram'>, real: string): boolean {
    return fs.place.kind === 'machine' || (fs.place.kind === 'mounted' && readInsideOnly(fs.fromProgram(fs.toProgram(real))) === null);
}

/*
 * The folder of this machine a program that leads into an environment starts in, for a process whose own folder is `cwd`.
 * That program only carries the process, so where the machine has no such folder any that is there will do.
 */
export function machineCwdOf(cwd: string): string {
    return readInsideOnly(cwd) === null ? cwd : homedir();
}
