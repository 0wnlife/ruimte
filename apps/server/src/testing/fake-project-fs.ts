import { posix } from 'node:path';
import { ProjectFsError, type FsErrorCode } from '../disk/fs-error.ts';
import type { FsPlace } from '../disk/fs-place.ts';
import { isInside } from '../disk/paths.ts';
import { projectKey } from '../disk/place-key.ts';
import {
    collectRun,
    MAX_LIST_ENTRIES,
    MAX_WATCH_PATHS,
    READ_CHUNK,
    type FsChange,
    type FsEntry,
    type FsListing,
    type FsName,
    type FsStat,
    type ListOptions,
    type ProjectFs,
    type RunOptions,
    type RunResult,
    type ShownFolder,
    type SpawnOptions,
    type SpawnResult,
    type Unwatch,
    type WatchListener,
    type WriteOptions
} from '../disk/project-fs.ts';

interface Node {
    kind: 'file' | 'directory' | 'symlink';
    /* The text of a file, and the absolute path a link leads to. */
    bytes: Uint8Array;
    mode: number;
    mtimeMs: number;
    identity: string;
}

interface Watch {
    root: string;
    recursive: boolean;
    listener: WatchListener;
}

export type FakeSpawn = (argv: readonly string[], options: RunOptions) => SpawnResult | Promise<SpawnResult>;

export interface FakeProjectFsOptions {
    place?: FsPlace;
    /* Answers a program that runs; without one every run fails. */
    spawn?: FakeSpawn;
    /* The folders it answers about, past every link, as the jail of a file guest does; everything without them. */
    roots?: readonly string[];
}

/*
 * A `ProjectFs` in memory with POSIX paths, for tests of what reads and writes through the port. A change tells the
 * watches that hold it at once, one path per call, so a test sees every event where it made the change; `touch` tells
 * them without a change, as a file another program wrote would, and `refuse` makes a path fail as a guest may. The
 * clock is a counter, so `mtimeMs` only grows.
 */
export class FakeProjectFs implements ProjectFs {
    readonly place: FsPlace;
    readonly path = posix;
    /* Every program asked for, in order. */
    readonly ran: Array<{ argv: string[]; options: RunOptions }> = [];
    private readonly nodes = new Map<string, Node>();
    private readonly refused = new Map<string, FsErrorCode>();
    private readonly watches = new Set<Watch>();
    private readonly runner: FakeSpawn | undefined;
    private readonly roots: readonly string[] | undefined;
    private tick = 0;

    constructor(options: FakeProjectFsOptions = {}) {
        this.place = options.place ?? { kind: 'environment', id: projectKey('fake'), life: 1 };
        this.nodes.set('/', this.folderNode());
        this.runner = options.spawn;
        this.roots = options.roots;
    }

    /* Puts files in place, their folders made on the way, telling no watch. */
    seed(files: Record<string, string | Uint8Array>): this {
        for (const [path, content] of Object.entries(files)) {
            this.makeParents(path);
            this.nodes.set(posix.resolve(path), this.fileNode(typeof content === 'string' ? new TextEncoder().encode(content) : content, 0o644));
        }

        return this;
    }

    /* Puts a link in place that leads to an absolute path, telling no watch. */
    link(path: string, target: string): this {
        this.makeParents(path);
        this.nodes.set(posix.resolve(path), { ...this.fileNode(new TextEncoder().encode(target), 0o777), kind: 'symlink' });

        return this;
    }

    /* The text of a file, or null when it is not there. */
    text(path: string): string | null {
        const node = this.nodes.get(this.resolved(path));

        return node?.kind === 'file' ? new TextDecoder().decode(node.bytes) : null;
    }

    /* From here on every call about this path fails with the code, or answers again without one. */
    refuse(path: string, code: FsErrorCode | null): void {
        if (code === null) {
            this.refused.delete(posix.resolve(path));
        } else {
            this.refused.set(posix.resolve(path), code);
        }
    }

    /* Ends every watch, as an environment that stops does. */
    endWatches(error = new ProjectFsError('ended', 'the environment ended')): void {
        for (const watch of [...this.watches]) {
            this.watches.delete(watch);
            watch.listener.onEnd(error);
        }
    }

    exists(path: string): boolean {
        return this.nodes.has(posix.resolve(path));
    }

    /* Tells the watches that hold these paths, as a change made elsewhere would. */
    touch(...paths: string[]): void {
        this.tell(paths.map((path) => ({ path: posix.resolve(path), kind: 'changed' })));
    }

    toProgram(path: string): string {
        return path;
    }

    fromProgram(path: string): string {
        return path;
    }

    machineFoldersIn(): readonly ShownFolder[] {
        return [];
    }

    async stat(path: string): Promise<FsStat> {
        return this.statOf(this.node(path));
    }

    async lstat(path: string): Promise<FsStat> {
        return this.statOf(this.entry(path));
    }

    async realpath(path: string): Promise<string> {
        this.node(path);

        return this.resolved(path);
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

    async names(dir: string): Promise<FsName[]> {
        this.folder(dir);

        return this.children(this.resolved(dir)).map((path) => ({ name: posix.basename(path), kind: this.nodes.get(path)!.kind }));
    }

    async list(dir: string, options: ListOptions = {}): Promise<FsListing> {
        this.folder(dir);

        const asked = posix.resolve(dir);
        const root = this.resolved(dir);

        const depth = options.depth ?? 1;
        const limit = Math.min(options.limit ?? MAX_LIST_ENTRIES, MAX_LIST_ENTRIES);
        const entries: FsEntry[] = [];

        for (const [path, node] of [...this.nodes].sort(([a], [b]) => a.localeCompare(b))) {
            const names = posix.relative(root, path).split('/');

            if (path === root || !isInside(posix, root, path) || names.length > depth) {
                continue;
            }
            if (options.hidden === false && names.some((name) => name.startsWith('.'))) {
                continue;
            }
            entries.push({ path: posix.join(asked, ...names), name: posix.basename(path), ...this.statOf(node) });
        }

        return { entries: entries.slice(0, limit), truncated: entries.length > limit };
    }

    async write(path: string, bytes: Uint8Array, options: WriteOptions): Promise<void> {
        const full = this.held(this.resolved(path));

        this.folder(posix.dirname(full));
        if (this.nodes.get(full)?.kind === 'directory') {
            throw new ProjectFsError('failed', `${path} is a folder`);
        }

        const before = this.nodes.get(full);
        const node = this.fileNode(bytes.slice(), options.mode ?? before?.mode ?? 0o644);

        // Only a file written in place stays the same file.
        this.nodes.set(full, before === undefined || options.atomic ? node : { ...node, identity: before.identity });
        this.tell([{ path: full, kind: before === undefined || options.atomic ? 'created' : 'changed' }]);
    }

    async copy(from: string, to: string, options: { exclusive: boolean }): Promise<void> {
        const { kind, bytes, mode } = this.node(from);
        const target = this.held(this.resolved(to, 'keep'));

        if (kind !== 'file') {
            throw new ProjectFsError('failed', `${from} is a folder`);
        }
        this.folder(posix.dirname(target));
        if (options.exclusive && this.nodes.has(target)) {
            throw new ProjectFsError('exists', `${to} is already there`);
        }
        this.nodes.set(target, this.fileNode(bytes.slice(), mode));
        this.tell([{ path: target, kind: 'created' }]);
    }

    async scratch(): Promise<string> {
        const folder = `/tmp/ruimte-${++this.tick}`;

        await this.mkdir(folder, { recursive: true, mode: 0o700 });

        return folder;
    }

    async mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<void> {
        const full = this.held(this.resolved(path, 'keep'));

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
        this.nodes.set(full, this.folderNode(options.mode));
        this.tell([{ path: full, kind: 'created' }]);
    }

    async rename(from: string, to: string, options: { noReplace?: boolean } = {}): Promise<void> {
        const source = this.resolved(from, 'keep');
        const target = this.held(this.resolved(to, 'keep'));

        this.entry(from);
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
        this.tell([
            { path: source, kind: 'removed' },
            { path: target, kind: 'created' }
        ]);
    }

    async delete(path: string): Promise<void> {
        const full = this.resolved(path, 'keep');

        if (this.entry(path).kind === 'directory' && this.children(full).length > 0) {
            throw new ProjectFsError('exists', `${path} is not empty`);
        }
        this.nodes.delete(full);
        this.tell([{ path: full, kind: 'removed' }]);
    }

    async deleteTree(path: string): Promise<void> {
        const full = this.resolved(path, 'keep');

        this.entry(path);
        for (const key of [...this.nodes.keys()]) {
            if (key === full || key.startsWith(`${full}/`)) {
                this.nodes.delete(key);
            }
        }
        this.tell([{ path: full, kind: 'removed' }]);
    }

    watch(root: string, options: { recursive: boolean }, listener: WatchListener): Unwatch {
        const watch: Watch = { root: posix.resolve(root), recursive: options.recursive, listener };

        this.watches.add(watch);

        return () => {
            this.watches.delete(watch);
        };
    }

    async run(argv: readonly string[], options: RunOptions): Promise<RunResult> {
        this.ran.push({ argv: [...argv], options });
        this.folder(options.cwd);
        if (this.runner === undefined) {
            throw new ProjectFsError('not-started', `nothing answers ${argv.join(' ')} in this fake`);
        }

        const { code, stdout, stderr } = await this.runner(argv, options);
        const told = { stdout, stderr: new TextEncoder().encode(stderr) };
        let truncated = false;

        for (const stream of ['stdout', 'stderr'] as const) {
            const { maxBytes, past } = options[stream];
            const kept = told[stream].subarray(0, maxBytes ?? undefined);

            if (kept.length > 0) {
                options.onOutput(kept, stream);
            }
            if (kept.length < told[stream].length) {
                if (past === 'stop') {
                    throw new ProjectFsError('too-large', `${argv[0]} wrote more than ${maxBytes} bytes`);
                }
                truncated = true;
            }
        }

        return { code, truncated };
    }

    spawn(argv: readonly string[], options: SpawnOptions): Promise<SpawnResult> {
        return collectRun((command, program) => this.run(command, program), argv, options);
    }

    private tell(changes: FsChange[]): void {
        for (const { root, recursive, listener } of [...this.watches]) {
            const held = changes.filter(({ path }) => isInside(posix, root, path) && (recursive || !posix.relative(root, path).includes('/')));

            if (held.length > 0) {
                listener.onChange(held.length > MAX_WATCH_PATHS ? { kind: 'overflow' } : { kind: 'paths', changes: held });
            }
        }
    }

    private children(folder: string): string[] {
        return [...this.nodes.keys()].filter((path) => path !== folder && posix.dirname(path) === folder);
    }

    /* A path past every link in it, or past those above its last name only. */
    private resolved(path: string, last: 'follow' | 'keep' = 'follow'): string {
        const names = posix.resolve(path).split('/').filter(Boolean);
        let current = '/';

        for (const [i, name] of names.entries()) {
            const next = posix.join(current, name);
            const node = this.nodes.get(next);

            current = node?.kind === 'symlink' && (last === 'follow' || i < names.length - 1) ? this.resolved(new TextDecoder().decode(node.bytes)) : next;
        }

        return current;
    }

    /* A resolved path, refused outside the folders this answers about. */
    private held(full: string): string {
        if (this.roots !== undefined && !this.roots.some((root) => isInside(posix, root, full))) {
            throw new ProjectFsError('outside-root', `${full} is outside the folders shown`);
        }

        return full;
    }

    /* What a path leads to. */
    private node(path: string): Node {
        return this.entry(this.resolved(path));
    }

    /* What stands at the path itself, a link included. */
    private entry(path: string): Node {
        const full = this.held(this.resolved(path, 'keep'));
        const refusal = this.refused.get(full);

        if (refusal !== undefined) {
            throw new ProjectFsError(refusal, `${path} is refused`);
        }

        const node = this.nodes.get(full);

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
                this.nodes.set(folder, this.folderNode());
            }
        }
    }

    private fileNode(bytes: Uint8Array, mode: number): Node {
        const mtimeMs = ++this.tick;

        return { kind: 'file', bytes, mode, mtimeMs, identity: String(mtimeMs) };
    }

    private folderNode(mode = 0o755): Node {
        return { ...this.fileNode(new Uint8Array(), mode), kind: 'directory' };
    }

    private statOf(node: Node): FsStat {
        return { kind: node.kind, size: node.bytes.byteLength, mtimeMs: node.mtimeMs, mode: node.mode, identity: node.identity };
    }
}
