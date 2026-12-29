import { ProjectDocumentSchema, type ProjectDocument } from '@ruimte/contracts';
import i18next from 'i18next';
import { z } from 'zod';
import { endpointKey } from '@/state/keys';
import type { KeyValueStorage } from '@/state/stored-json';

const DraftSchema = z.object({ base: ProjectDocumentSchema, document: ProjectDocumentSchema });

/* Who keeps a draft: the window that has the project, or a guest on the main canvas of a window, which may be another one. */
export type DraftKeeper = 'window' | 'guest';

type Draft = z.infer<typeof DraftSchema>;

function keyOf(keeper: DraftKeeper, endpointId: string, projectId: string): string {
    return `ruimte.projectDraft.${keeper === 'guest' ? 'guest.' : ''}${endpointKey(endpointId, projectId)}`;
}

export function readProjectDraft(storage: KeyValueStorage | null, keeper: DraftKeeper, endpointId: string, projectId: string): Draft | null {
    const text = storage?.getItem(keyOf(keeper, endpointId, projectId));
    return text ? DraftSchema.parse(JSON.parse(text)) : null;
}

/*
 * The draft a project opens with. Without one of its own it takes over the other keeper's, so edits a guest could not save
 * come back when the project opens in a window of its own, and the other way around. That one goes, or it would be put back
 * over what was made since.
 */
export function takeProjectDraft(storage: KeyValueStorage | null, keeper: DraftKeeper, endpointId: string, projectId: string): Draft | null {
    const own = readProjectDraft(storage, keeper, endpointId, projectId);

    if (own !== null) {
        return own;
    }

    const other: DraftKeeper = keeper === 'guest' ? 'window' : 'guest';
    const left = readProjectDraft(storage, other, endpointId, projectId);

    if (left !== null) {
        writeProjectDraft(storage, keeper, endpointId, projectId, left.base, left.document);
        dropProjectDraft(storage, other, endpointId, projectId);
    }

    return left;
}

export function writeProjectDraft(
    storage: KeyValueStorage | null,
    keeper: DraftKeeper,
    endpointId: string,
    projectId: string,
    base: ProjectDocument,
    document: ProjectDocument
): void {
    if (!storage) {
        throw new Error(i18next.t('project:error.projectNotSaved'));
    }
    const key = keyOf(keeper, endpointId, projectId);
    const text = JSON.stringify({ base, document });
    storage.setItem(key, text);
    if (storage.getItem(key) !== text) {
        throw new Error(i18next.t('project:error.projectNotSaved'));
    }
}

export function dropProjectDraft(storage: KeyValueStorage | null, keeper: DraftKeeper, endpointId: string, projectId: string): void {
    storage?.removeItem(keyOf(keeper, endpointId, projectId));
}
