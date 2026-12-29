import { expect, test } from 'bun:test';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { insideSkills } from './inside-skills.ts';

const FOLDER = '/workspaces/app';

class CountingFs extends FakeProjectFs {
    looked = 0;

    override stat(path: string): ReturnType<FakeProjectFs['stat']> {
        this.looked += path.endsWith('SKILL.md') ? 1 : 0;

        return super.stat(path);
    }
}

test('a skills folder with very many entries costs a bounded number of calls inside', async () => {
    const files = Object.fromEntries(Array.from({ length: 1_500 }, (_, i) => [`${FOLDER}/.claude/skills/skill-${i}/SKILL.md`, '---\nname: x\n---\n']));
    const fs = new CountingFs({ place: placeInside({ environment: 'ext/containers', instance: 'box' }) }).seed(files);

    await insideSkills(fs, 'claude', FOLDER);

    expect(fs.looked).toBe(1_000);
});
