import { useContext } from 'react';
import { createCanvasStore, defaultCanvases, windowCanvases } from '@/state/canvas';
import { createDiagramStore, defaultDiagrams, windowDiagrams } from '@/state/diagram';
import { createDocumentStore, defaultDocumentStore, useDocument } from '@/state/document';
import { createDrawingStore, defaultDrawings, windowDrawings } from '@/state/drawing';
import { createEditorRegistry } from '@/state/editors';
import { ProjectStoresContext } from '@/state/front';
import { createProjectStore, defaultProjectStore, useProject } from '@/state/project';
import type { WorkspaceStores } from '@/state/workspace-stores';

/*
 * The set every store module made on its own, which is the set of the window's own project. A workspace fills it when
 * it opens and empties it when it goes, so a watcher that holds these never has to be told about another.
 */
export const defaultWorkspaceStores: WorkspaceStores = {
    canvases: windowCanvases,
    document: defaultDocumentStore,
    drawings: windowDrawings,
    diagrams: windowDiagrams,
    project: defaultProjectStore
};

/* The project in front, whichever it is, for a reader that takes a set of stores. */
export const storesInFront: WorkspaceStores = {
    canvases: defaultCanvases,
    document: useDocument,
    drawings: defaultDrawings,
    diagrams: defaultDiagrams,
    project: useProject
};

/*
 * The stores of the project a component is drawn for. An effect, a timer or anything else of a component that runs later
 * reads these rather than `useDocument.getState()`, which means the project in front by then.
 */
export function useProjectStores(): WorkspaceStores {
    return useContext(ProjectStoresContext) ?? storesInFront;
}

/* The stores of a guest (`state/front.ts`). Made together, because the document hands every view its editor and reads back what those editors hold. */
export function createWorkspaceStores(): WorkspaceStores {
    const canvases = createEditorRegistry(createCanvasStore);
    const drawings = createEditorRegistry(createDrawingStore);
    const diagrams = createEditorRegistry(createDiagramStore);

    return { canvases, drawings, diagrams, document: createDocumentStore({ canvases, drawings, diagrams }), project: createProjectStore() };
}
