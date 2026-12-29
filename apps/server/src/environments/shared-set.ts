import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CodedError } from '@adecore/agents';
import { isBelow, isWithin } from '@adecore/utils/path';
import type { EnvironmentCopies, EnvironmentCopy } from '@ruimte/contracts';
import { z } from 'zod';
import { writtenOnTheWay } from '../disk/machine-start.ts';
import { realOfNearest } from '../disk/real-path.ts';
import { JsonFileStore } from '../json-file-store.ts';
import { homeCatalog, USUAL_ITEMS, type HomeBase, type HomeItem } from './home-catalog.ts';
import { gitNotes, settingsText, sshNotes, type HomeNote } from './home-notes.ts';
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

const ACCOUNTS = 'accounts';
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

function overlaps(left: string, right: string): boolean {
    return isWithin(left, right) || isWithin(right, left);
}

/*
 * What of this machine goes into every environment as a copy: the agent accounts and what of the person's home folder is
 * on. One list for the machine; a project can leave out and add for itself alone. Only a person on this machine changes it,
 * and it is kept in a file of its own under `$RUIMTE_HOME`, never in the project, which a process inside can write. A file
 * that is there and will not read copies nothing, since it may say that a key stays out, and is never written over.
 */
export class SharedSet {
    private readonly options: SharedSetOptions;
    private readonly store: JsonFileStore<File>;
    private readonly unreadable: string | null;
    private file: File;

    constructor(options: SharedSetOptions) {
        this.options = options;
        this.store = new JsonFileStore(options.path, FileSchema, 'nothing is copied into an environment until it does');
        const read = this.store.read();

        this.file = read ?? {};
        this.unreadable =
            read === null && options.path !== undefined && existsSync(options.path)
                ? `${options.path} cannot be read, so nothing is copied into an environment. Repair or remove the file and restart Ruimte.`
                : null;
    }

    /* Whether an account's folder goes inside for a project. */
    sharesAccount(projectId: string, folder: string): boolean {
        return this.unreadable === null && this.isOn(accountId(folder), projectId);
    }

    /* The files and folders of the home folder that are on for a project and there, for its environment to copy. */
    async homeOf(projectId: string): Promise<EnvironmentHomeCopy[]> {
        if (this.unreadable !== null) {
            return [];
        }

        const copies = await Promise.all(
            this.homeItems(projectId)
                .filter((item) => this.isOn(item.id, projectId))
                .flatMap((item) =>
                    item.paths.map(async ({ host, at, skip }): Promise<EnvironmentHomeCopy | null> => {
                        const refused = !existsSync(host) || (await this.isKept(host)) || (await writtenBelow(host)) !== null;

                        return refused ? null : { item: item.id, host, at, skip: [...skip] };
                    })
                )
        );

        return copies.filter((copy) => copy !== null);
    }

    /* The list as a client shows it, for the machine or for one project. */
    async list(projectId: string | null): Promise<EnvironmentCopies> {
        const items = this.homeItems(projectId);
        const copied = items.filter((item) => this.isOn(item.id, projectId)).flatMap((item) => item.paths.map((path) => path.host));

        return {
            ...(this.unreadable === null ? {} : { unreadable: this.unreadable }),
            items: [
                this.entry(ACCOUNTS, projectId, { kind: 'accounts', paths: [] }),
                ...this.accounts().map(({ title, folder }) => this.entry(accountId(folder), projectId, { kind: 'account', title, paths: [folder] })),
                ...(await Promise.all(
                    items.map(async (item) => ({
                        ...this.entry(item.id, projectId, {
                            kind: item.group === null ? ('own' as const) : ('home' as const),
                            ...(item.group === null ? {} : { group: item.group }),
                            paths: item.paths.map((path) => path.host)
                        }),
                        ...(item.group === null && this.scope(projectId).own.includes(item.paths[0]!.at) ? { removable: true } : {}),
                        notes: await this.notesOf(item, copied)
                    }))
                ))
            ]
        };
    }

    /* What a person chose for the machine, or for one project. A choice equal to what it would be anyway is not kept, so it follows the machine's from then on. */
    set(projectId: string | null, id: string, on: boolean): void {
        const known =
            id === ACCOUNTS || this.accounts().some(({ folder }) => accountId(folder) === id) || this.homeItems(projectId).some((item) => item.id === id);

        if (!known) {
            throw new CodedError('environment-copy-unknown', 'This is not on the list of what is copied');
        }

        const { own, items } = this.scope(projectId);
        // The choice for all accounts replaces the ones made for each.
        const others = Object.fromEntries(Object.entries(items).filter(([key]) => key !== id && !(id === ACCOUNTS && key.startsWith(ACCOUNT))));
        const without = this.with(projectId, { own, items: others });

        this.write(isOn(without, id, projectId) === on ? without : this.with(projectId, { own, items: { ...others, [id]: on } }));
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
        if (await this.isKept(host)) {
            throw new CodedError(
                'environment-copy-refused',
                `${host} holds agent accounts or the data of Ruimte itself. Accounts have a place of their own on this list`
            );
        }

        const at = relative(home, host).split(sep).join('/');
        const listed = this.homeItems(projectId).find((item) => item.paths.some((known) => known.host === host || known.at === at));

        if (listed !== undefined) {
            throw new CodedError('environment-copy-refused', `${host} is on the list already`);
        }

        const { own, items } = this.scope(projectId);

        if (own.length >= MAX_OWN) {
            throw new CodedError('environment-copy-refused', `No more than ${MAX_OWN} files and folders can be added`);
        }

        this.write(this.with(projectId, { items, own: [...own, at] }));
    }

    remove(projectId: string | null, id: string): void {
        const { own, items } = this.scope(projectId);

        if (!id.startsWith(OWN) || !own.includes(id.slice(OWN.length))) {
            throw new CodedError('environment-copy-unknown', 'This is not on the list of what is copied');
        }

        const kept = Object.fromEntries(Object.entries(items).filter(([key]) => key !== id));

        this.write(this.with(projectId, { items: kept, own: own.filter((at) => at !== id.slice(OWN.length)) }));
    }

    private entry(id: string, projectId: string | null, item: Omit<EnvironmentCopy, 'id' | 'on' | 'paths' | 'machine'> & { paths: string[] }): EnvironmentCopy {
        return {
            ...item,
            id,
            on: this.isOn(id, projectId),
            ...(projectId === null ? {} : { machine: this.isOn(id, null) }),
            paths: item.paths.map((path) => ({ path, there: existsSync(path) }))
        };
    }

    /* Every item of the home folder on offer, a person's own last, the machine's before the project's. */
    private homeItems(projectId: string | null): { id: string; group: HomeItem['group'] | null; paths: HomeItem['paths'] }[] {
        const own = new Set([...this.scope(null).own, ...(projectId === null ? [] : this.scope(projectId).own)]);

        return [
            ...homeCatalog(this.options),
            ...[...own].map((at) => ({ id: `${OWN}${at}`, group: null, paths: [{ host: join(this.options.home, ...at.split('/')), at, skip: [] }] }))
        ];
    }

    private accounts(): SharedAccount[] {
        const byFolder = new Map(this.options.accounts().map((account) => [resolve(account.folder), account]));

        return [...byFolder.values()].filter((account) => existsSync(account.folder));
    }

    private isOn(id: string, projectId: string | null): boolean {
        return isOn(this.file, id, projectId);
    }

    /* Whether a path holds, or lies in, what is never copied from here: `$RUIMTE_HOME` and the accounts, whose history stays. */
    private async isKept(host: string): Promise<boolean> {
        const kept = [this.options.ruimteHome, ...this.options.accounts().map(({ folder }) => folder)];
        const real = await realOfNearest(host);

        for (const folder of kept) {
            if (overlaps(resolve(folder), host) || overlaps(await realOfNearest(resolve(folder)), real)) {
                return true;
            }
        }

        return false;
    }

    private async notesOf(item: { id: string; paths: HomeItem['paths'] }, copied: readonly string[]): Promise<HomeNote[]> {
        const { home } = this.options;
        const [first, second] = item.paths.map((path) => path.host);

        if (item.id === 'git') {
            const files = [first!, join(second!, 'config')];

            return (await Promise.all(files.map(async (file) => gitNotes(await settingsText(file), dirname(file), copied, home)))).flat();
        }

        return item.id === 'ssh' ? sshNotes(await settingsText(join(first!, 'config')), first!, copied, home) : [];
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

function writtenBelow(host: string): Promise<string | null> {
    // One that cannot be judged counts as written.
    return writtenOnTheWay(host).catch(() => host);
}

function chosen(scope: Scope | undefined, id: string): boolean | undefined {
    return scope?.items[id] ?? (id.startsWith(ACCOUNT) ? scope?.items[ACCOUNTS] : undefined);
}

/* What a project chose, else what the machine did, else what an item is by default. */
function isOn(file: File, id: string, projectId: string | null): boolean {
    const own = id.startsWith(OWN) ? id.slice(OWN.length) : null;
    const machine =
        chosen(file.machine, id) ??
        (own === null ? id === ACCOUNTS || id.startsWith(ACCOUNT) || USUAL_ITEMS.has(id) : (file.machine?.own.includes(own) ?? false));

    if (projectId === null) {
        return machine;
    }

    const project = file.projects?.[projectId];

    return chosen(project, id) ?? ((own !== null && project?.own.includes(own) === true) || machine);
}
