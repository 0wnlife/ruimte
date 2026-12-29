import { createListeners } from '@/listeners';

/*
 * A view of a project stands in one window at a time. The grid asks here before it puts a view in a
 * cell, and `view-windows` answers, so the grid imports nothing of the windows.
 */
interface ViewHomes {
    elsewhere(viewId: string): boolean;

    /* A person asked here for a view another window has, so that window comes to the front with it. */
    reach(viewId: string): void;

    /* A person deletes a view here. True when another window does it, since this one goes with the view. */
    handDeletion?(viewId: string): boolean;
}

const ALL_HERE: ViewHomes = { elsewhere: () => false, reach: () => undefined };

let homes = ALL_HERE;

const listeners = createListeners();

/* Fires when a view may have gone to another window or come back; `view-windows` says so. */
export const subscribeViewHomes = listeners.subscribe;
export const viewHomesChanged = listeners.notify;

/* Null is a page without other windows, where every view is its own. */
export function provideViewHomes(next: ViewHomes | null): void {
    homes = next ?? ALL_HERE;
}

/*
 * Whether a view of the window's own project is in another window. The windows know no other project, so whoever may hold
 * a view of another one asks its document (`DocumentState.isElsewhere`).
 */
export function isOwnElsewhere(viewId: string): boolean {
    return homes.elsewhere(viewId);
}

export function reachElsewhere(viewId: string): void {
    homes.reach(viewId);
}

/* Only for a view of the window's own project. */
export function handDeletionElsewhere(viewId: string): boolean {
    return homes.handDeletion?.(viewId) ?? false;
}
