import type { DocumentState } from '@/state/document';
import type { DocumentKit } from '@/state/document-model';
import { same } from '@/state/same';

/* The main canvas over the grid. The grid keeps its layout, so what a person had open is there again once they leave. */
export function createDocumentPlaneSlice({ get, peers, commit }: DocumentKit): Pick<DocumentState, 'showPlane' | 'focusMember' | 'leavePlane'> {
    return {
        showPlane(id, members) {
            const { plane, layout } = get();
            const standing = plane?.id === id ? plane : null;

            if (standing !== null && same(standing.members, members)) {
                return;
            }

            const focused = standing?.focused ?? null;
            commit(layout, { id, members, focused: focused !== null && members.includes(focused) ? focused : null });
        },

        focusMember(viewId) {
            const { plane, layout } = get();

            if (plane === null || (viewId !== null && !plane.members.includes(viewId))) {
                return false;
            }

            // Asked on every press on a main canvas, and a commit writes every editor back.
            if (plane.focused === viewId) {
                return true;
            }

            const left = plane.focused === null ? null : peers.canvases.peek(plane.focused);
            left?.getState().clearSelection();
            left?.getState().setBodyFocus(null);
            commit(layout, { ...plane, focused: viewId });

            return true;
        },

        leavePlane() {
            const { plane, layout } = get();

            if (plane !== null) {
                commit(layout);
            }
        }
    };
}
