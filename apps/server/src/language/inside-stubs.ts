import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import { bestEffort } from '../best-effort.ts';
import { cacheKey } from '../disk/fs-place.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { stubsComplete } from './native.ts';

/*
 * The PHP server's stubs for a project that lives inside an environment. On the machine the server reads the stubs
 * Install fetched (`stubsPath`), so it never downloads anything; inside it gets the same files, copied once per content
 * into the home folder there, and keeps its storage beside them. The file guest's jail holds only the project's
 * folders, so the copy runs as short programs through its `spawn`: a JavaScript runtime is always there, since the
 * guest itself runs on one.
 */

/* Where the PHP server inside reads its stubs and keeps its storage, both paths inside, POSIX also where the project's own are a Windows machine's. */
export interface InsidePhpPaths {
    storagePath: string;
    stubsPath: string;
}

// Raw bytes per program: base64 on the guest's line adds a third, which stays under its 4 MiB.
const BATCH_BYTES = 2 * 1024 * 1024;
const STEP_TIMEOUT_MS = 30_000;
// The hash names the folder; this many hex digits never meet another set of stubs.
const HASH_LENGTH = 16;

export const HOME_SCRIPT = 'printf %s "$HOME"';
export const EXISTS_SCRIPT = '[ -d "$1" ] && printf yes; exit 0';
export const STAGE_SCRIPT = 'mkdir -p "$1" "$2" && mktemp -d "$1/.partial-XXXXXX"';
export const DISCARD_SCRIPT = 'rm -rf "$1"';
// Whatever runtime the guest found, with the same choice it made.
export const RUNTIME_SCRIPT =
    'if command -v node >/dev/null 2>&1; then exec node -e "$1" "$2" "$3" "$4"; fi; if command -v bun >/dev/null 2>&1; then exec bun -e "$1" "$2" "$3" "$4"; fi; echo "neither node nor bun is there" >&2; exit 127';

/*
 * `put <staging>`: stdin is a JSON line of `[name, size, append]` and then the bytes of each in turn. `finish <staging>
 * <target>`: one rename, so a reader sees the whole folder or none; when another start got there first, its copy stays.
 */
export const UNPACK_SCRIPT = `
const fs = require('node:fs');
const path = require('node:path');
const [mode, dir, target] = process.argv.slice(-3);
const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
    try {
        if (mode === 'put') {
            const all = Buffer.concat(chunks);
            const end = all.indexOf(10);
            let offset = end + 1;
            for (const [name, size, append] of JSON.parse(all.subarray(0, end).toString('utf8'))) {
                const file = path.resolve(dir, name);
                if (!file.startsWith(dir + path.sep)) throw new Error(name + ' is outside the stubs');
                fs.mkdirSync(path.dirname(file), { recursive: true });
                const bytes = all.subarray(offset, offset + size);
                offset += size;
                if (append) fs.appendFileSync(file, bytes); else fs.writeFileSync(file, bytes);
            }
        } else if (mode === 'finish') {
            try {
                fs.renameSync(dir, target);
            } catch (error) {
                fs.rmSync(dir, { recursive: true, force: true });
                if (!fs.existsSync(target)) throw error;
            }
        } else {
            throw new Error('no mode ' + mode);
        }
    } catch (error) {
        process.stderr.write(String((error && error.message) || error));
        process.exit(1);
    }
});
`;

interface MachineStubs {
    hash: string;
    files: Array<{ name: string; size: number }>;
}

export class InsideStubs {
    // A complete stubs folder never changes, so its hash is read once.
    private readonly machine = new Map<string, Promise<MachineStubs>>();
    // Two projects of one instance that start PHP at once share one copy.
    private readonly copies = new Map<string, Promise<void>>();

    /* The paths inside for the PHP server, the machine's stubs copied there first unless that content already is. */
    async phpPaths(fs: ProjectFs, cwd: string, machineStubs: string | null): Promise<InsidePhpPaths> {
        if (machineStubs === null || !(await stubsComplete(machineStubs))) {
            throw new Error('Install the PHP language server on this machine first: a server inside reads its standard library stubs from there');
        }

        const stubs = await this.machineStubsOf(machineStubs);
        const home = (await this.run(fs, cwd, ['sh', '-c', HOME_SCRIPT, 'ruimte'], 'read the home folder')).trim();

        if (!posix.isAbsolute(home)) {
            throw new Error('The environment did not say where its home folder is');
        }

        const cache = posix.join(home, '.cache', 'ruimte');
        const paths = { storagePath: posix.join(cache, 'php-language-server'), stubsPath: posix.join(cache, 'php-stubs', stubs.hash) };
        const key = cacheKey(fs.place, paths.stubsPath);
        let copy = this.copies.get(key);

        if (copy === undefined) {
            copy = this.copy(fs, cwd, machineStubs, stubs, paths).finally(() => this.copies.delete(key));
            this.copies.set(key, copy);
        }
        await copy;

        return paths;
    }

    private machineStubsOf(folder: string): Promise<MachineStubs> {
        let known = this.machine.get(folder);

        if (known === undefined) {
            known = hashStubs(folder);
            known.catch(() => this.machine.delete(folder));
            this.machine.set(folder, known);
        }

        return known;
    }

    private async copy(fs: ProjectFs, cwd: string, folder: string, stubs: MachineStubs, paths: InsidePhpPaths): Promise<void> {
        if ((await this.run(fs, cwd, ['sh', '-c', EXISTS_SCRIPT, 'ruimte', paths.stubsPath], 'look for the stubs')) === 'yes') {
            return;
        }

        const staging = (
            await this.run(fs, cwd, ['sh', '-c', STAGE_SCRIPT, 'ruimte', posix.dirname(paths.stubsPath), paths.storagePath], 'make a folder for the stubs')
        ).trim();

        if (!posix.isAbsolute(staging)) {
            throw new Error('The environment made no folder for the stubs');
        }

        try {
            for await (const batch of batchesOf(folder, stubs.files)) {
                await this.run(fs, cwd, ['sh', '-c', RUNTIME_SCRIPT, 'ruimte', UNPACK_SCRIPT, 'put', staging, ''], 'copy the stubs', batch);
            }
            await this.run(fs, cwd, ['sh', '-c', RUNTIME_SCRIPT, 'ruimte', UNPACK_SCRIPT, 'finish', staging, paths.stubsPath], 'put the stubs in place', '');
        } catch (error) {
            await bestEffort(
                'Removing stubs copied in part',
                this.run(fs, cwd, ['sh', '-c', DISCARD_SCRIPT, 'ruimte', staging], 'remove the stubs copied in part')
            );
            throw error;
        }
    }

    private async run(fs: ProjectFs, cwd: string, argv: string[], what: string, stdin?: Uint8Array | string): Promise<string> {
        const ran = await fs.spawn(argv, { cwd, timeoutMs: STEP_TIMEOUT_MS, ...(stdin === undefined ? {} : { stdin }) });

        if (ran.code !== 0) {
            throw new Error(`Could not ${what} inside: ${ran.stderr.trim() || `exit code ${ran.code}`}`);
        }

        return Buffer.from(ran.stdout).toString('utf8');
    }
}

/* Every file of the stubs, in a fixed order, and a hash over their names and bytes. */
async function hashStubs(folder: string): Promise<MachineStubs> {
    const names = (await readdir(folder, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => relative(folder, join(entry.parentPath, entry.name)).split(sep).join('/'))
        .sort();
    const hash = createHash('sha256');
    const files: MachineStubs['files'] = [];

    for (const name of names) {
        const bytes = await readFile(join(folder, name));
        hash.update(`${name}\0${bytes.byteLength}\0`);
        hash.update(bytes);
        files.push({ name, size: bytes.byteLength });
    }

    return { hash: hash.digest('hex').slice(0, HASH_LENGTH), files };
}

/* The stdin of each `put`: a header line and the bytes, at most `BATCH_BYTES` of them, a larger file in pieces. */
async function* batchesOf(folder: string, files: MachineStubs['files']): AsyncGenerator<Uint8Array> {
    let header: Array<[string, number, boolean]> = [];
    let parts: Uint8Array[] = [];
    let size = 0;
    const take = (): Uint8Array => {
        const batch = Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), ...parts]);
        header = [];
        parts = [];
        size = 0;
        return batch;
    };

    for (const file of files) {
        const bytes = await readFile(join(folder, file.name));

        if (bytes.byteLength === 0) {
            header.push([file.name, 0, false]);
            continue;
        }
        for (let offset = 0; offset < bytes.byteLength;) {
            if (size >= BATCH_BYTES) {
                yield take();
            }
            const piece = bytes.subarray(offset, offset + BATCH_BYTES - size);
            header.push([file.name, piece.byteLength, offset > 0]);
            parts.push(piece);
            size += piece.byteLength;
            offset += piece.byteLength;
        }
    }
    if (header.length > 0) {
        yield take();
    }
}
