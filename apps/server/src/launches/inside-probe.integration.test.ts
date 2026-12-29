import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { probeInside } from './inside-probe.ts';

let folder: string;
/* Runs what the guest would, on this machine, so the script meets a real shell and runtime. */
const fs = new FakeProjectFs({
    spawn: async (argv, { cwd }) => {
        const child = Bun.spawn([...argv], { cwd, stdout: 'ignore', stderr: 'pipe' });

        return { code: await child.exited, stdout: new Uint8Array(), stderr: await new Response(child.stderr).text() };
    }
});

beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ruimte-inside-probe-'));
    // The fake refuses to run in a folder it does not hold.
    fs.seed({ [join(folder, 'README.md')]: '' });
});

afterAll(async () => {
    await rm(folder, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('the probe of a service inside', () => {
    test('says whether a port answers', async () => {
        const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } });
        const { port } = server;

        expect(await probeInside(fs, folder, 'localhost', port)).toBe(true);
        server.stop(true);
        expect(await probeInside(fs, folder, 'localhost', port)).toBe(false);
    });

    test('never reads the host of a project file as an option of the runtime', async () => {
        const mark = join(folder, 'ran');

        expect(await probeInside(fs, folder, `--eval=require("fs").writeFileSync(${JSON.stringify(mark)},"")`, 1)).toBe(false);
        expect(existsSync(mark)).toBe(false);
    });
});
