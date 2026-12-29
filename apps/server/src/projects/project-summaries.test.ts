import { describe, expect, test } from 'bun:test';
import { insideWorktreeRoot, type ProjectFsSource, type WorktreeRootOf } from '../environments/location.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import type { RegistryEntry } from './project-registry.ts';
import { ProjectSummaries } from './project-summaries.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';

const ENTRY: RegistryEntry = {
    projectId: 'p',
    name: 'app',
    color: 'blue',
    folder: '/workspaces/app',
    lastOpenedAt: 0,
    location: { environment: 'ext/box', instance: 'one', title: 'Box' }
};

/* The files of one instance, ready or not, as the environments hand them out. */
function source(fs: FakeProjectFs, ready: { now: boolean }, worktreeRootOf: WorktreeRootOf = (_place, path) => insideWorktreeRoot(path)): ProjectFsSource {
    return {
        fsAt: () => fs,
        admit: async () => undefined,
        readyAt: () => ready.now,
        prepareAt: () => undefined,
        onReadyChange: () => () => undefined,
        worktreeRootOf
    };
}

describe('the location of a project inside an environment', () => {
    test('names the worktree root the machine decided for its instance and folder, the home fallback included', async () => {
        const asked: string[] = [];
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/box', instance: 'one' }) });
        const summaries = new ProjectSummaries('/scratch');
        summaries.useFiles(
            source(fs, { now: false }, (place, path) => {
                asked.push(`${place}:${path}`);
                return '/home/node/worktree/app';
            })
        );

        expect((await summaries.summarize(ENTRY)).location).toEqual({
            environment: 'ext/box',
            instance: 'one',
            title: 'Box',
            worktreeRoots: ['/home/node/worktree/app']
        });
        expect(asked).toEqual(['inside:ext/box/one:/workspaces/app']);
        expect(fs.ran).toEqual([]);
    });

    test('names the root of its repository too once the instance is ready, since git makes the worktrees of a subfolder there', async () => {
        const fs = new FakeProjectFs({
            place: placeInside({ environment: 'ext/box', instance: 'one' }),
            spawn: () => ({ code: 0, stdout: new TextEncoder().encode('/workspaces/repo\n'), stderr: '' })
        }).seed({ '/workspaces/repo/web/a.ts': '' });
        const summaries = new ProjectSummaries('/scratch');
        summaries.useFiles(source(fs, { now: true }));

        expect((await summaries.summarize({ ...ENTRY, folder: '/workspaces/repo/web' })).location?.worktreeRoots).toEqual([
            '/workspaces/repo/worktree/web',
            '/workspaces/worktree/repo'
        ]);
    });
});

describe('the icon of a project inside an environment', () => {
    test('is found and served from its files there, the dark one when asked', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/box', instance: 'one' }) }).seed({
            '/workspaces/app/.ruimte/project.json': '{}',
            '/workspaces/app/.ruimte/icon.png': PNG,
            '/workspaces/app/.ruimte/icon_dark.svg': SVG
        });
        const summaries = new ProjectSummaries('/scratch');
        summaries.useFiles(source(fs, { now: true }));

        expect((await summaries.summarize(ENTRY)).icon).toMatchObject({ kind: 'image', value: '.ruimte/icon.png' });
        expect(await summaries.iconImage(ENTRY, 'light')).toEqual({ mime: 'image/png', bytes: PNG });
        // A path inside is never handed out as a path on the machine.
        expect(await summaries.iconFile(ENTRY, 'light')).toBeNull();
    });

    test('keeps to the size cap and the magic bytes, and is nothing while the instance is not ready', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/box', instance: 'one' }) }).seed({
            '/workspaces/app/.ruimte/project.json': '{}',
            '/workspaces/app/.ruimte/icon.png': 'not a picture',
            '/workspaces/app/favicon.png': new Uint8Array(256 * 1024 + 1).fill(0x89)
        });
        const ready = { now: true };
        const summaries = new ProjectSummaries('/scratch');
        summaries.useFiles(source(fs, ready));

        expect(await summaries.iconImage(ENTRY, 'light')).toBeNull();
        expect((await summaries.summarize(ENTRY)).icon).toMatchObject({ kind: 'initial' });
        fs.seed({ '/workspaces/app/.ruimte/icon.png': PNG });
        summaries.invalidate(ENTRY.folder);
        ready.now = false;
        expect(await summaries.iconImage(ENTRY, 'light')).toBeNull();
        expect((await summaries.summarize(ENTRY)).available).toBe(false);
    });
});
