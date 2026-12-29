import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as machine from './machine.ts';

const SOURCE = join(import.meta.dir, '..');

/* What works for a project that may live inside an environment, and so runs git in the place of that project. A file is added here only once every caller of its git sets one. */
const IN_PLACE = new Set([
    'actions/project-ignored-actions.ts',
    'agent-calls/worktree.ts',
    'chat/fork.ts',
    'chat/ui-links.ts',
    'environments/mounted-fs.test.ts',
    'fs/inside-files.ts',
    'fs/inside-search.ts',
    'handlers/git.ts',
    'hosts/providers/github/github-provider.ts',
    'provenance/file-versions.ts',
    'provenance/commit-history.ts',
    'provenance/commit-origins.ts',
    'provenance/provenance-service.ts',
    'wiring/agents.ts',
    'wiring/git.ts'
]);

test('only what runs in the place of a project calls git without naming the machine', async () => {
    const files = (await readdir(SOURCE, { recursive: true })).map((name) => name.replaceAll('\\', '/'));
    const others = files.filter((name) => name.endsWith('.ts') && !name.startsWith('git/') && !IN_PLACE.has(name));
    const placeless: string[] = [];

    for (const file of others) {
        const source = await readFile(join(SOURCE, file), 'utf8');

        for (const [, names = '', module = ''] of source.matchAll(/^import \{([^}]*)\} from '(?:\.\.?\/)+git\/([\w-]+)\.ts';$/gm)) {
            if (module !== 'machine') {
                placeless.push(...names.split(',').flatMap((name) => (name.trim() in machine ? [`${file}: ${name.trim()}`] : [])));
            }
        }
    }

    expect(placeless).toEqual([]);
});
