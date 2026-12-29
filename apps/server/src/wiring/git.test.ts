import { expect, test } from 'bun:test';
import { projectKey } from '../disk/place-key.ts';
import { gitExecutorOn, MACHINE_GIT, onGit } from '../git/executor.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { foreignWork } from './git.ts';

test('work from other machines is known by paths of the machine, never for the same path inside an environment', () => {
    const work = foreignWork({ peerBranches: () => ['sent'], worktreeFolders: () => ['/work/sent'], untrustFolder: async () => undefined });
    const inside = gitExecutorOn(new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }));

    expect(onGit(MACHINE_GIT, () => [work.branches(), work.folders()])).toEqual([['sent'], ['/work/sent']]);
    expect(onGit(inside, () => [work.branches(), work.folders()])).toEqual([[], []]);
});

test('a worktree cut from the work of another machine is written down on the machine and refused inside an environment', async () => {
    const marked: unknown[] = [];
    const work = foreignWork({ peerBranches: () => [], worktreeFolders: () => [], untrustFolder: async (...folder) => void marked.push(folder) });
    const inside = gitExecutorOn(new FakeProjectFs({ place: { kind: 'environment', id: projectKey('one'), life: 1 } }));

    await onGit(MACHINE_GIT, () => work.untrust('/work/cut', 'cut'));
    await expect(onGit(inside, () => work.untrust('/work/other', 'other'))).rejects.toThrow('from work of another machine');
    expect(marked).toEqual([['/work/cut', 'cut']]);
});
