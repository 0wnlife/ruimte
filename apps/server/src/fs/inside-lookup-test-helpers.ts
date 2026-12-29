import { join } from 'node:path';
import { insideOnlyFrom, insideOwnerOf, readInsideOnly } from '../disk/inside-path.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { projectKey } from '../disk/place-key.ts';
import type { FsLookup } from '../disk/project-fs.ts';
import { MountedFs } from '../environments/mounted-fs.ts';
import { PathMap } from '../environments/path-map.ts';
import { FakeProjectFs } from '../testing/fake-project-fs.ts';
import { provideInsidePlaces } from './inside-lookup.ts';
import { insidePlaces } from './inside-place.ts';

/* A project whose folder an environment shows at `/workspaces/app`, with its worktrees at `/workspaces/app.worktrees` there only. */
export interface FakeInsideProject {
    guest: FakeProjectFs;
    /* A path inside as the machine writes it. */
    at(path: string): string;
    /* Why nothing inside can be reached from here on; null once it can again. */
    refuse(reason: string | null): void;
    /* Takes the project away from the lookups of this process. */
    stop(): void;
}

export function fakeInsideProject(projectId: string, folder: string, files: Record<string, string>): FakeInsideProject {
    const key = projectKey(projectId);
    const guest = new FakeProjectFs().seed(files);
    const fs = new MountedFs(guest, { life: 1, paths: new PathMap(key, [{ host: folder, inside: '/workspaces/app' }]), title: 'Box' });
    const at = (path: string): string => insideOnlyFrom(key, path.split('/').filter(Boolean));
    let refusal: string | null = null;
    const lookup = (): FsLookup => (refusal === null ? { kind: 'ready', fs } : { kind: 'not-ready', reason: refusal });

    return {
        guest,
        at,
        refuse: (reason) => {
            refusal = reason;
        },
        stop: provideInsidePlaces(
            insidePlaces({
                work: {
                    ownerOf: (path) => (readInsideOnly(path)?.owner === insideOwnerOf(key) ? projectId : null),
                    of: async () => lookup(),
                    now: lookup,
                    worktreeFoldersOf: () => [at('/workspaces/app.worktrees')]
                },
                folderOf: (asked) => (asked === projectId ? folder : null),
                projectOfFolder: (asked) => (asked === folder ? projectId : null),
                holdersOf: () => [],
                worktreesOf: async () => [],
                home: new MachineHome(join(folder, 'no-home'))
            })
        )
    };
}
