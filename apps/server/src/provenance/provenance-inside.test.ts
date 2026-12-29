import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent } from '@adecore/agents/host';
import type { ChatToolItem } from '@ruimte/contracts';
import { gitExecutorOn } from '../git/executor.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { ProvenanceService, type ProvenanceChat } from './provenance-service.ts';

const FOLDER = '/workspaces/app';
const FILE = `${FOLDER}/score.ts`;
const homes: string[] = [];

afterEach(async () => {
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

function chatIn(cwd: string): ProvenanceChat {
    return {
        provider: 'claude',
        cwd,
        checkpointOf: () => undefined,
        headsOf: () => undefined,
        turnNumberOf: () => 1,
        promptOf: () => 'Write the score'
    };
}

function writeItem(path: string, content: string): ChatToolItem {
    return {
        id: 'tool-1',
        createdAt: 1,
        turnId: 'turn-1',
        kind: 'tool',
        toolUseId: 'tool-1',
        name: 'Write',
        input: { file_path: path, content },
        output: null,
        state: 'done',
        parentToolUseId: null
    };
}

async function serviceOn(fsOf: (projectId: string) => FakeProjectFs): Promise<ProvenanceService> {
    const home = await mkdtemp(join(tmpdir(), 'provenance-inside-'));
    homes.push(home);
    return new ProvenanceService({
        home,
        locate: () => ({ projectId: 'p1', folder: FOLDER }),
        folderOf: (projectId) => (projectId === 'p1' ? FOLDER : null),
        projectIds: () => ['p1'],
        holders: () => ['client-1'],
        chat: () => chatIn(FOLDER),
        // The machine's own answer must never be asked for a project inside.
        repositoryOf: () => Promise.reject(new Error('asked the machine')),
        gitOf: (projectId) => gitExecutorOn(fsOf(projectId)),
        now: () => 1_800_000_000_000
    });
}

describe('provenance of a project inside an environment', () => {
    test('reads the file and asks git through the project’s files, never the machine', async () => {
        const fs = new FakeProjectFs({
            place: placeInside({ environment: 'dev', instance: 'box' }),
            spawn: () => ({ code: 128, stdout: new Uint8Array(), stderr: 'not a repository' })
        }).seed({
            [FILE]: 'one\ntwo\n'
        });
        const service = await serviceOn(() => fs);

        service.consume({ event: 'chat.event', payload: { chatId: 'chat-a', event: { type: 'item', item: writeItem(FILE, 'one\ntwo\n') } } } as AgentEvent);
        await service.idle();
        const read = await service.read('p1', FILE);

        expect(read.lines).toBe(2);
        expect(read.runs).toHaveLength(1);
        expect(read.runs[0]).toMatchObject({ start: 1, end: 2, via: 'tool', chatId: 'chat-a' });
        expect(
            fs.ran.some(({ argv, options }) => argv[0] === 'git' && argv.slice(-2).join(' ') === 'rev-parse --show-toplevel' && options.cwd === FOLDER)
        ).toBe(true);
    });

    test('a relative write lands under the chat’s cwd inside, in POSIX', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'dev', instance: 'box' }) }).seed({ [FILE]: 'a\n' });
        const service = await serviceOn(() => fs);

        service.consume({ event: 'chat.event', payload: { chatId: 'chat-a', event: { type: 'item', item: writeItem('score.ts', 'a\n') } } } as AgentEvent);
        await service.idle();

        expect((await service.read('p1', FILE)).runs).toHaveLength(1);
    });

    test('a path outside the project is refused before anything is read', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'dev', instance: 'box' }) }).seed({ '/etc/passwd': 'root' });
        const service = await serviceOn(() => fs);

        expect(service.read('p1', '/etc/passwd')).rejects.toThrow('is not in project p1');
    });

    test('an environment that is not ready refuses the read and notes nothing', async () => {
        const service = await serviceOn(() => {
            throw new Error('The environment is stopped');
        });

        service.consume({ event: 'chat.event', payload: { chatId: 'chat-a', event: { type: 'item', item: writeItem(FILE, 'a\n') } } } as AgentEvent);
        await service.idle();

        expect(service.read('p1', FILE)).rejects.toThrow('The environment is stopped');
    });
});
