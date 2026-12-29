import { createListeners } from '@/listeners';
import { frontStores } from '@/state/front';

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

/* Whether a view of the project in front is in another window. The windows know only the views of the project this one has open. */
export function isElsewhere(viewId: string): boolean {
    return frontStores() === null && homes.elsewhere(viewId);
}

/* The same about a view of the window's own project, whichever is in front. */
export function isOwnElsewhere(viewId: string): boolean {
    return homes.elsewhere(viewId);
}

export function reachElsewhere(viewId: string): void {
    homes.reach(viewId);
}

export function handDeletionElsewhere(viewId: string): boolean {
    return frontStores() === null && (homes.handDeletion?.(viewId) ?? false);
}
