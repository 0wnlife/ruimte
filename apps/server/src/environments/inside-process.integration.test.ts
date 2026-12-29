import { afterAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor, waitForAsync } from '../sessions/test-helpers.ts';
import { bootArgs, stdinLine } from './boot.ts';
import { insideProcess, type InsideProcess } from './inside-process.ts';

// The boot script and the stop script are what every environment runs, so a real `sh` runs both, with this machine as the inside.
const folder = await mkdtemp(join(tmpdir(), 'ruimte-inside-process-'));
const started: ChildProcess[] = [];

afterAll(async () => {
    for (const child of started) {
        child.kill('SIGKILL');
    }
    await rm(folder, { recursive: true, force: true });
});

async function run(argv: readonly string[]): Promise<string> {
    const child = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' });

    return await new Response(child.stdout).text();
}

/* Starts `argv` as an exec does: at the head of a session of its own unless `detached` is false. */
function start(inside: InsideProcess, argv: string[], detached = true): ChildProcess {
    const [command, ...args] = bootArgs('stdin', inside.pidFile, folder, { kind: 'argv', argv });
    const child = spawn(command!, args, { detached, stdio: ['pipe', 'pipe', 'inherit'] });

    started.push(child);
    child.stdin!.write(stdinLine({}));

    return child;
}

/* The first line a process prints, which it does once its traps are set. */
async function firstLine(child: ChildProcess): Promise<string> {
    const [chunk] = (await once(child.stdout!, 'data')) as [Buffer];

    return chunk.toString().trim();
}

const there = (path: string): Promise<boolean> =>
    stat(path).then(
        () => true,
        () => false
    );

function runs(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

describe.skipIf(process.platform === 'win32')('a process inside', () => {
    test('that ignores a TERM is killed after its grace, and its pid file goes', async () => {
        const inside = insideProcess('stubborn', run);
        const child = start(inside, ['sh', '-c', 'trap "" TERM HUP; echo up; while :; do sleep 1; done']);
        await firstLine(child);

        expect(await inside.stop({ graceMs: 200 })).toBe('gone');
        expect(runs(child.pid!)).toBe(false);
        expect(await there(inside.pidFile)).toBe(false);
    });

    // Without /proc a stop reaches the process group alone. An environment runs Linux, so only this machine as the inside can lack it.
    test.skipIf(!existsSync('/proc/self/stat'))('takes what it started along, also a job in a process group of its own', async () => {
        const inside = insideProcess('job', run);
        const child = start(inside, ['bash', '-c', 'set -m; sleep 300 & echo $!; wait']);
        const job = Number(await firstLine(child));
        expect(runs(job)).toBe(true);

        expect(await inside.stop({ graceMs: 2000 })).toBe('gone');
        // It is orphaned, so whoever adopts it reaps it.
        await waitFor(() => !runs(job), 'the job to end');
    });

    test('that leads no session or group is signaled alone', async () => {
        const inside = insideProcess('alone', run);
        const child = start(inside, ['sleep', '300'], false);
        await waitForAsync(async () => (await there(inside.pidFile)) && (await readFile(inside.pidFile, 'utf8')) !== '', 'the process to note itself');

        expect((await readFile(inside.pidFile, 'utf8')).split(' ')[1]).toBe('pid');
        expect(await inside.stop({ graceMs: 2000 })).toBe('gone');
        await waitFor(() => !runs(child.pid!), 'the process to end');
    });

    test('is stopped when only its exec client ended, as on a lost connection', async () => {
        const inside = insideProcess('lost', run);
        const child = start(inside, ['sh', '-c', 'echo up; exec sleep 300']);
        await firstLine(child);

        expect(await inside.ended()).toBe('gone');
        await waitFor(() => !runs(child.pid!), 'the process to end');
    });

    test('that ended by itself leaves its background work and takes its files along', async () => {
        const leftover = join(folder, 'variables');
        await writeFile(leftover, 'secret');
        const inside = insideProcess('done', run, [leftover]);
        const child = start(inside, ['sh', '-c', 'sleep 300 >/dev/null 2>&1 & echo $!']);
        const background = Number(await firstLine(child));
        await waitFor(() => child.exitCode !== null, 'the process to end');

        expect(await inside.ended()).toBe('gone');
        expect(runs(background)).toBe(true);
        expect(await there(leftover)).toBe(false);
        expect(await there(inside.pidFile)).toBe(false);
        process.kill(background, 'SIGKILL');
    });

    test('whose pid went to another process is never signaled', async () => {
        const inside = insideProcess('reused', run);
        const other = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
        started.push(other);
        await writeFile(inside.pidFile, `${other.pid} session 1\n`);

        expect(await inside.stop({ graceMs: 200 })).toBe('gone');
        expect(runs(other.pid!)).toBe(true);
        expect(await there(inside.pidFile)).toBe(false);
    });

    test('is found by a stop that came before it noted itself', async () => {
        const inside = insideProcess('early', run);
        const stopping = inside.stop({ graceMs: 2000 });
        const child = start(inside, ['sleep', '300']);

        expect(await stopping).toBe('gone');
        await waitFor(() => !runs(child.pid!), 'the process to end');
    });

    test('gets one signal and nothing after it', async () => {
        const inside = insideProcess('signal', run);
        const child = start(inside, ['sh', '-c', 'trap "echo caught" INT; echo up; while :; do sleep 0.1; done']);
        await firstLine(child);
        inside.signal('INT');

        expect(await firstLine(child)).toBe('caught');
        expect(runs(child.pid!)).toBe(true);
        await inside.stop({ graceMs: 0 });
    });
});
