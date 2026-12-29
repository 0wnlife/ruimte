import type { PlaceKey } from './place-key.ts';

/*
 * Where a file system is: the machine, an environment, or a folder of the machine an environment shows inside
 * (`mounted`), whose files and paths are the machine's while its programs run inside. `id` names the environment for as
 * long as it exists, so it is what goes to disk. `life` moves each time the environment is defined again, so what is
 * remembered in memory about one life is never read in the next.
 */
export type FsPlace = { kind: 'machine' } | { kind: 'environment' | 'mounted'; id: PlaceKey; life: number };

export const MACHINE_PLACE: FsPlace = { kind: 'machine' };

/* What memory keys something about a path on: the same path in two places is two files. A path of the machine is its own key. */
export function cacheKey(place: FsPlace, path: string): string {
    return place.kind === 'machine' ? path : `${place.id}\0${place.life}\0${path}`;
}

/*
 * The place whose files these are, as it is written to disk, the same after a restart; null for the machine, which older
 * releases wrote nothing for. A mounted folder is the machine's: the same files whether its project runs inside or not.
 */
export function storedPlace(place: FsPlace): PlaceKey | null {
    return place.kind === 'environment' ? place.id : null;
}

/* What a file on disk about a path is named after; a path of the machine alone, as before there were environments. */
export function storedKey(place: FsPlace, path: string): string {
    const stored = storedPlace(place);

    return stored === null ? path : `${stored}\0${path}`;
}

/* Whether two file systems hold the same files, whichever life each was asked in. */
export function samePlace(left: FsPlace, right: FsPlace): boolean {
    return storedPlace(left) === storedPlace(right);
}
