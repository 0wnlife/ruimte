import { createContext } from 'react';
import { createListeners } from '@/listeners';
import type { WorkspaceStores } from '@/state/workspace-stores';

/*
 * Which projects have stores in this page. The window's own project always has the set on module level. A main canvas may
 * hold canvases of other projects too, and each of those is a guest with a set of its own for as long as it stands there.
 *
 * One of them is in front: the project of the canvas a person works in, else the window's own. A shortcut, a menu, a panel
 * and every other reader that names no project mean that one, so `useDocument`, `useProject` and `defaultCanvases` follow it.
 */
let guests: readonly WorkspaceStores[] = [];
let front: WorkspaceStores | null = null;

const listeners = createListeners();

/* Fires when another project came to the front, after every reader that names none already means that one. */
export const subscribeFront = listeners.subscribe;

const arrivals = createListeners();

/* Fires when a guest came or went. */
export const subscribeGuests = arrivals.subscribe;

/* The project a subtree draws; null outside a canvas of a main canvas, where a reader means the project in front. */
export const ProjectStoresContext = createContext<WorkspaceStores | null>(null);

/* Null while the window's own project is in front. */
export function frontStores(): WorkspaceStores | null {
    return front;
}

export function guestStores(): readonly WorkspaceStores[] {
    return guests;
}

export function addGuest(stores: WorkspaceStores): void {
    guests = [...guests, stores];
    arrivals.notify();
}

export function removeGuest(stores: WorkspaceStores): void {
    guests = guests.filter((guest) => guest !== stores);

    if (front === stores) {
        bringToFront(null);
    }

    arrivals.notify();
}

export function bringToFront(stores: WorkspaceStores | null): void {
    if (stores === front || (stores !== null && !guests.includes(stores))) {
        return;
    }

    front = stores;
    listeners.notify();
}
