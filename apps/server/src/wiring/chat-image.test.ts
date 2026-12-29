import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { MachineHome } from '../disk/machine-home.ts';
import { projectOverlays } from '../projects/overlays.ts';
import { projectLinks } from '../projects/project-file-test-helpers.ts';
import { ProjectStore } from '../projects/project-store.ts';
import { FakeInstance } from '../testing/fake-instance.ts';
import { chatImageDeps } from './area-deps.ts';

const IMAGE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII=', 'base64');
const PLACE = { environment: 'ext/box', instance: 'one' };
const FOLDER = '/workspaces/app';

let root: string;
let store: ProjectStore;

afterEach(async () => {
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

test('an image of a chat in a project inside an environment is saved there, and refused with the reason while it is not ready', async () => {
    root = await mkdtemp(join(tmpdir(), 'ruimte-chat-image-'));
    const home = join(root, 'home');
    const source = join(root, 'attachment.png');
    await writeFile(source, IMAGE);
    const instance = new FakeInstance(PLACE);
    instance.inside.seed({ [`${FOLDER}/assets/readme.md`]: '' });
    store = new ProjectStore(home, projectLinks(), projectOverlays(home), new FakeWatch());
    store.useFiles(instance);
    const { summary, document } = await store.openProject({ folder: FOLDER, location: { ...PLACE, title: 'Box' } });
    await store.save(summary.projectId, document.rev, {
        name: 'App',
        color: '#123456',
        views: [{ kind: 'chat', id: 'chat', name: 'Chat', node: { provider: 'claude' } }]
    });
    store.hold('person', summary.projectId, { startsLaunches: false });

    const attachment = { id: 'image', name: 'rabbit.png', mime: 'image/png', size: IMAGE.length, path: source };
    const { images } = chatImageDeps({
        projects: { store },
        agents: { chatManager: { findAttachment: async () => attachment } },
        machine: { machineHome: new MachineHome(home) }
    } as unknown as Parameters<typeof chatImageDeps>[0]);
    const payload = { chatId: 'chat', attachmentId: 'image', path: 'assets/rabbit.png' };

    expect(await images.target(payload, 'person')).toMatchObject({ folder: FOLDER, exists: false });
    expect(await images.save(payload, 'person')).toMatchObject({ path: `${FOLDER}/assets/rabbit.png`, size: IMAGE.length });
    expect(instance.inside.exists(`${FOLDER}/assets/rabbit.png`)).toBe(true);
    await expect(images.target(payload, 'someone')).rejects.toMatchObject({ code: 'outside-project' });

    instance.stop();
    await expect(images.target(payload, 'person')).rejects.toMatchObject({ code: 'environment-not-ready' });
});
