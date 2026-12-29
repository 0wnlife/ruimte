import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { EnvironmentCopies, EnvironmentCopy } from '@ruimte/contracts';
import { readPlainFile } from '../disk/plain-file.ts';
import { boundedNotes, MAX_SETTINGS_BYTES, type HomeNote } from './home-notes.ts';
import type { JudgedItem } from './home-paths.ts';
import { ACCOUNTS, type SharedSet } from './shared-set.ts';

/* The list of what is copied as a client shows it, for the machine or for one project. */
export async function copiesOf(shared: SharedSet, projectId: string | null): Promise<EnvironmentCopies> {
    const items = await shared.judged(projectId);
    const choice = (id: string): Pick<EnvironmentCopy, 'id' | 'on' | 'machine'> => ({
        id,
        on: shared.isOn(id, projectId),
        ...(projectId === null ? {} : { machine: shared.isOn(id, null) })
    });

    return {
        ...(shared.unreadable === null ? {} : { unreadable: shared.unreadable }),
        items: [
            { ...choice(ACCOUNTS), kind: 'accounts', paths: [] },
            ...shared.accounts().map(({ id, title, folder }) => ({
                ...choice(id),
                kind: 'account',
                title,
                paths: [{ path: folder, there: existsSync(folder) }]
            })),
            ...(await Promise.all(
                items.map(async (item) => ({
                    ...choice(item.id),
                    ...(item.group === null ? { kind: 'own' } : { kind: 'home', group: item.group }),
                    paths: item.paths.map(({ path, there }) => ({ path: path.host, there })),
                    ...(shared.owns(projectId, item.id) ? { removable: true } : {}),
                    notes: await notesOf(shared, item, items)
                }))
            ))
        ]
    };
}

/* What stands out about the paths first, so a long settings file never takes its place. */
async function notesOf(shared: SharedSet, item: JudgedItem, items: readonly JudgedItem[]): Promise<HomeNote[]> {
    const copied = items.flatMap(({ paths }) => paths).filter((path) => path.copied);

    if (!item.on) {
        const held = copied.filter(({ within }) => item.paths.some(({ path }) => path.host === within));

        return boundedNotes(held.map(({ path }) => ({ code: 'through', detail: path.host })));
    }

    const notes: HomeNote[] = item.paths.flatMap(({ refusal, within }) => [
        ...(refusal === null ? [] : [refusal]),
        ...(within === null ? [] : [{ code: 'within' as const, detail: within }])
    ]);

    for (const { file, notes: read } of item.settings) {
        // A file whose path a process inside has a say in may be any file of this machine by now.
        const text = (await shared.paths.refusal(file)) === null ? await readPlainFile(file, MAX_SETTINGS_BYTES) : null;

        notes.push(
            ...read(
                text ?? '',
                dirname(file),
                copied.map(({ path }) => path.host),
                shared.home
            )
        );
    }

    return boundedNotes(notes);
}
