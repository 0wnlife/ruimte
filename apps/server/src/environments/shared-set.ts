import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isBelow } from '@adecore/utils/path';
import { z } from 'zod';
import { JsonFileStore } from '../json-file-store.ts';
import { homeCatalog, type HomeBase, type HomeItem } from './home-catalog.ts';
import { HomePaths, type JudgedItem, type OfferedItem } from './home-paths.ts';
import type { EnvironmentHomeCopy } from './provider.ts';

const ScopeSchema = z.object({
    // What a person turned on or off against what it would be, by item id.
    items: z.record(z.string(), z.boolean()).default({}),
    // Files and folders of their own, relative to the home folder, with `/`.
    own: z.array(z.string()).default([])
});
type Scope = z.infer<typeof ScopeSchema>;

const FileSchema = z.object({ machine: ScopeSchema.optional(), projects: z.record(z.string(), ScopeSchema).optional() });
type File = z.infer<typeof FileSchema>;

/* The id of every account at once, those still to come included. */
export const ACCOUNTS = 'accounts';
const ACCOUNT = 'account:';
const OWN = 'own:';
const MAX_OWN = 100;
const NONE: Scope = { items: {}, own: [] };

export interface SharedAccount {
    kind: string;
    title: string;
    folder: string;
}

export interface SharedSetOptions extends HomeBase {
    path?: string;
    /* `$RUIMTE_HOME`, which is never copied: it holds the machine's own keys. */
    ruimteHome: string;
    accounts(): readonly SharedAccount[];
}

function accountId(folder: string): string {
    return `${ACCOUNT}${createHash('sha256').update(resolve(folder)).digest('hex').slice(0, 12)}`;
}

/*
 * What a person chose to have in every environment as a copy: the agent accounts and what of their home folder is on. One
 * list for the machine; a project can leave out and add for itself alone. Only a person on this machine changes it, and it
 * is kept in a file of its own under `$RUIMTE_HOME`, never in the project, which a process inside can write. A file that is
 * there and will not read copies nothing, since it may say that a key stays out, and is never written over. Whether a path
 * may be copied is for `HomePaths` to say, and `copies-list.ts` makes of it what a client shows.
 */
export class SharedSet {
    private readonly options: SharedSetOptions;
    readonly home: string;
    readonly paths: HomePaths;
    /* Why nothing is copied: the file is there and will not read. */
    readonly unreadable: string | null;
    private readonly store: JsonFileStore<File>;
    private readonly catalog: readonly HomeItem[];
    private file: File;

    constructor(options: SharedSetOptions) {
        this.options = options;
        this.home = options.home;
        this.catalog = homeCatalog(options);
        this.paths = new HomePaths({ ruimteHome: options.ruimteHome, accountFolders: () => options.accounts().map(({ folder }) => folder) });
        this.store = new JsonFileStore(options.path, FileSchema, 'nothing is copied into an environment until it does');
        const read = this.store.read();

        this.file = read ?? {};
        this.unreadable =
            read === null && options.path !== undefined && existsSync(options.path)
                ? `${options.path} cannot be read, so nothing is copied into an environment. Repair or remove the file and restart Ruimte.`
                : null;
    }

    /* Whether an account goes inside for a project; one whose folder is not known follows the choice for all of them. */
    sharesAccount(projectId: string, folder: string | null): boolean {
        return this.unreadable === null && this.isOn(folder === null ? ACCOUNTS : accountId(folder), projectId);
    }

    /* The files and folders of the home folder that are on for a project and there, for its environment to copy. */
    async homeOf(projectId: string): Promise<EnvironmentHomeCopy[]> {
        if (this.unreadable !== null) {
            return [];
        }

        return (await this.judged(projectId)).flatMap((item) =>
            item.paths.filter(({ copied }) => copied).map(({ path: { host, at, skip } }) => ({ item: item.id, host, at, skip: [...skip] }))
        );
    }

    /* Every item of the home folder with what becomes of it, a person's own last. */
    judged(projectId: string | null): Promise<JudgedItem[]> {
        return this.paths.judge(this.offered(projectId));
    }

    isOn(id: string, projectId: string | null): boolean {
        return this.isOnIn(this.file, id, projectId);
    }

    /* The accounts of this machine whose folder is there. */
    accounts(): (SharedAccount & { id: string })[] {
        const byFolder = new Map(this.options.accounts().map((account) => [resolve(account.folder), account]));

        return [...byFolder.values()].filter(({ folder }) => existsSync(folder)).map((account) => ({ ...account, id: accountId(account.folder) }));
    }

    /* Whether an item was added by the person in this very list, the machine's or the project's, so it can be removed there. */
    owns(projectId: string | null, id: string): boolean {
        return id.startsWith(OWN) && this.scope(projectId).own.includes(id.slice(OWN.length));
    }

    /* What a person chose for the machine, or for one project. A choice equal to what it would be anyway is not kept, so it follows the machine's from then on. */
    set(projectId: string | null, id: string, on: boolean): void {
        const known = [{ id: ACCOUNTS }, ...this.accounts(), ...this.offered(projectId)].some((item) => item.id === id);

        if (!known) {
            throw new CodedError('environment-copy-unknown', 'This is not on the list of what is copied');
        }

        const { own, items } = this.scope(projectId);
        // The choice for all accounts replaces the ones made for each.
        const others = Object.fromEntries(Object.entries(items).filter(([key]) => key !== id && !(id === ACCOUNTS && key.startsWith(ACCOUNT))));
        const without = this.with(projectId, { own, items: others });

        this.write(this.isOnIn(without, id, projectId) === on ? without : this.with(projectId, { own, items: { ...others, [id]: on } }));
    }

    /* Adds a file or folder of the person's own, for the machine or for one project, turned on. */
    async add(projectId: string | null, path: string): Promise<void> {
        const { home } = this.options;
        const typed = path === '~' || /^~[/\\]/.test(path) ? join(home, path.slice(1)) : path;

        if (!isAbsolute(typed)) {
            throw new CodedError('environment-copy-refused', 'Give the whole path of a file or folder');
        }

        const host = resolve(typed);

        if (!isBelow(home, host)) {
            throw new CodedError('environment-copy-refused', `Only what is in your home folder ${home} can be copied`);
        }
        if (!existsSync(host)) {
            throw new CodedError('environment-copy-refused', `${host} is not there`);
        }
        if (await this.paths.isKept(host)) {
            throw new CodedError(
                'environment-copy-refused',
                `${host} holds agent accounts or the data of Ruimte itself. Accounts have a place of their own on this list`
            );
        }

        const at = relative(home, host).split(sep).join('/');
        const listed = this.offered(projectId).find((item) => item.paths.some((known) => known.host === host || known.at === at));

        if (listed !== undefined) {
            throw new CodedError('environment-copy-refused', `${host} is on the list already`);
        }

        const { own, items } = this.scope(projectId);

        if (own.length >= MAX_OWN) {
            throw new CodedError('environment-copy-refused', `No more than ${MAX_OWN} files and folders can be added`);
        }

        // It may have been turned off while it was on the machine's list, which is no choice about this one.
        this.write(this.with(projectId, { items: withoutKey(items, `${OWN}${at}`), own: [...own, at] }));
    }

    remove(projectId: string | null, id: string): void {
        const { own, items } = this.scope(projectId);

        if (!this.owns(projectId, id)) {
            throw new CodedError('environment-copy-unknown', 'This is not on the list of what is copied');
        }

        this.write(this.with(projectId, { items: withoutKey(items, id), own: own.filter((at) => at !== id.slice(OWN.length)) }));
    }

    /* Every item of the home folder on offer, a person's own last, the machine's before the project's. */
    private offered(projectId: string | null): OfferedItem[] {
        const own = new Set([...this.scope(null).own, ...(projectId === null ? [] : this.scope(projectId).own)]);
        const items = [
            ...this.catalog,
            ...[...own].map((at) => ({ id: `${OWN}${at}`, group: null, paths: [{ host: join(this.home, ...at.split('/')), at, skip: [] }], settings: [] }))
        ];

        return items.map((item) => ({ ...item, on: this.isOn(item.id, projectId) }));
    }

    /* What a project chose, else what the machine did, else what an item is by default. */
    private isOnIn(file: File, id: string, projectId: string | null): boolean {
        const own = id.startsWith(OWN) ? id.slice(OWN.length) : null;
        const machine = chosen(file.machine, id) ?? (own === null ? this.isUsual(id) : (file.machine?.own.includes(own) ?? false));

        if (projectId === null) {
            return machine;
        }

        const project = file.projects?.[projectId];

        return chosen(project, id) ?? ((own !== null && project?.own.includes(own) === true) || machine);
    }

    private isUsual(id: string): boolean {
        return id === ACCOUNTS || id.startsWith(ACCOUNT) || this.catalog.some((item) => item.id === id && item.group === 'usual');
    }

    private scope(projectId: string | null): Scope {
        return (projectId === null ? this.file.machine : this.file.projects?.[projectId]) ?? NONE;
    }

    private with(projectId: string | null, scope: Scope): File {
        if (projectId === null) {
            return { ...this.file, machine: scope };
        }

        const { [projectId]: _before, ...others } = this.file.projects ?? {};
        const empty = scope.own.length === 0 && Object.keys(scope.items).length === 0;

        return { ...this.file, projects: empty ? others : { ...others, [projectId]: scope } };
    }

    /* A choice that cannot be written down is not made. */
    private write(file: File): void {
        if (this.unreadable !== null) {
            throw new CodedError('environment-copies-unreadable', this.unreadable);
        }

        this.store.write(file);
        this.file = file;
    }
}

function withoutKey(items: Scope['items'], id: string): Scope['items'] {
    return Object.fromEntries(Object.entries(items).filter(([key]) => key !== id));
}

function chosen(scope: Scope | undefined, id: string): boolean | undefined {
    return scope?.items[id] ?? (id.startsWith(ACCOUNT) ? scope?.items[ACCOUNTS] : undefined);
}
