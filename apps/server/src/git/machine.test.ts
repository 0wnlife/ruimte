import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as machine from './machine.ts';

const SOURCE = join(import.meta.dir, '..');

test('only the git requests call git in a place of their own; everyone else asks for the machine', async () => {
    const files = (await readdir(SOURCE, { recursive: true })).map((name) => name.replaceAll('\\', '/'));
    const others = files.filter((name) => name.endsWith('.ts') && !name.startsWith('git/') && name !== 'handlers/git.ts');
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
