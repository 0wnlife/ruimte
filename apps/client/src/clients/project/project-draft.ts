import { ProjectDocumentSchema, type ProjectDocument } from '@ruimte/contracts';
import i18next from 'i18next';
import { z } from 'zod';
import { endpointKey } from '@/state/keys';
import type { KeyValueStorage } from '@/state/stored-json';
import type { OpenProjects } from './open-projects';

const DraftSchema = z.object({ base: ProjectDocumentSchema, document: ProjectDocumentSchema });

/* The window that has the project, or a guest on the main canvas of any window by its own id, since two may have the same project there. */
export type DraftKeeper = 'window' | { guest: string };

/* A storage that names what it holds, which is how a draft of a guest that is gone is found. */
export type DraftStorage = KeyValueStorage & Partial<Pick<Storage, 'key' | 'length'>>;

type Draft = z.infer<typeof DraftSchema>;

const PREFIX = 'ruimte.projectDraft.';

function guestPrefix(endpointId: string, projectId: string): string {
    return `${PREFIX}guest.${endpointKey(endpointId, projectId)}#`;
}

function keyOf(keeper: DraftKeeper, endpointId: string, projectId: string): string {
    return keeper === 'window' ? `${PREFIX}${endpointKey(endpointId, projectId)}` : `${guestPrefix(endpointId, projectId)}${keeper.guest}`;
}

/* The guests that left a draft of this project, open or not. */
function guestsWithDraft(storage: DraftStorage | null, endpointId: string, projectId: string): string[] {
    const prefix = guestPrefix(endpointId, projectId);
    const names = Array.from({ length: storage?.length ?? 0 }, (_, index) => storage?.key?.(index) ?? '');

    return names.filter((name) => name.startsWith(prefix)).map((name) => name.slice(prefix.length));
}

export function readProjectDraft(storage: KeyValueStorage | null, keeper: DraftKeeper, endpointId: string, projectId: string): Draft | null {
    const text = storage?.getItem(keyOf(keeper, endpointId, projectId));
    return text ? DraftSchema.parse(JSON.parse(text)) : null;
}

/*
 * The draft a project opens with. Without one of its own it takes over another keeper's, so edits a guest could not save
 * come back when the project opens again, in a window of its own or on a main canvas, and the other way around. That one
 * goes, or it would be put back over what was made since. A keeper that is in `open` still works on its own.
 */
export function takeProjectDraft(storage: DraftStorage | null, keeper: DraftKeeper, open: OpenProjects, endpointId: string, projectId: string): Draft | null {
    const own = readProjectDraft(storage, keeper, endpointId, projectId);

    if (own !== null) {
        return own;
    }

    const windowIsOpen = open.windows.includes(endpointKey(endpointId, projectId));
    const others: DraftKeeper[] = [
        ...(keeper === 'window' || windowIsOpen ? [] : (['window'] as const)),
        ...guestsWithDraft(storage, endpointId, projectId)
            .filter((guest) => !open.guests.includes(guest))
            .map((guest) => ({ guest }))
    ];

    // One at a time: a second one that was left comes back the next time, over what this one saved.
    for (const other of others) {
        const left = readProjectDraft(storage, other, endpointId, projectId);

        if (left !== null) {
            writeProjectDraft(storage, keeper, endpointId, projectId, left.base, left.document);
            dropProjectDraft(storage, other, endpointId, projectId);

            return left;
        }
    }

    return null;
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
