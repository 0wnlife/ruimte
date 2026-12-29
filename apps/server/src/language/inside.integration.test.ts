import { afterAll, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { pathToFileUri } from '@adecore/lsp';
import { insideOnlyFrom } from '../disk/inside-path.ts';
import { projectKey } from '../disk/place-key.ts';
import { readyFs } from '../disk/project-fs.ts';
import { Environments } from '../environments/environments.ts';
import type { EnvironmentProvider } from '../environments/provider.ts';
import { noWork } from '../environments/test-helpers.ts';
import { LanguageHost } from './host.ts';
import { environmentLanguage } from './inside-exec.ts';
import { nativeProgramFile, nativeStubsOf } from './native.ts';
import { spawnLanguageProcess } from './runtime.ts';
import { eventually } from './test-integration.ts';

/*
 * A language server of a project that is linked to an environment, end to end: a provider whose exec prefix only sets a
 * variable (`env RUIMTE_TEST_INSIDE=box`), so "inside" is this machine too and shows the project's folder where it is, with the real boot script, the
 * real file guest and the login PATH the environment reads, where a tiny server stands in as `marksman`.
 */
const base = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-language-inside-')));
const home = join(base, 'home');
const insideHome = join(base, 'inside-home');
const PROJECT = 'project-1';
const appPath = join(base, 'app');
// Beside the folder, so nothing shows it on this machine: a worktree that exists only inside.
const worktreePath = join(base, 'app.worktrees', 'fix');

// Speaks just enough LSP: the handshake, documents, a hover that says where it runs and what it started with, and a clean exit.
const SERVER = `
const fs = require('node:fs');
let buffer = Buffer.alloc(0);
let init = null;
const documents = new Map();
const send = (message) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
    process.stdout.write(body);
};
const handle = (message) => {
    if (message.method === 'initialize') {
        init = message.params.initializationOptions || null;
        send({ id: message.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
    } else if (message.method === 'textDocument/didOpen') {
        documents.set(message.params.textDocument.uri, message.params.textDocument.text);
    } else if (message.method === 'textDocument/hover') {
        const uri = message.params.textDocument.uri;
        send({ id: message.id, result: { contents: JSON.stringify({ cwd: process.cwd(), uri, text: documents.get(uri), inside: process.env.RUIMTE_TEST_INSIDE, path: process.env.PATH, init, stubs: init && init.stubsPath ? fs.readFileSync(init.stubsPath + '/standard/basic.php', 'utf8') : null }) } });
    } else if (message.method === 'shutdown') {
        send({ id: message.id, result: null });
    } else if (message.method === 'exit') {
        process.exit(0);
    } else if (message.id !== undefined && message.method !== undefined) {
        send({ id: message.id, result: null });
    }
};
process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
        const end = buffer.indexOf('\\r\\n\\r\\n');
        if (end < 0) return;
        const length = Number(/Content-Length: (\\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
        if (buffer.length < end + 4 + length) return;
        const body = buffer.subarray(end + 4, end + 4 + length).toString();
        buffer = buffer.subarray(end + 4 + length);
        handle(JSON.parse(body));
    }
});
`;

/* What the provider says of the environment, which a test turns off and on. */
let boxState: 'running' | 'stopped' = 'running';

function provider(): EnvironmentProvider {
    return {
        id: 'test/box',
        instance: 1,
        title: 'Box',
        description: '',
        joinsArguments: false,
        actions: [],
        network: () => Promise.resolve('host'),
        detect: () => Promise.resolve(false),
        status: () => Promise.resolve({ state: boxState }),
        control: () => Promise.resolve(),
        exec: () => Promise.resolve(['env', 'RUIMTE_TEST_INSIDE=box']),
        mounts: ({ folder }) => Promise.resolve([{ host: folder, inside: folder }])
    };
}

let environments: Environments | undefined;
let host: LanguageHost | undefined;

afterAll(async () => {
    await host?.close();
    environments?.dispose();
    await rm(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32' || Bun.which('node') === null)('a language server of a project linked to an environment', () => {
    test('runs inside through the exec prefix, found on the login PATH there, on the paths inside', async () => {
        await mkdir(appPath, { recursive: true });
        await mkdir(worktreePath, { recursive: true });
        await writeFile(join(worktreePath, 'README.md'), '# Fix\n');
        await writeFile(join(appPath, 'README.md'), '# App\n');
        // Where a CLI's own installer puts it, which the login PATH inside always has behind it.
        const bin = join(insideHome, '.local', 'bin');
        await mkdir(bin, { recursive: true });
        await writeFile(join(base, 'server.cjs'), SERVER);
        for (const program of ['marksman', 'php-language-server', 'vscode-css-language-server']) {
            await writeFile(join(bin, program), `#!/bin/sh\nexec '${Bun.which('node')}' '${join(base, 'server.cjs')}'\n`);
            await chmod(join(bin, program), 0o755);
        }
        // PHP installed on the machine, with the stubs a server inside gets from here.
        const php = join(home, 'language-servers', 'php-native');
        const stubs = nativeStubsOf(php, 'a'.repeat(40));
        const install = join(php, 'versions', '1.0.0');
        const executable = join(install, 'bin', nativeProgramFile('php-native', process.platform));
        await mkdir(join(install, 'bin'), { recursive: true });
        await writeFile(executable, '');
        await mkdir(join(stubs, 'standard'), { recursive: true });
        await writeFile(join(stubs, 'standard', 'basic.php'), '<?php function strlen(string $string): int {}\n');
        await writeFile(join(stubs, '.complete'), '');
        await writeFile(
            join(install, 'installed.json'),
            JSON.stringify({ versions: { 'php-language-server': '1.0.0' }, version: '1.0.0', source: 'release', stubs: 'a'.repeat(40), executable })
        );
        await writeFile(join(php, 'current.json'), JSON.stringify({ current: '1.0.0' }));
        await writeFile(join(appPath, 'index.php'), '<?php\n');

        const linked = new Environments({
            insideWork: noWork(),
            connect: () => new Socket(),
            folderOf: () => appPath,
            projectsHolding: () => [],
            machineEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: insideHome, SHELL: '/bin/sh' },
            log: () => undefined
        });
        environments = linked;
        linked.attach({ environments: () => [provider()], onEnvironmentsChanged: () => () => undefined });
        expect(await linked.bind(PROJECT, 'test/box')).toMatchObject({ ready: true });

        const language = new LanguageHost({
            root: join(home, 'language-servers'),
            folderOf: () => appPath,
            holders: () => ['client-1'],
            machineHome: { refuse: async () => undefined },
            watch: { seams: new FakeWatch() },
            inside: environmentLanguage({
                changeRefusal: async () => null,
                place: (start) => linked.place(start),
                processIn: (placement, id) => linked.processIn(placement, id),
                homeOf: (id) => {
                    const link = linked.linkOf(id);

                    return link === null ? null : { key: projectKey(id), ...link };
                },
                fsOf: (id) => readyFs(linked.work.now(id)),
                settled: (id) => linked.work.of(id),
                agentWorktrees: async () => null,
                spawn: spawnLanguageProcess,
                // The files follow the environment, once its file guest answers.
                onChange: (listener) => {
                    const stops = [linked.ready.onReadyChange(listener), linked.work.onMove(listener)];

                    return () => stops.forEach((stop) => stop());
                }
            })
        });
        host = language;
        await language.load();
        language.subscribe('client-1', () => undefined);

        const statuses = await language.status(PROJECT);
        expect(statuses.find((status) => status.server === 'markdown')).toMatchObject({ state: 'stopped' });
        expect(statuses.find((status) => status.server === 'sql-native')?.message).toContain('sql-language-server is not installed in Box');

        const opened = await language.open('client-1', { projectId: PROJECT, path: 'README.md', languageId: 'markdown', text: '# App\n' });
        expect(opened.servers).toEqual(['markdown']);

        const answer = await eventually(
            'a hover from the server inside',
            () => language.request({ projectId: PROJECT, path: 'README.md', method: 'textDocument/hover', params: { position: { line: 0, character: 2 } } }),
            (result) => result.result !== null
        );
        const said = JSON.parse((answer.result as { contents: string }).contents) as Record<string, string>;

        expect(said.cwd).toBe(appPath);
        expect(said.uri).toBe(pathToFileUri(join(appPath, 'README.md')));
        expect(said.text).toBe('# App\n');
        expect(said.inside).toBe('box');
        expect(said.path).toContain(bin);

        // The same server serves a worktree this machine has no path for.
        const notes = insideOnlyFrom(projectKey(PROJECT), [...worktreePath.split('/').filter(Boolean), 'README.md']);
        expect((await language.open('client-1', { projectId: PROJECT, path: notes, languageId: 'markdown', text: '# Fix\n' })).servers).toEqual(['markdown']);
        const fixed = await language.request({
            projectId: PROJECT,
            path: notes,
            method: 'textDocument/hover',
            params: { position: { line: 0, character: 2 } }
        });
        expect(JSON.parse((fixed.result as { contents: string }).contents)).toMatchObject({
            cwd: appPath,
            uri: pathToFileUri(join(worktreePath, 'README.md')),
            text: '# Fix\n'
        });
        expect(await language.readProjectText(PROJECT, notes)).toBe('# Fix\n');

        // PHP inside reads the stubs of the machine, copied into the home there, so it fetches none itself.
        await language.open('client-1', { projectId: PROJECT, path: 'index.php', languageId: 'php', text: '<?php\n' });
        const phpAnswer = await eventually(
            'a hover from the PHP server inside',
            () => language.request({ projectId: PROJECT, path: 'index.php', method: 'textDocument/hover', params: { position: { line: 0, character: 2 } } }),
            (result) => result.result !== null
        );
        const phpSaid = JSON.parse((phpAnswer.result as { contents: string }).contents) as { init: { stubsPath: string; storagePath: string }; stubs: string };

        expect(phpSaid.init.storagePath).toBe(join(insideHome, '.cache', 'ruimte', 'php-language-server'));
        expect(phpSaid.init.stubsPath).toStartWith(join(insideHome, '.cache', 'ruimte', 'php-stubs') + '/');
        expect(phpSaid.stubs).toBe('<?php function strlen(string $string): int {}\n');
        expect(await readFile(join(phpSaid.init.stubsPath, '.complete'), 'utf8')).toBe('');

        // A file opened while the environment is down waits with the reason, and gets its server once it is back.
        boxState = 'stopped';
        await linked.refresh(PROJECT);
        await language.open('client-1', { projectId: PROJECT, path: 'a.css', languageId: 'css', text: 'a {}' });
        const down = (await language.status(PROJECT)).find((status) => status.server === 'css');
        expect(down).toMatchObject({ state: 'not-installed', unavailable: true });
        expect(down?.message).toStartWith('Box is not ready: ');

        boxState = 'running';
        await linked.refresh(PROJECT);
        const cssAnswer = await eventually(
            'a hover from the server of an environment that came back',
            () => language.request({ projectId: PROJECT, path: 'a.css', method: 'textDocument/hover', params: { position: { line: 0, character: 0 } } }),
            (result) => result.result !== null
        );
        expect((cssAnswer.result as { contents: string }).contents).toContain('"inside":"box"');
    }, 30_000);
});
