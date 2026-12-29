/*
 * A worktree with where it is: `place` is the `key` of the file system it lies on, the machine's or that of an instance
 * of an environment. The same path can be another worktree there, so what is kept about one is kept under both.
 */
export interface PlacedWorktree {
    place: string;
    path: string;
}

/* The key to keep a worktree under: its bare path on the machine, as kept before there were environments. */
export function worktreeKey({ place, path }: PlacedWorktree): string {
    return place === 'machine' ? path : JSON.stringify([place, path]);
}

/* No absolute path starts with a bracket, so a bare path never reads as one inside. */
export function worktreeOfKey(key: string): PlacedWorktree {
    if (!key.startsWith('[')) {
        return { place: 'machine', path: key };
    }
    const [place, path] = JSON.parse(key) as [string, string];

    return { place, path };
}
