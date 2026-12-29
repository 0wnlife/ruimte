import { gitPaths, gitWithin } from './executor.ts';
import { realOfNearestGit } from './repo-files.ts';
import type { CheckoutHost } from './worktree-host.ts';

/* A worktree, or the folder of a worktree set, beside the project folder it was made of. */
export interface WorktreePlace {
    path: string;
    /* Which folder of the project each checkout in it stands for. */
    mirrors: ReadonlyArray<{ from: string; to: string }>;
}

export type PlaceCheckouts = Pick<CheckoutHost, 'setOf' | 'checkoutOf' | 'repos'>;

/* The worktree `cwd` is in, as it stands beside the project at `folder`; null in a main checkout, outside git, or for another repository. */
export async function worktreePlaceOf(checkouts: PlaceCheckouts, folder: string, cwd: string): Promise<WorktreePlace | null> {
    if (cwd === folder) {
        return null;
    }

    const set = await checkouts.setOf(cwd);

    if (set !== null) {
        return { path: set.path, mirrors: [{ from: folder, to: set.path }, ...set.members.map((member) => ({ from: member.main, to: member.path }))] };
    }

    const own = await checkouts.checkoutOf(cwd);

    if (own === null || (await realOfNearestGit(own.root)) === (await realOfNearestGit(own.main))) {
        return null;
    }

    const main = await realOfNearestGit(own.main);
    const repos = await checkouts.repos(folder);

    for (const candidate of [folder, ...repos.map((repo) => repo.path)]) {
        const checkout = await checkouts.checkoutOf(candidate);

        if (checkout !== null && checkout.root !== own.root && (await realOfNearestGit(checkout.main)) === main) {
            return { path: own.root, mirrors: [{ from: checkout.root, to: own.root }] };
        }
    }

    return null;
}

/* The same path in the worktree, whether or not something is there; null for a path no checkout of it stands for. */
export async function counterpartOf(place: WorktreePlace, path: string): Promise<string | null> {
    const real = await realOfNearestGit(path);
    let best: { from: string; to: string } | null = null;

    for (const mirror of place.mirrors) {
        const from = await realOfNearestGit(mirror.from);

        // A repository inside another one has the longest path that holds the file.
        if (gitWithin(from, real) && (best === null || from.length > best.from.length)) {
            best = { from, to: mirror.to };
        }
    }

    return best === null ? null : gitPaths().join(best.to, gitPaths().relative(best.from, real));
}
