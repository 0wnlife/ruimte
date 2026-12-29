import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as machine from './machine.ts';

const SOURCE = join(import.meta.dir, '..');

/* What runs git in the place of the folder it was asked about. A file is added here only once every caller of its git sets one. */
const IN_PLACE = new Set([
    'handlers/git.ts',
    'hosts/providers/github/github-provider.ts',
    'fs/inside-files.ts',
    'fs/inside-search.ts',
    'environments/mounted-fs.test.ts'
]);

test('only what runs in the place of a folder calls git without asking where that is', async () => {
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
