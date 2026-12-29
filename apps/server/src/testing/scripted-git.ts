import type { RunOptions, SpawnResult } from '../disk/project-fs.ts';
import { GIT } from '../git/bare-repository.ts';
import type { FakeSpawn } from './fake-project-fs.ts';

type Scripted = SpawnResult | ((args: readonly string[], options: RunOptions) => SpawnResult | Promise<SpawnResult>);

export function answer(stdout = '', code = 0, stderr = ''): SpawnResult {
    return { code, stdout: new TextEncoder().encode(stdout), stderr };
}

/* The arguments of git without what the daemon puts before them. */
export function gitArgs(argv: readonly string[]): readonly string[] {
    return argv.slice(GIT.every((part, index) => argv[index] === part) ? GIT.length : 1);
}

/* A git for a `FakeProjectFs` that answers by the first arguments it was asked with, and fails what it was not told about. */
export function scriptedGit(answers: Record<string, Scripted>): FakeSpawn {
    return (argv, options) => {
        const args = gitArgs(argv);
        const asked = args.join(' ');
        const key = Object.keys(answers)
            .sort((left, right) => right.length - left.length)
            .find((prefix) => asked.startsWith(prefix));

        if (key === undefined) {
            return answer('', 128, `not scripted: ${asked}`);
        }

        const found = answers[key]!;

        return typeof found === 'function' ? found(args, options) : found;
    };
}
