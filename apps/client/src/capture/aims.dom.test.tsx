import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ProjectNode } from '@ruimte/contracts';
import { aimIsPage, aimOfPage, drawnScaleOf } from '@/capture/aims';
import { bringToFront } from '@/state/front';
import { GUEST_PROJECT, openGuestPage, showGuest, type GuestPage } from '../../testing/guest-page';
import { canvasOf } from '../../testing/project-fixtures';

/* Both on a canvas `main`, so the id of the canvas alone does not say whose page it is. */
function browserNode(id: string, width: number): ProjectNode {
    return { kind: 'browser', id, title: 'Docs', url: 'https://example.com', x: 0, y: 0, w: width, h: 300 };
}

let page: GuestPage;

beforeEach(async () => {
    page = await openGuestPage([canvasOf('main', [browserNode('own-page', 400)])], [canvasOf('main', [browserNode('their-page', 800)])]);
});

afterEach(async () => {
    await page.close();
});

test.each([
    ['their-page', `${GUEST_PROJECT.projectId}/main`, 'own', 0.5],
    ['own-page', 'main', 'guest', 1]
] as const)('the page %s is aimed at on its own canvas while the other project is in front', async (id, viewId, inFront, scale) => {
    const guest = await showGuest();
    bringToFront(inFront === 'guest' ? guest : null);

    guest.document.getState().showPlane('both', ['main']);

    const aim = aimOfPage(id);

    expect(aim).toEqual({ kind: 'node', viewId, nodeId: id });
    expect(aimIsPage(aim!)).toBe(true);
    expect(drawnScaleOf(aim!, { width: 400 } as DOMRect)).toBe(scale);
});
