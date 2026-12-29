import { fileExists } from '@adecore/utils/fs';
import { initialIconOf, type ProjectIcon, type ProjectNameSource, type ProjectSetIconPayload, type ProjectSummary } from '@ruimte/contracts';
import { hostFs } from '../disk/host-fs.ts';
import { pathsOf } from '../disk/path-flavor.ts';
import type { ProjectFs } from '../disk/project-fs.ts';
import { insideWorktreeRootsOf, locationKey, type InsideLocation, type ProjectFsSource } from '../environments/location.ts';
import { existsIn } from './project-disk.ts';
import { documentPathInFolder, removeIconFiles, writeIconFile } from './project-files.ts';
import { IdentityCache, servedIcon, type DerivedIcon } from './project-identity.ts';
import type { RegistryEntry } from './project-registry.ts';
import { decodeViewIcon } from './view-icons.ts';

export function isIconFile(filename: string): boolean {
    return filename.startsWith('icon.');
}

export function sameIcon(left: ProjectIcon | null, right: ProjectIcon | null): boolean {
    return left === right || (left !== null && right !== null && left.kind === right.kind && left.value === right.value);
}

/* Every root a file request of the project may reach a worktree in; while its instance is not ready, only the one known without asking git inside. */
async function worktreeRootsOf(files: ProjectFsSource, location: InsideLocation, folder: string, fs: ProjectFs | null): Promise<string[]> {
    return fs === null ? [files.worktreeRootOf(locationKey(location), folder)] : insideWorktreeRootsOf(fs, folder, files.worktreeRootOf);
}

/* What a project looks like in a client's list: the name and color from its file, and the icon chosen there or found in its folder. */
export class ProjectSummaries {
    private readonly scratchFolder: string;
    private readonly identity = new IdentityCache();
    private files: ProjectFsSource | null = null;

    constructor(scratchFolder: string) {
        this.scratchFolder = scratchFolder;
    }

    /* Where the projects that live in an environment are reached, once the environments are wired. */
    useFiles(files: ProjectFsSource): void {
        this.files = files;
    }

    async summarize(entry: RegistryEntry): Promise<ProjectSummary> {
        if (entry.location != null) {
            return this.summarizeInside(entry, entry.location);
        }
        const available = await fileExists(documentPathInFolder(entry.folder));
        const image = (await this.identity.resolve(entry.folder)).icon;
        const icon: ProjectIcon = entry.icon ?? (image ? imageIcon(image) : initialIconOf(entry.name));
        return {
            projectId: entry.projectId,
            name: entry.name,
            color: entry.color,
            folder: entry.folder,
            lastOpenedAt: entry.lastOpenedAt,
            closedAt: entry.closedAt ?? null,
            available,
            icon,
            nameSource: nameSourceOf(entry.name, entry.folder),
            ...(entry.folder === this.scratchFolder ? { scratch: true } : {})
        };
    }

    /*
     * A project that lives in an environment: unavailable while its instance is not ready, which is known without
     * reaching inside. Its icon is the one its file chose, else one its folder there declares, read through the
     * instance's files while it is ready, else its initial.
     */
    private async summarizeInside(entry: RegistryEntry, location: NonNullable<RegistryEntry['location']>): Promise<ProjectSummary> {
        const files = this.files;
        const ready = files !== null && files.readyAt(location);
        if (!ready) {
            // A running instance nothing made ready yet becomes so, and the list hears it then; a stopped one stays stopped.
            files?.prepareAt(location);
        }
        const fs = ready ? files.fsAt(location) : null;
        const available = fs !== null && (await existsIn(fs, documentPathInFolder(entry.folder)).catch(() => false));
        const image = !available || entry.icon ? null : (await this.identity.resolve(entry.folder, fs).catch(() => EMPTY_IDENTITY)).icon;
        return {
            projectId: entry.projectId,
            name: entry.name,
            color: entry.color,
            folder: entry.folder,
            lastOpenedAt: entry.lastOpenedAt,
            closedAt: entry.closedAt ?? null,
            available,
            icon: entry.icon ?? (image ? imageIcon(image) : initialIconOf(entry.name)),
            nameSource: nameSourceOf(entry.name, entry.folder),
            location: {
                environment: location.environment,
                instance: location.instance,
                title: location.title,
                ...(files === null ? {} : { worktreeRoots: await worktreeRootsOf(files, location, entry.folder, fs) })
            }
        };
    }

    /* The folder is looked at again on the next summary, whatever the cache holds. */
    invalidate(folder: string): void {
        this.identity.invalidate(folder);
    }

    /*
     * Writes or removes `<folder>/.ruimte/icon.<ext>`. The bytes are checked against their own
     * magic, never the MIME the client claims, so a file that is not an image never lands there.
     */
    async setImage(folder: string, image: ProjectSetIconPayload['image'], fs: ProjectFs = hostFs): Promise<void> {
        if (image === null) {
            await removeIconFiles(folder, fs);
        } else {
            const { bytes, variant } = decodeViewIcon(image.base64);
            await writeIconFile(folder, variant.ext, bytes, fs);
        }
        this.invalidate(folder);
    }

    async iconFile(entry: RegistryEntry | undefined, theme: 'light' | 'dark'): Promise<{ path: string; mime: string } | null> {
        // An image inside an environment is not served from the machine's disk: its path there is another file here.
        if (!entry || entry.icon || entry.location != null) {
            return null;
        }
        const icon = (await this.identity.resolve(entry.folder)).icon;
        const served = icon ? await servedIcon(entry.folder, icon, theme) : null;
        return served === null ? null : { path: served.path, mime: served.mime };
    }

    /*
     * The bytes of the image a project shows, judged and read on the file system it lives on: for a project inside an
     * environment through its instance, held to the same size, magic bytes and SVG rules as one on the machine. Null
     * while that instance is not ready.
     */
    async iconImage(entry: RegistryEntry | undefined, theme: 'light' | 'dark'): Promise<{ mime: string; bytes: Uint8Array } | null> {
        if (!entry || entry.icon) {
            return null;
        }
        const location = entry.location ?? null;
        const files = this.files;
        if (location !== null && (files === null || !files.readyAt(location))) {
            return null;
        }
        const fs = location === null || files === null ? hostFs : files.fsAt(location);
        const icon = (await this.identity.resolve(entry.folder, fs)).icon;
        const served = icon ? await servedIcon(entry.folder, icon, theme, fs) : null;
        return served === null ? null : { mime: served.mime, bytes: served.bytes };
    }
}

const EMPTY_IDENTITY = { icon: null, unresolved: true } as const;

function imageIcon(icon: DerivedIcon): ProjectIcon {
    return { kind: 'image', value: icon.from, version: icon.version };
}

/* A name that still matches the folder's is the folder's, even one typed by hand: nothing on disk says otherwise. */
function nameSourceOf(name: string, folder: string): ProjectNameSource {
    return name === pathsOf(folder).basename(folder) ? 'folder' : 'chosen';
}
