import { afterEach, beforeEach, expect, test } from 'bun:test';
import { canvasOf, projectDocument, terminalNode } from '../../testing/project-fixtures';
import { canvasOfNode, defaultCanvases, focusedCanvas, windowCanvases } from './canvas';
import { defaultDocumentStore, useDocument } from './document';
import { addGuest, bringToFront, frontStores, removeGuest, subscribeFront } from './front';
import { createWorkspaceStores } from './workspace';

const guest = createWorkspaceStores();

/* Both projects have a canvas `main`, as every new project does. */
beforeEach(() => {
    defaultDocumentStore.getState().load(projectDocument([canvasOf('main', [terminalNode('own', 0, 0)])]), null);
    guest.document.getState().load(projectDocument([canvasOf('main', [terminalNode('theirs', 0, 0)])]), null);
    addGuest(guest);
});

afterEach(() => {
    removeGuest(guest);
});

function idsInFront(): string[] {
    return Object.keys(focusedCanvas().getState().nodes);
}

test('a reader that names no project follows the one in front, though both have a canvas with the same id', () => {
    expect(idsInFront()).toEqual(['own']);

    bringToFront(guest);
    expect(idsInFront()).toEqual(['theirs']);
    expect(useDocument.getState()).toBe(guest.document.getState());
    expect(defaultCanvases.peek('main')).toBe(guest.canvases.peek('main'));

    bringToFront(null);
    expect(idsInFront()).toEqual(['own']);
});

test('a write goes to the project in front and leaves the canvas of the other as it is', () => {
    bringToFront(guest);
    focusedCanvas().getState().select(['theirs']);
    useDocument.getState().renameView('main', 'Renamed');

    expect(guest.document.getState().views[0]).toMatchObject({ name: 'Renamed' });
    expect(defaultDocumentStore.getState().views[0]).not.toMatchObject({ name: 'Renamed' });
    expect(windowCanvases.peek('main')!.getState().selection).toEqual([]);
});

test('a node is found on its own canvas whichever project is in front', () => {
    expect(canvasOfNode('theirs')).toBe(guest.canvases.peek('main')!);
    expect(canvasOfNode('own')).toBe(windowCanvases.peek('main')!);
});

test('a subscriber hears the switch, and changes of the project in front only', () => {
    let changes = 0;
    let switches = 0;
    const offs = [useDocument.subscribe(() => changes++), subscribeFront(() => switches++)];

    bringToFront(guest);
    const afterSwitch = changes;
    defaultDocumentStore.getState().renameView('main', 'Quiet');
    expect(changes).toBe(afterSwitch);

    guest.document.getState().renameView('main', 'Heard');
    expect(changes).toBeGreaterThan(afterSwitch);
    expect(switches).toBe(1);

    for (const off of offs) {
        off();
    }
});

test('a guest that leaves hands the front back to the window', () => {
    bringToFront(guest);
    removeGuest(guest);

    expect(frontStores()).toBeNull();
    expect(idsInFront()).toEqual(['own']);
});
