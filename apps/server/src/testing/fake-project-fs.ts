import { posix } from 'node:path';
import {
    MAX_WATCH_PATHS,
    ProjectFsError,
    READ_CHUNK,
    type FsEntry,
    type FsStat,
    type ListOptions,
    type ProjectFs,
    type RunOptions,
    type SpawnOptions,
    type SpawnResult,
    type Unwatch,
    type WriteOptions
} from '../disk/project-fs.ts';

interface Node {
    kind: 'file' | 'directory';
    bytes: Uint8Array;
    mode: number;
    mtimeMs: number;
}

interface Watch {
    root: string;
    recursive: boolean;
    onChange(paths: string[]): void;
}

export type FakeSpawn = (argv: readonly string[], options: SpawnOptions) => SpawnResult | Promise<SpawnResult>;

export interface FakeProjectFsOptions {
    key?: string;
    /* Answers `spawn`; without one every run fails. */
    spawn?: FakeSpawn;
}

/*
 * A `ProjectFs` in memory with POSIX paths, for tests of what reads and writes through the port. A change tells the
 * watches that hold it at once, one path per call, so a test sees every event where it made the change; `touch` tells
 * them without a change, as a file another program wrote would. The clock is a counter, so `mtimeMs` only grows.
 */
export class FakeProjectFs implements ProjectFs {
    readonly key: string;
    readonly path = posix;
    /* Every spawn asked, in order. */
    readonly spawned: Array<{ argv: string[]; options: SpawnOptions }> = [];
    /* Every streamed run asked, in order; the same runner answers it, its stdout and stderr told in turn. */
    readonly ran: Array<{ argv: string[]; options: RunOptions }> = [];
    private readonly nodes = new Map<string, Node>([['/', { kind: 'directory', bytes: new Uint8Array(), mode: 0o755, mtimeMs: 0 }]]);
    private readonly watches = new Set<Watch>();
    private readonly runner: FakeSpawn | undefined;
    private tick = 0;

    constructor(options: FakeProjectFsOptions = {}) {
        this.key = options.key ?? 'fake';
        this.runner = options.spawn;
    }

    /* Puts files in place, their folders made on the way, telling no watch. */
    seed(files: Record<string, string | Uint8Array>): this {
        for (const [path, content] of Object.entries(files)) {
            this.makeParents(path);
            this.nodes.set(posix.resolve(path), this.fileNode(typeof content === 'string' ? new TextEncoder().encode(content) : content, 0o644));
        }

        return this;
    }

    /* The text of a file, or null when it is not there. */
    text(path: string): string | null {
        const node = this.nodes.get(posix.resolve(path));

        return node?.kind === 'file' ? new TextDecoder().decode(node.bytes) : null;
    }

    exists(path: string): boolean {
        return this.nodes.has(posix.resolve(path));
    }

    /* Tells the watches that hold these paths, as a change made elsewhere would. */
    touch(...paths: string[]): void {
        for (const watch of [...this.watches]) {
            const held = paths.map((path) => posix.resolve(path)).filter((path) => this.holds(watch, path));

            if (held.length > 0) {
                watch.onChange(held.slice(0, MAX_WATCH_PATHS));
            }
        }
    }

    async stat(path: string): Promise<FsStat> {
        return this.statOf(this.node(path));
    }

    async lstat(path: string): Promise<FsStat> {
        return this.statOf(this.node(path));
    }

    async realpath(path: string): Promise<string> {
        this.node(path);

        return posix.resolve(path);
    }

    async read(path: string, options: { offset?: number; length?: number } = {}): Promise<Uint8Array> {
        const node = this.node(path);

        if (node.kind !== 'file') {
            throw new ProjectFsError('failed', `${path} is a folder`);
        }

        const offset = options.offset ?? 0;
        const length = Math.min(options.length ?? READ_CHUNK, READ_CHUNK);

        return node.bytes.slice(offset, offset + length);
    }

    async list(dir: string, options: ListOptions = {}): Promise<FsEntry[]> {
        const root = posix.resolve(dir);

        if (this.node(dir).kind !== 'directory') {
            throw new ProjectFsError('not-a-directory', `${dir} is not a folder`);
        }

        const depth = options.depth ?? 1;
        const entries: FsEntry[] = [];

        for (const [path, node] of [...this.nodes].sort(([a], [b]) => a.localeCompare(b))) {
            const rel = posix.relative(root, path);

            if (rel === '' || rel.startsWith('..') || rel.split('/').length > depth) {
                continue;
            }
            if (options.hidden === false && rel.split('/').some((name) => name.startsWith('.'))) {
                continue;
            }
            entries.push({ path, name: posix.basename(path), ...this.statOf(node) });
        }

        return entries.slice(0, options.limit ?? entries.length);
    }

    async write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> {
        const full = posix.resolve(path);

        this.folder(posix.dirname(full));
        if (this.nodes.get(full)?.kind === 'directory') {
            throw new ProjectFsError('failed', `${path} is a folder`);
        }
        this.nodes.set(full, this.fileNode(bytes.slice(), options.mode ?? this.nodes.get(full)?.mode ?? 0o644));
        this.touch(full);
    }

    async mkdir(path: string, options: { recursive: boolean }): Promise<void> {
        const full = posix.resolve(path);

        if (this.nodes.has(full)) {
            if (options.recursive && this.nodes.get(full)!.kind === 'directory') {
                return;
            }
            throw new ProjectFsError('exists', `${path} is already there`);
        }
        if (options.recursive) {
            this.makeParents(full);
        } else {
            this.folder(posix.dirname(full));
        }
        this.nodes.set(full, { kind: 'directory', bytes: new Uint8Array(), mode: 0o755, mtimeMs: ++this.tick });
        this.touch(full);
    }

    async rename(from: string, to: string, options: { noReplace?: boolean } = {}): Promise<void> {
        const source = posix.resolve(from);
        const target = posix.resolve(to);

        this.node(from);
        this.folder(posix.dirname(target));
        if (options.noReplace && this.nodes.has(target)) {
            throw new ProjectFsError('exists', `${to} is already there`);
        }
        for (const [path, node] of [...this.nodes]) {
            if (path === source || path.startsWith(`${source}/`)) {
                this.nodes.delete(path);
                this.nodes.set(target + path.slice(source.length), node);
            }
        }
        this.touch(source, target);
    }

    async delete(path: string): Promise<void> {
        const full = posix.resolve(path);

        if (this.node(path).kind === 'directory' && this.children(full).length > 0) {
            throw new ProjectFsError('exists', `${path} is not empty`);
        }
        this.nodes.delete(full);
        this.touch(full);
    }

    async deleteTree(path: string): Promise<void> {
        const full = posix.resolve(path);

        this.node(path);
        for (const key of [...this.nodes.keys()]) {
            if (key === full || key.startsWith(`${full}/`)) {
                this.nodes.delete(key);
            }
        }
        this.touch(full);
    }

    watch(root: string, options: { recursive: boolean }, onChange: (paths: string[]) => void): Unwatch {
        const watch: Watch = { root: posix.resolve(root), recursive: options.recursive, onChange };

        this.watches.add(watch);

        return () => {
            this.watches.delete(watch);
        };
    }

    async spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
        this.spawned.push({ argv: [...argv], options });
        if (this.node(options.cwd).kind !== 'directory') {
            throw new ProjectFsError('not-a-directory', `${options.cwd} is not a folder`);
        }
        if (this.runner === undefined) {
            throw new ProjectFsError('failed', `nothing answers ${argv.join(' ')} in this fake`);
        }

        return await this.runner(argv, options);
    }

    async run(argv: readonly string[], options: RunOptions): Promise<number> {
        this.ran.push({ argv: [...argv], options });
        if (this.node(options.cwd).kind !== 'directory') {
            throw new ProjectFsError('not-a-directory', `${options.cwd} is not a folder`);
        }
        if (this.runner === undefined) {
            throw new ProjectFsError('failed', `nothing answers ${argv.join(' ')} in this fake`);
        }

        const result = await this.runner(argv, { cwd: options.cwd, env: options.env });

        options.onOutput(result.stdout);
        options.onOutput(new TextEncoder().encode(result.stderr));

        return result.code;
    }

    private holds(watch: Watch, path: string): boolean {
        const rel = posix.relative(watch.root, path);

        if (rel.startsWith('..') || posix.isAbsolute(rel)) {
            return false;
        }

        return watch.recursive || !rel.includes('/');
    }

    private children(folder: string): string[] {
        return [...this.nodes.keys()].filter((path) => path !== folder && posix.dirname(path) === folder);
    }

    private node(path: string): Node {
        const node = this.nodes.get(posix.resolve(path));

        if (node === undefined) {
            throw new ProjectFsError('not-found', `${path} is not there`);
        }

        return node;
    }

    private folder(path: string): void {
        if (this.node(path).kind !== 'directory') {
            throw new ProjectFsError('not-a-directory', `${path} is not a folder`);
        }
    }

    private makeParents(path: string): void {
        const parts = posix.resolve(path).split('/').filter(Boolean);

        for (let i = 1; i < parts.length; i++) {
            const folder = `/${parts.slice(0, i).join('/')}`;

            if (!this.nodes.has(folder)) {
                this.nodes.set(folder, { kind: 'directory', bytes: new Uint8Array(), mode: 0o755, mtimeMs: this.tick });
            }
        }
    }

    private fileNode(bytes: Uint8Array, mode: number): Node {
        return { kind: 'file', bytes, mode, mtimeMs: ++this.tick };
    }

    private statOf(node: Node): FsStat {
        return { kind: node.kind, size: node.bytes.byteLength, mtimeMs: node.mtimeMs, mode: node.mode };
    }
}
