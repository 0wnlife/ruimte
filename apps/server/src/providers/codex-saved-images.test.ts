import { expect, test } from 'bun:test';
import type { BackendEvent, BackendLaunch } from '@adecore/agents/chat';
import { fakeCodex, inProcess } from '@adecore/agents/testing';
import { BackendEventLog } from '../chat/chat-test-helpers.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { MACHINE_PLACES } from './chat-places.ts';
import { createProviders } from './table.ts';

const newHome = tempHomes('ruimte-codex-images-');

/* What a Codex chat shows for an image Codex saved in its own home folder, instead of sending it. */
async function savedImage(inside: boolean): Promise<BackendEvent[]> {
    const { providers } = createProviders({ places: { ...MACHINE_PLACES, startedInside: () => inside } });
    const log = new BackendEventLog();
    const launch: BackendLaunch = {
        command: ['codex'],
        cwd: await newHome(),
        env: {},
        selection: { model: 'fake-model', options: {} },
        modelName: 'Fake',
        runtimeMode: 'full-access',
        resume: null,
        generation: 1,
        instructions: null,
        resumeNote: null,
        spawn: inProcess(fakeCodex).spawn,
        saveGeneratedImage: async (_ref, upload) => ({ id: 'image', name: upload.name, mime: upload.mime, size: 1, path: '/images/image' })
    };
    const backend = providers.find((provider) => provider.kind === 'codex')!.createBackend(launch, { onEvent: log.onEvent });

    try {
        await backend.start();
        backend.sendTurn({ text: 'image:fileid', preamble: null, attachments: [], mentions: [], skills: [] });
        await log.until((event) => event.type === 'turn.done');
    } finally {
        await backend.dispose();
    }

    return log.events;
}

test('an image Codex saved here is shown', async () => {
    expect(await savedImage(false)).toContainEqual(expect.objectContaining({ type: 'tool.done', state: 'done' }));
});

test('a file Codex names from inside an environment is not read here', async () => {
    const events = await savedImage(true);

    expect(events).not.toContainEqual(expect.objectContaining({ type: 'tool.done', state: 'done' }));
    expect(JSON.stringify(events)).toContain('so it is not read');
});
