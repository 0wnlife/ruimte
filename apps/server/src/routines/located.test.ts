import { describe, expect, test } from 'bun:test';
import { FakeWatch } from '@adecore/agents/testing';
import { approvalPlace } from '../sessions/command-approvals.ts';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { runCommandInside } from './command-run.ts';
import { insideSkills } from './inside-skills.ts';
import { RoutineError, RoutineStore } from './routine-store.ts';

const FOLDER = '/workspaces/app';
const PLACE = approvalPlace(FOLDER, { environment: 'ext/containers/box', instance: 'box' });

describe('the routines of a project inside an environment', () => {
    test('are read through its file system and approved under the instance and the path inside', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/containers', instance: 'box' }) }).seed({
            [`${FOLDER}/.ruimte/routines.json`]: JSON.stringify({ version: 1, routines: [] })
        });
        const store = new RoutineStore({
            folderOf: () => FOLDER,
            placeOf: () => ({ fs, approvals: PLACE }),
            seams: new FakeWatch()
        });

        const document = await store.read('p1');

        expect(document.folder).toBe(FOLDER);
        expect(document.approvals).toBe(PLACE);
        store.closeAll();
    });

    test('are refused with the reason while the instance is not ready', async () => {
        const store = new RoutineStore({
            folderOf: () => FOLDER,
            placeOf: () => {
                throw new RoutineError('environment-not-ready', 'Box is not ready');
            },
            seams: new FakeWatch()
        });

        await expect(store.read('p1')).rejects.toMatchObject({ code: 'environment-not-ready' });
    });

    test('run a command in a login shell inside, in the path there, with what it printed', async () => {
        const fs = new FakeProjectFs({
            place: placeInside({ environment: 'ext/containers', instance: 'box' }),
            spawn: () => ({ code: 3, stdout: new TextEncoder().encode('out\n'), stderr: 'err\n' })
        }).seed({ [`${FOLDER}/README.md`]: '' });

        const result = await runCommandInside(fs, FOLDER, 'make report', 1024);

        expect(result.exitCode).toBe(3);
        expect(new TextDecoder().decode(result.output)).toBe('out\nerr\n');
        expect(fs.ran.map((run) => [run.argv, run.options.cwd])).toEqual([[['sh', '-lc', 'make report'], FOLDER]]);
    });

    test('run a command inside with no clock, keeping what it printed to the cap as on the machine', async () => {
        const fs = new FakeProjectFs({
            place: placeInside({ environment: 'ext/containers', instance: 'box' }),
            spawn: () => ({ code: 0, stdout: new TextEncoder().encode('0123456789'), stderr: 'tail' })
        }).seed({ [`${FOLDER}/README.md`]: '' });

        const result = await runCommandInside(fs, FOLDER, 'make report', 4);

        expect(new TextDecoder().decode(result.output)).toBe('0123\n[Output cut at 4 bytes]\n');
        expect(fs.ran[0]!.options).toMatchObject({ cwd: FOLDER, timeoutMs: null });
    });
});

describe('the skills of a project inside an environment', () => {
    test('are read there from its folder up to its repository, nearest first, never on the machine', async () => {
        const fs = new FakeProjectFs({ place: placeInside({ environment: 'ext/containers', instance: 'box' }) }).seed({
            '/workspaces/repo/.git/HEAD': 'ref: refs/heads/main',
            '/workspaces/repo/.claude/skills/deploy/SKILL.md': '---\nname: deploy\ndescription: From the repository\n---\n',
            '/workspaces/repo/web/.claude/skills/deploy/SKILL.md': '---\nname: deploy\ndescription: >-\n  From the\n  project\n---\n',
            '/workspaces/repo/web/.claude/skills/lint/SKILL.md': 'no front matter',
            '/workspaces/repo/web/.claude/skills/empty/README.md': '',
            '/workspaces/.claude/skills/above/SKILL.md': '---\nname: above\n---\n',
            '/workspaces/repo/web/.agents/skills/group/review/SKILL.md': '---\nname: review\n---\n'
        });

        expect(await insideSkills(fs, 'claude', '/workspaces/repo/web')).toEqual([
            { name: 'deploy', description: 'From the project', source: 'project' },
            { name: 'lint', description: '', source: 'project' }
        ]);
        expect((await insideSkills(fs, 'codex', '/workspaces/repo/web')).map((skill) => skill.name)).toEqual(['review']);
    });
});
