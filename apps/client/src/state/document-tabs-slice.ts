import { activateTab, canDropAsTab, canSplit, cellAt, cellViewIds, closeTab, dropAsTab, dropView, locateView, moveTabBy, replaceViewId } from '@/layout/split';
import type { DocumentState } from '@/state/document';
import { canStandInCell, dropBesideHeld, showInGrid, type DocumentKit } from '@/state/document-model';

export function createDocumentTabsSlice({
    get,
    commit,
    change
}: DocumentKit): Pick<
    DocumentState,
    'showLoose' | 'dropLooseAt' | 'dropLooseAsTab' | 'dropViewAsTab' | 'moveTab' | 'splitTabOff' | 'closeViewTab' | 'replaceViewKey' | 'activateTab' | 'stepTab'
> {
    return {
        showLoose(key) {
            return showInGrid({ get, commit }, key);
        },

        dropLooseAt(key, at, zone) {
            const state = get();
            if (state.layout === null || !canSplit(state.layout, at, zone, key)) {
                return false;
            }
            commit(dropBesideHeld(state.layout, key, at, zone));
            return true;
        },

        dropLooseAsTab(key, at, index = null) {
            const state = get();
            if (state.layout === null || !canDropAsTab(state.layout, at, key)) {
                return false;
            }
            commit(dropAsTab(state.layout, key, at, index));
            return true;
        },

        dropViewAsTab(viewId, at, index) {
            const state = get();
            if (!canStandInCell(state, viewId)) {
                return false;
            }
            return get().dropLooseAsTab(viewId, at, index);
        },

        moveTab(viewId, delta) {
            change((layout) => moveTabBy(layout, viewId, delta));
        },

        splitTabOff(viewId) {
            const state = get();
            const at = state.layout === null ? null : locateView(state.layout, viewId);
            if (state.layout === null || at === null || !canSplit(state.layout, at, 'right', viewId)) {
                return false;
            }
            commit(dropView(state.layout, viewId, at, 'right'));
            return true;
        },

        closeViewTab(viewId) {
            change((layout) => closeTab(layout, viewId));
        },

        replaceViewKey(from, to) {
            const state = get();
            if (state.layout !== null && locateView(state.layout, from) !== null) {
                // The same tab under another key, so a main canvas over the grid stays.
                commit(replaceViewId(state.layout, from, to), state.plane);
            }
        },

        activateTab(viewId) {
            change((layout) => activateTab(layout, viewId));
        },

        stepTab(delta) {
            const state = get();
            const cell = state.layout === null ? null : cellAt(state.layout, state.layout.focus);
            if (state.layout === null || cell === null || cell.tabs === undefined || cell.tabs.length < 2) {
                return;
            }
            const tabs = cellViewIds(cell);
            const next = tabs[(tabs.indexOf(cell.viewId) + delta + tabs.length) % tabs.length]!;
            commit(activateTab(state.layout, next));
        }
    };
}
