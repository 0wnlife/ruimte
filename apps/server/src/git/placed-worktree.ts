import type { PlaceKey } from '../disk/place-key.ts';

/*
 * A worktree with where it is: `place` is the instance of an environment it lies in (`storedPlace`), null for the
 * machine. The same path can be another worktree there, so what is kept about one is kept under both.
 */
export interface PlacedWorktree {
    place: PlaceKey | null;
    path: string;
}

/* The key to keep a worktree under: its bare path on the machine, as kept before there were environments. */
export function worktreeKey({ place, path }: PlacedWorktree): string {
    return place === null ? path : `${place}\0${path}`;
}

/* No path holds a null character, so a bare path never reads as one inside. */
export function worktreeOfKey(key: string): PlacedWorktree {
    const split = key.indexOf('\0');

    return split < 0 ? { place: null, path: key } : { place: key.slice(0, split) as PlaceKey, path: key.slice(split + 1) };
}
