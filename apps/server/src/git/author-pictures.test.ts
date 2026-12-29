import { describe, expect } from 'bun:test';
import { placeInside } from '../testing/fake-instance.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { test } from '../testing/machine-test.ts';
import { AuthorPictures, githubSlugOf, readAuthors } from './author-pictures.ts';
import { gitExecutorOn, onGit } from './executor.ts';
import type { GhRunner } from './github.ts';

function fake(answer: { code?: number; stdout?: string; stderr?: string }): { run: GhRunner; calls: string[][] } {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
        calls.push(args);
        return { code: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
    };
    return { run, calls };
}

describe('readAuthors', () => {
    test('links each address to the account GitHub gave its commits, once and in lowercase', async () => {
        const { run } = fake({
            stdout: JSON.stringify([
                { email: 'Ada@Example.com', id: 7 },
                { email: 'ada@example.com', id: 7 },
                { email: 'grace@example.com', id: 9 }
            ])
        });

        expect(await readAuthors(run, '/work')).toEqual([
            { email: 'ada@example.com', id: 7 },
            { email: 'grace@example.com', id: 9 }
        ]);
    });

    test('skips an entry without a usable address or id', async () => {
        const { run } = fake({ stdout: JSON.stringify([{ email: '', id: 7 }, { email: 'ada@example.com', id: 'x' }, { id: 3 }]) });

        expect(await readAuthors(run, '/work')).toEqual([]);
    });
});

describe('AuthorPictures', () => {
    test('asks gh once an hour per folder', async () => {
        let now = 0;
        const { run, calls } = fake({ stdout: JSON.stringify([{ email: 'ada@example.com', id: 7 }]) });
        const pictures = new AuthorPictures(run, () => now);

        await pictures.authorsOf('/work');
        now = 59 * 60_000;
        await pictures.authorsOf('/work');
        expect(calls).toHaveLength(1);

        now = 60 * 60_000;
        expect(await pictures.authorsOf('/work')).toEqual([{ email: 'ada@example.com', id: 7 }]);
        expect(calls).toHaveLength(2);
    });

    test('answers none for a folder gh cannot place on GitHub', async () => {
        const { run } = fake({ code: 1, stderr: 'none of the git remotes configured for this repository point to a known GitHub host' });

        expect(await new AuthorPictures(run, () => 0).authorsOf('/work')).toEqual([]);
    });
});

describe('githubSlugOf', () => {
    test('reads owner and repository from every spelling of a GitHub remote', () => {
        expect(githubSlugOf('https://github.com/basmilius/ruimte.git')).toBe('basmilius/ruimte');
        expect(githubSlugOf('git@github.com:basmilius/ruimte.git')).toBe('basmilius/ruimte');
        expect(githubSlugOf('ssh://git@github.com/basmilius/ruimte')).toBe('basmilius/ruimte');
        expect(githubSlugOf('https://token@github.com/basmilius/ruimte/')).toBe('basmilius/ruimte');
    });

    test('names nothing on another host or with a part that could steer the path', () => {
        expect(githubSlugOf('https://gitlab.com/a/b.git')).toBeNull();
        expect(githubSlugOf('https://github.com/a/..')).toBeNull();
        expect(githubSlugOf('https://github.com/a/b/c')).toBeNull();
    });
});

describe('the authors of a checkout inside an environment', () => {
    const inside = (origin: string | null) =>
        gitExecutorOn(
            new FakeProjectFs({
                place: placeInside({ environment: 'dev', instance: 'box' }),
                spawn: () =>
                    origin === null
                        ? { code: 2, stdout: new Uint8Array(), stderr: '' }
                        : { code: 0, stdout: new TextEncoder().encode(`${origin}\n`), stderr: '' }
            }).seed({ '/workspaces/app/.git/HEAD': 'ref: refs/heads/main' })
        );

    test('ask gh on the machine for the repository origin names inside, never in the path inside', async () => {
        const cwds: string[] = [];
        const calls: string[][] = [];
        const noting: GhRunner = async (args, cwd) => {
            calls.push(args);
            cwds.push(cwd);
            return { code: 0, stdout: JSON.stringify([{ email: 'ada@example.com', id: 7 }]), stderr: '' };
        };

        const authors = await onGit(inside('git@github.com:basmilius/ruimte.git'), () => readAuthors(noting, '/workspaces/app'));

        expect(authors).toEqual([{ email: 'ada@example.com', id: 7 }]);
        expect(calls[0]).toContain('repos/basmilius/ruimte/commits?per_page=100');
        expect(cwds).not.toContain('/workspaces/app');
    });

    test('have none without a GitHub origin, and gh is never asked', async () => {
        const { run, calls } = fake({ stdout: '[]' });

        expect(await onGit(inside(null), () => readAuthors(run, '/workspaces/app'))).toEqual([]);
        expect(await onGit(inside('https://gitlab.com/a/b.git'), () => readAuthors(run, '/workspaces/app'))).toEqual([]);
        expect(calls).toEqual([]);
    });
});
