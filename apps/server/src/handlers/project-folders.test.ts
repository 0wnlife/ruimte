import { expect, test } from 'bun:test';
import { Dispatcher } from '../dispatcher.ts';
import type { AddedFolders } from '../projects/added-folders.ts';
import { projectFoldersArea } from './project-folders.ts';
import { askOnce } from './test-helpers.ts';

test('a project inside an environment gets no folder of the machine, and nothing here is read for it', async () => {
    const dispatcher = new Dispatcher();
    const folders = new Proxy({} as AddedFolders, {
        get: () => {
            throw new Error('The folders of the machine were asked');
        }
    });

    projectFoldersArea({
        folders,
        folderOf: () => {
            throw new Error('The folder was looked up on the machine');
        },
        isInside: () => true,
        changed: () => undefined
    }).handlers?.(dispatcher);

    const client = { id: 'client', access: { reachability: 'loopback', sessionId: null } as const };

    expect(await askOnce(dispatcher, client, 'project.folders', { projectId: 'p' })).toMatchObject({ ok: true, result: { folders: [], suggestions: [] } });
    expect(await askOnce(dispatcher, client, 'project.addFolder', { projectId: 'p', path: '/work/shared' })).toMatchObject({
        ok: false,
        error: { code: 'not-inside' }
    });
});
