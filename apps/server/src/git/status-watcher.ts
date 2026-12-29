import { PerClientWatches, settled, supportsRecursive, SYSTEM_WATCH, type DirectoryWatcher, type Settled, type WatchSeams } from '@adecore/agents';
import type { GitStatus } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import type { ProjectFsError } from '../disk/fs-error.ts';
import { cacheKey, storedKey } from '../disk/fs-place.ts';
import { hostFs } from '../disk/host-fs.ts';
import { RunsInsideError } from '../disk/machine-start.ts';
import { isInside, type PathFlavor } from '../disk/paths.ts';
import type { FsBurst, FsLookup, ProjectFs } from '../disk/project-fs.ts';
import { MAX_CHANGED_PATHS } from '../disk/shared-watch.ts';
import type { SessionEvent, SessionSink } from '../wire.ts';
import { movesStatus, statusRefs } from './checkout-paths.ts';
import { currentGit, gitExecutorOn, gitInside, gitOnMachine, gitPaths, onGit, type GitExecutor } from './executor.ts';
import { ignoredPaths } from './ignore.ts';
import { saveIndexRefresh } from './index-refresh.ts';
import { RepositoryRoots } from './repository-roots.ts';
import { readGitDirs, repositoryRoot, rootAsAsked, type GitDirs } from './run.ts';
import { noRepository, readStatusAt, trackedFiles } from './status.ts';

// A save, a formatter and a checkout all touch the repository in a burst; one status per burst is enough.
const SETTLE_MS = 300;
// A status run past this makes a live watch cost more than it is worth on this repository.
const SLOW_STATUS_MS = 1000;
// A run past this may be hashing files whose mtime moved; a saved refresh makes the next one fast if so.
const REFRESH_AFTER_MS = 250;
const REFRESH_EVERY_MS = 60 * 1000;
// And so does a repository this big, before the first run even proves it. The timed runs catch a
// repository that is slow at any size, so this only keeps out the ones no watch should try.
const MAX_TRACKED_FILES = 25_000;
// What made a run slow (an install, a busy machine) passes, so a slow root gets another chance after this.
const DEGRADED_MS = 5 * 60 * 1000;

function isMetadata(path: string, root: string, paths: PathFlavor): boolean {
    return !isInside(paths, root, path) || isInside(paths, paths.join(root, '.git'), path);
}

/* What a root is known by, where the same path in another place is another repository. */
function keyOf(place: GitExecutor, root: string): string {
    return cacheKey(place.fs.place, root);
}

interface Closable {
    close(): void;
}

/* One repository watched for every client that asked, in whichever folder of it each one asked. */
interface RootWatch {
    root: string;
    /* Where git runs for it, replaced when the environment got a new file guest. */
    place: GitExecutor;
    paths: PathFlavor;
    key: string;
    /* The working tree, and the common git directory when it lies outside it. */
    dirs: string[];
    /* Null when git would not say, which counts every change in its folders. */
    gitDirs: GitDirs | null;
    /* The refs the last status named, null before the first one. */
    refs: ReadonlySet<string> | null;
    /* What closes the watch opened for each of `dirs`. */
    watchers: Map<string, Closable>;
    /* When a watch inside an environment ended by itself, per directory, so one it never allows is not asked for at every status. */
    ended: Map<string, number>;
    touched: Set<string>;
    settle: Settled;
    /* What was last published, so an unchanged status is not sent again. */
    fingerprint: string | null;
    /* Per client, its subscriptions of this repository by the folder it named, which is what its events name. */
    clients: Map<string, Map<string, Subscription>>;
    /* Per such folder, the root as that folder spells it (`rootAsAsked`), which the paths in its events start with. */
    spelled: Map<string, string>;
}

function respell(path: string, root: string, spelled: string, paths: PathFlavor): string {
    return spelled === root || !isInside(paths, root, path) ? path : spelled + path.slice(root.length);
}

interface Subscription {
    clientId: string;
    cwd: string;
    /* The project it was asked for inside an environment, which its events name, so nobody takes them for the same path here. */
    projectId: string | undefined;
    /* The life of the place it is watched in; null while it waits for one. */
    placedIn: string | null;
    ready?: Promise<void>;
    watch?: RootWatch;
}

/* The run under way for a root and the one that follows it, which every caller who came meanwhile shares. */
interface Flight {
    current: Promise<GitStatus> | null;
    queued: Promise<GitStatus> | null;
}

/*
 * Watches the working tree and git directory of a repository while some client needs its live status,
 * and runs one status per root for all of them. Large repositories or slow status runs degrade to
 * `live: false`, letting the client refresh only when needed.
 */
export class GitStatusWatcher {
    private readonly sinks = new ClientSinks();
    private readonly watches = new PerClientWatches<Subscription>((subscription) => {
        this.ofMachine.delete(subscription);
        this.leave(subscription);
    });
    /* The subscriptions to folders of the machine, whose git moves when their project is bound to an environment or let go. */
    private readonly ofMachine = new Set<Subscription>();
    private readonly roots = new Map<string, RootWatch>();
    /* Concurrent subscribers share the lookup. Only a client still listening opens the watch. */
    private readonly preparing = new Map<string, Promise<GitDirs | null>>();
    private readonly checkouts = new RepositoryRoots();
    private readonly flights = new Map<string, Flight>();
    /* Repository roots whose last run was too slow to watch, with the moment it was. */
    private readonly degraded = new Map<string, number>();
    private readonly tooBig = new Set<string>();
    private readonly platform: NodeJS.Platform;
    private readonly seams: WatchSeams;
    private readonly now: () => number;
    private readonly read: (root: string) => Promise<GitStatus>;
    private readonly refresh: (root: string) => Promise<unknown>;
    /* When a root's index refresh was last saved, so a repository slow for another reason does not refresh on every run. */
    private readonly refreshed = new Map<string, number>();

    constructor(
        platform: NodeJS.Platform = process.platform,
        seams: WatchSeams = SYSTEM_WATCH,
        now: () => number = Date.now,
        read: (root: string) => Promise<GitStatus> = readStatusAt,
        refresh: (root: string) => Promise<unknown> = saveIndexRefresh
    ) {
        this.platform = platform;
        this.seams = seams;
        this.now = now;
        this.read = read;
        this.refresh = refresh;
    }

    /* The number of repositories at least one client watches. */
    get watched(): number {
        return this.roots.size;
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    /* The status of a checkout, with the flag that says whether it keeps itself up to date. */
    async status(cwd: string): Promise<GitStatus> {
        const root = await this.rootOf(cwd);
        if (root === null) {
            return { ...noRepository(), live: false };
        }
        const place = currentGit();

        // Retry a failed directory before the read so a change during it still reaches the next burst.
        this.renewPlace(place, root);
        this.recover(keyOf(place, root));
        const status = await this.run(place, root);

        return { ...status, root: await rootAsAsked(cwd, root) };
    }

    /* Watches the checkout `cwd` is in, on the machine or inside the environment of the executor in effect (`onGit`). */
    async watch(clientId: string, cwd: string, access?: Promise<void>, projectId?: string): Promise<void> {
        const path = gitPaths().resolve(cwd);
        // A client watches by the path it named; the same path inside an environment is another subscription.
        const { place } = currentGit().fs;
        const key = storedKey(place, path);
        const placedIn = cacheKey(place, path);
        const named = gitInside() ? projectId : undefined;
        const current = this.watches.get(clientId, key);

        // One from an earlier life of the environment watches nothing anymore, and gives way to this one.
        if (current !== undefined && current.placedIn === placedIn) {
            // Two projects of one instance may hold the same folder: the client has the one it asked for last.
            current.projectId = named;
            await Promise.all([access, current.ready]);

            return;
        }

        // An unwatch can arrive while even the folder's access check is in flight.
        const subscription: Subscription = { clientId, cwd: path, projectId: named, placedIn };
        this.put(key, subscription);

        try {
            subscription.ready = this.join(subscription, key, access);
            await subscription.ready;
        } finally {
            delete subscription.ready;

            if (subscription.watch === undefined && this.watches.get(clientId, key) === subscription) {
                this.watches.remove(clientId, key);
            }
        }
    }

    /* Notes that a client watches a folder of the machine before it is known where git for it runs, so it can still leave meanwhile. */
    expect(clientId: string, cwd: string): void {
        const path = hostFs.path.resolve(cwd);

        if (this.watches.get(clientId, path) === undefined) {
            this.put(path, { clientId, cwd: path, projectId: undefined, placedIn: null });
        }
    }

    /* Whether a client still watches a folder of the machine. */
    expects(clientId: string, cwd: string): boolean {
        return this.watches.get(clientId, hostFs.path.resolve(cwd)) !== undefined;
    }

    /*
     * Moves every watched folder of the machine to where git for it runs now, so none goes on here for a project that was
     * bound to an environment. One whose environment is not ready waits, and its client asks and reads why.
     */
    async placeAgain(placeOf: (cwd: string) => Promise<FsLookup>): Promise<void> {
        await Promise.all([...this.ofMachine].map((subscription) => this.move(subscription, placeOf)));
    }

    private async move(subscription: Subscription, placeOf: (cwd: string) => Promise<FsLookup>): Promise<void> {
        const { clientId, cwd } = subscription;
        const lookup = await placeOf(cwd);
        const placedIn = lookup.kind === 'ready' ? cacheKey(lookup.fs.place, cwd) : null;

        if (!this.ofMachine.has(subscription) || placedIn === subscription.placedIn) {
            return;
        }

        this.leave(subscription);
        subscription.placedIn = null;
        delete subscription.watch;

        try {
            if (lookup.kind === 'ready') {
                await onGit(gitExecutorOn(lookup.fs), async () => {
                    await this.watch(clientId, cwd);
                    // Its watch published nothing yet, so this run tells the client.
                    await this.status(cwd);
                });
            }
        } finally {
            this.sinks.to(clientId, { event: 'git.changed', payload: { cwd } });
        }
    }

    private put(key: string, subscription: Subscription): void {
        this.watches.remove(subscription.clientId, key);
        this.watches.put(subscription.clientId, key, subscription);

        // A key that is the plain path is a folder of the machine (`storedKey`).
        if (key === subscription.cwd) {
            this.ofMachine.add(subscription);
        }
    }

    private async join(subscription: Subscription, key: string, access: Promise<void> | undefined): Promise<void> {
        const { clientId, cwd } = subscription;
        const place = currentGit();
        const active = () => this.watches.get(clientId, key) === subscription;
        await access;

        if (!active()) {
            return;
        }

        const root = await this.rootOf(cwd);

        if (root === null || !active()) {
            return;
        }

        const spelled = await rootAsAsked(cwd, root);
        const rootKey = keyOf(place, root);
        const gitDirs = this.roots.has(rootKey) ? null : await this.prepared(place, root);

        if (!active()) {
            return;
        }

        this.renewPlace(place, root);
        const watch = this.roots.get(rootKey) ?? this.createWatch(place, root, gitDirs);
        subscription.watch = watch;
        watch.spelled.set(cwd, spelled);
        const cwds = watch.clients.get(clientId) ?? new Map<string, Subscription>();
        cwds.set(cwd, subscription);
        watch.clients.set(clientId, cwds);
    }

    unwatch(clientId: string, cwd: string): void {
        this.watches.remove(clientId, storedKey(currentGit().fs.place, gitPaths().resolve(cwd)));
    }

    /* The checkout root of a folder; git inside an environment is asked every time, since the remembered answers are of git on the machine. */
    private rootOf(cwd: string): Promise<string | null> {
        return gitOnMachine() ? this.checkouts.of(cwd) : repositoryRoot(cwd);
    }

    detachAll(clientId: string): void {
        this.watches.detachAll(clientId);
    }

    private prepared(place: GitExecutor, root: string): Promise<GitDirs | null> {
        const key = keyOf(place, root);
        const pending = this.preparing.get(key);
        if (pending !== undefined) {
            return pending;
        }
        const preparing = this.prepare(place, root).finally(() => this.preparing.delete(key));
        this.preparing.set(key, preparing);
        return preparing;
    }

    private async prepare(place: GitExecutor, root: string): Promise<GitDirs | null> {
        const key = keyOf(place, root);
        if ((await trackedFiles(root, this.now())) > MAX_TRACKED_FILES) {
            this.tooBig.add(key);
        } else {
            this.tooBig.delete(key);
        }
        // A linked worktree keeps its refs in the repository it came from, where a commit on its base or
        // upstream makes its ahead and behind move. Which paths there are its own is `movesStatus`.
        return await readGitDirs(root);
    }

    /* Moves the watch of a root onto the file guest git runs through now, when the one it was opened on is gone. */
    private renewPlace(place: GitExecutor, root: string): void {
        const watch = this.roots.get(keyOf(place, root));

        if (watch === undefined || watch.place.fs === place.fs) {
            return;
        }

        watch.place = place;
        GitStatusWatcher.closeWatchers(watch);
        watch.ended.clear();
        this.recover(watch.key);
    }

    private createWatch(place: GitExecutor, root: string, gitDirs: GitDirs | null): RootWatch {
        const key = keyOf(place, root);
        const paths = place.fs.path;
        const watch: RootWatch = {
            root,
            place,
            paths,
            key,
            dirs: gitDirs !== null && !gitDirs.common.startsWith(root + paths.sep) ? [root, gitDirs.common] : [root],
            gitDirs,
            refs: null,
            watchers: new Map(),
            ended: new Map(),
            touched: new Set(),
            // Nobody waits for a burst, and a status that failed is read again at the next one or when a person asks.
            settle: settled(this.seams, SETTLE_MS, () => bestEffort('Reading a changed checkout', this.flush(watch))),
            fingerprint: null,
            clients: new Map(),
            spelled: new Map()
        };
        this.roots.set(key, watch);
        if (this.isLive(key)) {
            this.open(watch);
        }
        return watch;
    }

    private leave(subscription: Subscription): void {
        const { watch, clientId, cwd } = subscription;

        if (watch === undefined) {
            return;
        }

        const cwds = watch.clients.get(clientId);
        cwds?.delete(cwd);
        if (cwds?.size === 0) {
            watch.clients.delete(clientId);
        }
        if (![...watch.clients.values()].some((others) => others.has(cwd))) {
            watch.spelled.delete(cwd);
        }
        if (watch.clients.size === 0 && this.roots.get(watch.key) === watch) {
            GitStatusWatcher.stop(watch);
            this.roots.delete(watch.key);
        }
    }

    /*
     * A status of the root, shared: a caller who comes while one runs waits for the run after it,
     * which every caller who came meanwhile shares, so nobody gets a status read before they asked.
     */
    private run(place: GitExecutor, root: string): Promise<GitStatus> {
        const key = keyOf(place, root);
        const flight = this.flights.get(key) ?? { current: null, queued: null };
        this.flights.set(key, flight);
        if (flight.queued !== null) {
            return flight.queued;
        }
        if (flight.current === null) {
            return this.start(place, root, flight);
        }
        const queued = flight.current
            .catch(() => undefined)
            .then(() => {
                flight.queued = null;
                return this.start(place, root, flight);
            });
        flight.queued = queued;
        return queued;
    }

    private start(place: GitExecutor, root: string, flight: Flight): Promise<GitStatus> {
        const key = keyOf(place, root);
        const current = onGit(place, () => this.timed(key, root)).finally(() => {
            flight.current = null;
            if (flight.queued === null && this.flights.get(key) === flight) {
                this.flights.delete(key);
            }
        });
        flight.current = current;
        return current;
    }

    /* Every run is timed: a slow one closes the watch of its root, a fast one opens it again. */
    private async timed(key: string, root: string): Promise<GitStatus> {
        const started = this.now();
        const read = await this.read(root);
        const took = this.now() - started;
        if (took > REFRESH_AFTER_MS && read.root !== null) {
            this.saveRefresh(key, root);
        }
        if (took > SLOW_STATUS_MS) {
            this.degrade(key);
        } else if (this.degraded.delete(key)) {
            this.recover(key);
        }
        const watch = this.roots.get(key);
        const live = read.root !== null && this.isLive(key) && (watch === undefined || watch.watchers.size === watch.dirs.length);
        const status = { ...read, live };

        if (watch === undefined) {
            return status;
        }

        watch.refs = status.root === null ? null : statusRefs(status);
        const fingerprint = JSON.stringify(status);

        if (fingerprint !== watch.fingerprint) {
            watch.fingerprint = fingerprint;
            this.publish(watch, (named, spell) => ({
                event: 'git.status',
                payload: { ...named, status: status.root === null ? status : { ...status, root: spell(status.root) } }
            }));
        }
        return status;
    }

    private saveRefresh(key: string, root: string): void {
        const last = this.refreshed.get(key);

        if (last !== undefined && this.now() - last < REFRESH_EVERY_MS) {
            return;
        }

        this.refreshed.set(key, this.now());
        void bestEffort('Saving the index refresh', this.refresh(root));
    }

    private publish(watch: RootWatch, frame: (named: { cwd: string; projectId?: string }, spell: (path: string) => string) => SessionEvent): void {
        for (const [clientId, cwds] of watch.clients) {
            for (const [cwd, { projectId }] of cwds) {
                const spelled = watch.spelled.get(cwd) ?? watch.root;
                this.sinks.to(
                    clientId,
                    frame({ cwd, ...(projectId === undefined ? {} : { projectId }) }, (path) => respell(path, watch.root, spelled, watch.paths))
                );
            }
        }
    }

    private isLive(key: string): boolean {
        if (this.tooBig.has(key)) {
            return false;
        }
        const since = this.degraded.get(key);
        if (since === undefined) {
            return true;
        }
        if (this.now() - since < DEGRADED_MS) {
            return false;
        }
        this.degraded.delete(key);
        return true;
    }

    private degrade(key: string): void {
        this.degraded.set(key, this.now());
        const watch = this.roots.get(key);
        if (watch !== undefined) {
            GitStatusWatcher.stop(watch);
        }
    }

    private recover(key: string): void {
        const watch = this.roots.get(key);

        if (watch !== undefined && watch.watchers.size !== watch.dirs.length && this.isLive(key)) {
            this.open(watch);
        }
    }

    private open(watch: RootWatch): void {
        // A linked worktree may still report changes while the common directory is unavailable.
        for (const dir of watch.dirs) {
            const ended = watch.ended.get(dir);

            if (!watch.watchers.has(dir) && (ended === undefined || this.now() - ended >= DEGRADED_MS)) {
                this.attach(watch, dir);
            }
        }
    }

    private attach(watch: RootWatch, dir: string): void {
        // The machine's folders have one platform watcher for everything that watches them (`SharedWatch`).
        if (watch.place.fs.place.kind === 'machine') {
            this.attachOnMachine(watch, dir);
        } else {
            this.attachInside(watch, dir, watch.place.fs);
        }
    }

    private attachInside(watch: RootWatch, dir: string, fs: ProjectFs): void {
        const isCurrent = (): boolean => watch.watchers.get(dir) === own;
        const own: Closable = {
            close: fs.watch(
                dir,
                { recursive: true },
                {
                    onChange: (burst: FsBurst) => {
                        if (isCurrent()) {
                            // What an overflow leaves out may be anything, which the root stands for.
                            const paths = burst.kind === 'overflow' ? [watch.root] : burst.changes.map(({ path }) => path);

                            paths.forEach((path) => watch.touched.add(path));
                            watch.settle.nudge();
                        }
                    },
                    onEnd: (error: ProjectFsError) => {
                        if (isCurrent()) {
                            console.warn(`Watching ${dir} inside its environment ended:`, error.message);
                            watch.ended.set(dir, this.now());
                            this.lost(watch, dir);
                        }
                    }
                }
            )
        };

        watch.watchers.set(dir, own);
    }

    private attachOnMachine(watch: RootWatch, dir: string): void {
        let watcher: DirectoryWatcher;
        try {
            watcher = this.seams.watch(dir, { recursive: supportsRecursive(this.platform) }, (_event, filename) => {
                if (watch.watchers.get(dir) !== watcher) {
                    return;
                }

                const name = typeof filename === 'string' ? filename : null;
                // A platform that reports no name could have touched anything under the directory.
                watch.touched.add(name === null ? dir : watch.paths.join(dir, name));
                watch.settle.nudge();
            });
        } catch {
            // A directory that cannot be watched leaves the panel on its refresh button.
            return;
        }

        watch.watchers.set(dir, watcher);

        watcher.on('error', () => {
            if (watch.watchers.get(dir) === watcher) {
                watcher.close();
                this.lost(watch, dir);
            }
        });
    }

    /* A lost stream could have missed any path. Refresh once, leaving retries to a client request. */
    private lost(watch: RootWatch, dir: string): void {
        watch.watchers.delete(dir);
        watch.touched.add(watch.root);
        watch.settle.nudge();
    }

    private async flush(watch: RootWatch): Promise<void> {
        const touched = [...watch.touched];
        watch.touched.clear();
        try {
            await this.followBurst(watch, touched);
        } catch (e) {
            if (!(e instanceof RunsInsideError)) {
                throw e;
            }
            // Its project went into an environment since. The panels ask once more and show why git does not run; no burst after this one can.
            GitStatusWatcher.stop(watch);
            this.publish(watch, (named) => ({ event: 'git.changed', payload: named }));
        }
    }

    private async followBurst(watch: RootWatch, touched: string[]): Promise<void> {
        if (touched.length === 0 || !(await onGit(watch.place, () => this.matters(watch, touched))) || this.roots.get(watch.key) !== watch) {
            return;
        }
        try {
            await this.run(watch.place, watch.root);
        } catch (e) {
            // Told after a failure too, so a client asks for the status itself and reads why there is none; `flush` tells of a refused start.
            if (!(e instanceof RunsInsideError)) {
                this.publishChange(watch, touched);
            }

            throw e;
        }
        this.publishChange(watch, touched);
    }

    private publishChange(watch: RootWatch, touched: string[]): void {
        // A diff reads the bytes, not the status, so it is told about a burst the status slept through.
        const { sep } = watch.paths;
        const broad =
            touched.length > MAX_CHANGED_PATHS ||
            touched.some((path) => path === watch.root || !isInside(watch.paths, watch.root, path) || path.split(sep).includes('.git'));
        const changed = broad ? null : touched.sort();
        this.publish(watch, (named, spell) => ({
            event: 'git.changed',
            payload: { ...named, ...(changed === null ? {} : { changedPaths: changed.map(spell) }) }
        }));
    }

    /* Whether a burst is worth a status run: a build writing into an ignored folder is not, and neither is another worktree's commit. */
    private async matters(watch: RootWatch, touched: string[]): Promise<boolean> {
        if (touched.includes(watch.root)) {
            return true;
        }
        if (touched.some((path) => isMetadata(path, watch.root, watch.paths) && movesStatus(path, watch.gitDirs, watch.refs, watch.paths))) {
            return true;
        }
        const tree = touched.filter((path) => !isMetadata(path, watch.root, watch.paths));
        if (tree.length === 0) {
            return false;
        }
        const ignored = await ignoredPaths(tree, watch.root);
        return tree.some((path) => !ignored.has(path));
    }

    private static stop(watch: RootWatch): void {
        watch.settle.stop();
        watch.ended.clear();
        GitStatusWatcher.closeWatchers(watch);
    }

    private static closeWatchers(watch: RootWatch): void {
        for (const [dir, watcher] of watch.watchers) {
            watch.watchers.delete(dir);
            watcher.close();
        }
    }
}
