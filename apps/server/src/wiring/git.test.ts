import { expect, test } from 'bun:test';
import { projectKey, type PlaceKey } from '../disk/place-key.ts';
import { gitExecutorOn, MACHINE_GIT, onGit } from '../git/executor.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { foreignWork } from './git.ts';

test('work from other machines is known and written down by the place git runs in, since a path elsewhere is another folder', async () => {
    const one = projectKey('one');
    const marked: unknown[] = [];
    const work = foreignWork({
        peerBranches: (place) => (place === one ? ['sent-inside'] : ['sent']),
        worktreeFolders: () => [
            { place: null, path: '/work/sent' },
            { place: one, path: '/work/inside' }
        ],
        untrustFolder: async (...folder) => void marked.push(folder)
    });
    const inside = (id: PlaceKey) => gitExecutorOn(new FakeProjectFs({ place: { kind: 'environment', id, life: 1 } }));

    expect(onGit(MACHINE_GIT, () => [work.branches(), work.folders()])).toEqual([['sent'], ['/work/sent']]);
    expect(onGit(inside(one), () => [work.branches(), work.folders()])).toEqual([['sent-inside'], ['/work/inside']]);
    expect(onGit(inside(projectKey('two')), () => work.folders())).toEqual([]);

    await onGit(MACHINE_GIT, () => work.untrust('/work/cut', 'cut'));
    await onGit(inside(one), () => work.untrust('/work/cut', 'cut'));
    expect(marked).toEqual([
        ['/work/cut', 'cut', null],
        ['/work/cut', 'cut', one]
    ]);
});
