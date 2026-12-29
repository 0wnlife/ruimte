import { afterAll, expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectFsError } from './fs-error.ts';
import { hostFs } from './host-fs.ts';

const folder = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-host-fs-')));

afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
});

const codeOf = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
        () => null,
        (error: ProjectFsError) => error.code
    );

test('runs a program on the machine and hands back its output', async () => {
    const result = await hostFs.spawn(['git', '--version'], { cwd: folder, timeoutMs: null });

    expect(result.code).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toStartWith('git version');
    expect(await codeOf(hostFs.spawn(['ruimte-no-such-program'], { cwd: folder, timeoutMs: null }))).toBe('not-started');
    expect(await codeOf(hostFs.spawn(['git', '--version'], { cwd: join(folder, 'gone'), timeoutMs: null }))).toBe('not-started');
});

test.skipIf(process.platform === 'win32')('feeds stdin, keeps stderr, and stops a program past its time or its output', async () => {
    const piped = await hostFs.spawn(['sh', '-c', 'cat; echo oops >&2; exit 3'], { cwd: folder, stdin: 'in', timeoutMs: null });

    expect({ ...piped, stdout: new TextDecoder().decode(piped.stdout) }).toEqual({ code: 3, stdout: 'in', stderr: 'oops\n' });
    expect(await codeOf(hostFs.spawn(['sh', '-c', 'sleep 5'], { cwd: folder, timeoutMs: 200 }))).toBe('timeout');
    expect(await codeOf(hostFs.spawn(['sh', '-c', 'yes'], { cwd: folder, timeoutMs: null, maxBytes: 1000 }))).toBe('too-large');
});

test.skipIf(process.platform === 'win32')('a cancel ends what the program started, by force when it does not listen', async () => {
    const controller = new AbortController();
    const chunks: string[] = [];
    const run = hostFs.run(['sh', '-c', 'trap "" TERM; sleep 60 & echo $!; wait; wait'], {
        cwd: folder,
        timeoutMs: null,
        signal: controller.signal,
        killAfterMs: 100,
        stdout: { maxBytes: null, past: 'stop' },
        stderr: { maxBytes: null, past: 'stop' },
        onOutput: (chunk) => {
            chunks.push(new TextDecoder().decode(chunk));
            controller.abort();
        }
    });

    expect((await run).code).toBe(137);

    // Its pipes close a moment before the system takes the process away.
    const isGone = (): boolean => {
        try {
            return !process.kill(Number(chunks.join('')), 0);
        } catch {
            return true;
        }
    };

    for (let i = 0; i < 100 && !isGone(); i++) {
        await Bun.sleep(20);
    }
    expect(isGone()).toBe(true);
});

test.skipIf(process.platform === 'win32')('ends again what outlived the program, and never a process that has its pid now', async () => {
    let terminate = (): void => undefined;
    const pids = Promise.withResolvers<number[]>();
    // The program ends at once, and what it started keeps its group and its pipes.
    const run = hostFs.run(['sh', '-c', 'sleep 60 & echo $$ $!'], {
        cwd: folder,
        timeoutMs: null,
        signal: new AbortController().signal,
        killAfterMs: null,
        stdout: { maxBytes: null, past: 'stop' },
        stderr: { maxBytes: null, past: 'stop' },
        onOutput: (chunk) => pids.resolve(new TextDecoder().decode(chunk).trim().split(' ').map(Number)),
        onStart: (again) => {
            terminate = again;
        }
    });
    const [program] = await pids.promise;
    const kill = spyOn(process, 'kill').mockReturnValue(true);

    try {
        // Until the exit is heard the group is the program's own; from then on its pid reads as another process.
        do {
            await Bun.sleep(5);
            kill.mockClear();
            terminate();
        } while (kill.mock.calls.some(([pid]) => pid < 0));
        expect(kill.mock.calls).toEqual([[program!, 0]]);
    } finally {
        kill.mockRestore();
    }

    terminate();
    expect((await run).code).toBe(0);

    const late = spyOn(process, 'kill').mockReturnValue(true);

    try {
        terminate();
        expect(late).not.toHaveBeenCalled();
    } finally {
        late.mockRestore();
    }
});

test.skipIf(process.platform === 'win32')('a pipe among the files is refused instead of waited on', async () => {
    const pipe = join(folder, 'pipe');

    await hostFs.spawn(['mkfifo', pipe], { cwd: folder, timeoutMs: null });

    expect((await hostFs.lstat(pipe)).kind).toBe('other');
    expect(await codeOf(hostFs.read(pipe))).toBe('failed');
});

// The superuser reads every folder, whatever its bits say.
test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a folder nobody may read is an error, and never reads as empty', async () => {
    const closed = join(folder, 'shut', 'closed');

    await mkdir(closed, { recursive: true });
    await chmod(closed, 0o000);

    try {
        expect(await codeOf(hostFs.names(closed))).toBe('denied');
        expect(await codeOf(hostFs.list(closed))).toBe('denied');
        // Deeper in a listing it takes nothing away from the rest, which then says it is not all.
        expect(await hostFs.list(join(folder, 'shut'), { depth: 2 })).toMatchObject({ entries: [{ path: closed }], truncated: true });
    } finally {
        await chmod(closed, 0o700);
    }
});

test('a watch tells what changed', async () => {
    const seen: string[] = [];
    const unwatch = hostFs.watch(
        folder,
        { recursive: false },
        {
            onChange: (burst) => seen.push(...(burst.kind === 'paths' ? burst.changes.map(({ path }) => path) : [])),
            onEnd: () => undefined
        }
    );

    await writeFile(join(folder, 'changed.txt'), 'x');
    const deadline = Date.now() + 5_000;

    while (!seen.includes(join(folder, 'changed.txt')) && Date.now() < deadline) {
        await Bun.sleep(25);
    }
    unwatch();

    expect(seen).toContain(join(folder, 'changed.txt'));
});
