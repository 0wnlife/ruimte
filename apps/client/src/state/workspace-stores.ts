import { createContext, useContext, useRef, useSyncExternalStore } from 'react';
import { useStore, type StoreApi } from 'zustand';
import { shallow } from 'zustand/shallow';
import type { CanvasState } from '@/state/canvas';
import type { DiagramState } from '@/state/diagram';
import type { DocumentState } from '@/state/document';
import type { DrawingState } from '@/state/drawing';
import type { EditorRegistry } from '@/state/editors';
import { frontStores, ProjectStoresContext, subscribeFront } from '@/state/front';
import type { ProjectState } from '@/state/project';

/*
 * The stores of one project. The window's own project has the set on module level, a guest on a main canvas one of its own
 * (`state/front.ts`), and a test that wants isolation makes its own (`testing/workspace-stores.ts`). The types come in
 * type-only, so nothing here imports a store at runtime and the store modules can import this one.
 */
export interface WorkspaceStores {
    /* The three that hold a view each are registries, one editor per view the grid has on screen. */
    canvases: EditorRegistry<CanvasState>;
    drawings: EditorRegistry<DrawingState>;
    diagrams: EditorRegistry<DiagramState>;
    document: StoreApi<DocumentState>;
    project: StoreApi<ProjectState>;
}

/*
 * The view a cell of the split shows. Null outside a cell, where a reader means the cell that has
 * the focus. That is what a dialog, a panel and everything outside the grid are asking about.
 */
export const CellViewContext = createContext<string | null>(null);

/* The same shape zustand's `create` returns, so a store behind this hook reads like any other. */
interface StoreHook<T> extends StoreApi<T> {
    (): T;
    <U>(selector: (state: T) => U): U;
}

/* Which store of a set a hook is about. */
type PickOf<T> = (stores: WorkspaceStores) => T;

/*
 * The store of the project in front as one store. To a subscriber another project in front looks like the state changing
 * at once, which is also what opening another project looks like.
 */
function frontStore<T>(own: StoreApi<T>, pick: PickOf<StoreApi<T>>): StoreApi<T> {
    const current = (): StoreApi<T> => {
        const stores = frontStores();

        return stores === null ? own : pick(stores);
    };

    return {
        getState: () => current().getState(),
        getInitialState: () => own.getInitialState(),
        setState: ((...args: Parameters<StoreApi<T>['setState']>) => current().setState(...args)) as StoreApi<T>['setState'],
        subscribe(listener) {
            let store = current();
            let off = store.subscribe(listener);
            let gone = false;
            const offFront = subscribeFront(() => {
                // Another listener of this same change may have ended this one.
                if (gone) {
                    return;
                }

                const before = store.getState();
                off();
                store = current();
                off = store.subscribe(listener);
                listener(store.getState(), before);
            });

            return () => {
                gone = true;
                offFront();
                off();
            };
        }
    };
}

/* A hook over one store of the project a component is drawn for, and outside a render over that of the project in front. */
export function storeHook<T>(own: StoreApi<T>, pick: PickOf<StoreApi<T>>): StoreHook<T> {
    const front = frontStore(own, pick);
    const useProjectStore = (): StoreApi<T> => {
        const stores = useContext(ProjectStoresContext);

        return stores === null ? front : pick(stores);
    };
    const hook = (<U>(selector?: (state: T) => U): T | U => useStore(useProjectStore(), selector as (state: T) => U)) as StoreHook<T>;
    hook.getState = front.getState;
    hook.getInitialState = front.getInitialState;
    hook.setState = front.setState;
    hook.subscribe = front.subscribe;
    return hook;
}

/* The editors of the project in front as one registry. Another project in front is another shape. */
export function frontRegistry<T>(own: EditorRegistry<T>, pick: PickOf<EditorRegistry<T>>): EditorRegistry<T> {
    const current = (): EditorRegistry<T> => {
        const stores = frontStores();

        return stores === null ? own : pick(stores);
    };
    const following = (listen: (registry: EditorRegistry<T>) => () => void, moved: () => void): (() => void) => {
        let off = listen(current());
        let gone = false;
        const offFront = subscribeFront(() => {
            if (gone) {
                return;
            }

            off();
            off = listen(current());
            moved();
        });

        return () => {
            gone = true;
            offFront();
            off();
        };
    };

    return {
        get blank() {
            return current().blank;
        },
        of: (viewId) => current().of(viewId),
        peek: (viewId) => current().peek(viewId),
        live: () => current().live(),
        release: (viewId) => current().release(viewId),
        keep: (viewIds) => current().keep(viewIds),
        subscribe: (listener) =>
            following(
                (registry) => registry.subscribe(listener),
                () => undefined
            ),
        focused: () => current().focused(),
        focus: (viewId) => current().focus(viewId),
        subscribeShape: (listener) => following((registry) => registry.subscribeShape(listener), listener)
    };
}

export function resolveEditor<T>(registry: EditorRegistry<T>, cell: string | null): StoreApi<T> {
    const viewId = cell ?? registry.focused();
    return (viewId === null ? null : registry.peek(viewId)) ?? registry.blank;
}

/*
 * The editor a subtree resolves to, as the store itself: the cell the component is drawn in, else
 * the cell that has the focus, else the blank editor. A component needs this over the hook below
 * when it subscribes or writes rather than reads, since `getState()` would land on the focused cell
 * even while the component sits in one beside it.
 */
export function useEditorStoreOf<T>(front: EditorRegistry<T>, pick: PickOf<EditorRegistry<T>>): StoreApi<T> {
    const cell = useContext(CellViewContext);
    const stores = useContext(ProjectStoresContext);
    const registry = stores === null ? front : pick(stores);
    // The shape rather than the contents. Which editor this is changes far less often than what is in it.
    return useSyncExternalStore(registry.subscribeShape, () => resolveEditor(registry, cell));
}

/* The editors of these views that are on screen, as the same list until one of them comes or goes, so an effect can depend on it. */
export function useEditorsOf<T>(registry: EditorRegistry<T>, viewIds: readonly string[]): readonly StoreApi<T>[] {
    const last = useRef<readonly StoreApi<T>[]>([]);

    const snapshot = (): readonly StoreApi<T>[] => {
        const next = viewIds.flatMap((viewId) => registry.peek(viewId) ?? []);

        if (!shallow(last.current, next)) {
            last.current = next;
        }

        return last.current;
    };

    return useSyncExternalStore(registry.subscribeShape, snapshot);
}

/*
 * A hook over one editor, deliberately not a store: a `getState()` beside it would read the focused
 * cell while the selector reads the cell the component is drawn in. A reader who means the focused
 * cell writes `focusedCanvas()` or `focusedDrawing()`, where it is visible.
 */
export interface EditorHook<T> {
    (): T;
    <U>(selector: (state: T) => U): U;
}

/* One editor of the project a component is drawn for, as a hook. A view with no editor of this kind (a chat where a canvas is asked for) reads the blank one. */
export function editorHook<T>(front: EditorRegistry<T>, pick: PickOf<EditorRegistry<T>>): EditorHook<T> {
    return (<U>(selector?: (state: T) => U): T | U => useStore(useEditorStoreOf(front, pick), selector as (state: T) => U)) as EditorHook<T>;
}

/*
 * The editor of the cell that has the focus, for code with no cell of its own: a shortcut, a menu of the
 * window, a palette row, a watcher. Anything drawn inside a cell means its own editor and asks for it
 * with `useCanvasStore` or `useDrawingStore`.
 */
export function focusedEditor<T>(registry: EditorRegistry<T>): StoreApi<T> {
    return resolveEditor(registry, null);
}
