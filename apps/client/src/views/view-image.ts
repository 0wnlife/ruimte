import { messageOf } from '@adecore/ui';
import { sameViewImage, viewIconOf, viewImageOf, type ProjectIconChoice, type ProjectView, type ViewImage } from '@ruimte/contracts';
import i18next from 'i18next';
import { ignoreRefusal, perform } from '@/action-port/perform';
import { replacedBy } from '@/clients/project/view-image-change';
import { placeInFront, projectIdIn, stillHolds } from '@/state/places';
import { useToasts } from '@/state/toasts';
import type { WorkspaceStores } from '@/state/workspace-stores';
import { clientsOf } from '@/workspace/connections';

/* Two projects may each have a view of the same id. */
function toastOf(projectId: string | null, viewId: string): string {
    return `view-image-${projectId ?? ''}-${viewId}`;
}

function viewOf({ document }: WorkspaceStores, viewId: string): ProjectView | null {
    return document.getState().views.find((candidate) => candidate.id === viewId) ?? null;
}

interface Mark {
    image: ViewImage | null;
    icon: ProjectIconChoice | null;
}

/*
 * The way back to the mark a view wore, for as long as the toast stands. It goes through only while the view still
 * wears what this change left, so an undo never overwrites what another client chose since; a refusal says why and
 * leaves the view as it is. The undo key of the window steps the canvas back, so the toast names no key of its own.
 */
function offerImageUndo(place: WorkspaceStores, viewId: string, title: string, back: Mark & { withIcon: boolean }, after: Mark): void {
    const projectId = projectIdIn(place);
    const id = toastOf(projectId, viewId);
    useToasts.getState().show({
        id,
        kind: 'success',
        title,
        action: {
            label: i18next.t('common:action.undo'),
            run: () => {
                const restore = { restore: back.image, expect: after, ...(back.withIcon ? { icon: back.icon } : {}) };
                const undone = stillHolds(place, projectId)
                    ? clientsOf(place).projects.setViewImage(viewId, restore)
                    : Promise.reject(new Error(i18next.t('project:error.projectNotSaved')));
                void undone.catch((e: unknown) => {
                    useToasts.getState().show({
                        id,
                        kind: 'error',
                        title: i18next.t('shell:viewImage.undoRefused'),
                        description: messageOf(e, i18next.t('project:error.projectNotSaved'))
                    });
                });
            }
        }
    });
}

/*
 * Gives a view the image a person picked, or with null takes it away so the symbol it kept shows again. The request
 * goes to the machine straight, since its answer says what it replaced, which the undo puts back.
 */
export async function setViewImageAction(
    viewId: string,
    image: { mime: string; base64: string } | null,
    place: WorkspaceStores = placeInFront()
): Promise<void> {
    const view = viewOf(place, viewId);
    if (view === null) {
        return;
    }
    const result = await clientsOf(place).projects.setViewImage(viewId, image);
    const replaced = replacedBy(result, view);
    if (sameViewImage(replaced.image, result.image)) {
        return;
    }
    const title = i18next.t(result.image === null ? 'shell:viewImage.removed' : 'shell:viewImage.changed', { name: view.name ?? '' });
    offerImageUndo(place, viewId, title, { ...replaced, withIcon: false }, { image: result.image, icon: replaced.icon });
}

/*
 * A symbol picked or cleared is the last thing a person did, so it takes an image away as well. The dialog shows that
 * at once, and the toast it leaves puts the image back together with the symbol that was under it.
 */
export async function pickViewSymbol(viewId: string, icon: ProjectIconChoice | null, place: WorkspaceStores = placeInFront()): Promise<void> {
    const view = viewOf(place, viewId);
    const before = view === null ? null : { image: viewImageOf(view), icon: viewIconOf(view) };
    const marked = await perform('view.setIcon', { viewId, icon: icon?.value ?? null }, { place }).catch(ignoreRefusal);
    const now = viewOf(place, viewId);
    if (marked !== null && before?.image && now !== null && viewImageOf(now) === null) {
        offerImageUndo(place, viewId, i18next.t('shell:viewImage.removed', { name: view?.name ?? '' }), { ...before, withIcon: true }, { image: null, icon });
    }
}
