import type { LanguageServerId } from '@ruimte/contracts';
import { errorText } from '../error-text.ts';
import type { InsideHome, LanguageInside, WantedProgram } from './inside.ts';

/* A project inside, as far as looking for its servers goes. */
export interface InsideProject {
    projectId: string;
    folder: string;
    inside: Pick<InsideHome, 'title'>;
}

/* Where a server of a project inside stands, as the last look at its environment left it; `unknown` until one looked for it. */
export type ProgramStanding = { kind: 'unknown' | 'there' | 'missing' } | { kind: 'unreachable'; reason: string };

type Looked = { kind: 'unreachable'; reason: string } | { kind: 'looked'; programs: ReadonlyMap<LanguageServerId, boolean> };

interface InsideProgramsDeps {
    exec: LanguageInside['exec'];
    /* Every server that could run for a project with this folder, and what it runs there. */
    wanted(folder: string): WantedProgram[];
    /* A look, or an environment that went, moved where these servers stand. */
    changed(projectId: string, servers: readonly LanguageServerId[]): void;
}

const NOTHING_LOOKED: Looked = { kind: 'looked', programs: new Map() };

/*
 * Which language servers the environments of projects inside have. A look asks the login PATH there. One that was under
 * way when the environment went says nothing about the one that comes back, so its answer is dropped.
 */
export class InsidePrograms {
    private readonly deps: InsideProgramsDeps;
    /* Per project; an environment that went puts a new entry in place, which is how a look under way knows it is late. */
    private readonly projects = new Map<string, { last: Looked }>();

    constructor(deps: InsideProgramsDeps) {
        this.deps = deps;
    }

    standing(projectId: string, server: LanguageServerId): ProgramStanding {
        return standingIn(this.projects.get(projectId)?.last ?? NOTHING_LOOKED, server);
    }

    /* Looks for every server the project could run. */
    async look(project: InsideProject): Promise<void> {
        await this.find(project, this.deps.wanted(project.folder));
    }

    /* Looks for one server, as a start does. */
    async has(project: InsideProject, server: LanguageServerId): Promise<boolean> {
        await this.find(
            project,
            this.deps.wanted(project.folder).filter((wanted) => wanted.server === server)
        );

        return this.standing(project.projectId, server).kind === 'there';
    }

    /* The environment is no longer ready. */
    lost(project: InsideProject, reason: string): void {
        const before = this.projects.get(project.projectId)?.last ?? NOTHING_LOOKED;
        const entry = { last: before };

        this.projects.set(project.projectId, entry);
        this.settle(project, entry, unreachable(project, reason));
    }

    forget(projectId: string): void {
        this.projects.delete(projectId);
    }

    private async find(project: InsideProject, wanted: readonly WantedProgram[]): Promise<void> {
        if (wanted.length === 0) {
            return;
        }

        const entry = this.projects.get(project.projectId) ?? { last: NOTHING_LOOKED };
        let next: (last: Looked) => Looked;

        this.projects.set(project.projectId, entry);
        try {
            const exec = await this.deps.exec(project.projectId, project.folder);
            const found = await exec.find(wanted);

            next = (last) => ({
                kind: 'looked',
                programs: new Map([...(last.kind === 'looked' ? last.programs : []), ...wanted.map(({ server }) => [server, found.has(server)] as const)])
            });
        } catch (error) {
            next = () => unreachable(project, errorText(error));
        }
        if (this.projects.get(project.projectId) === entry) {
            this.settle(project, entry, next(entry.last));
        }
    }

    private settle(project: InsideProject, entry: { last: Looked }, next: Looked): void {
        const before = entry.last;

        entry.last = next;
        const moved = this.deps
            .wanted(project.folder)
            .map(({ server }) => server)
            .filter((server) => !sameStanding(standingIn(before, server), standingIn(next, server)));

        if (moved.length > 0) {
            this.deps.changed(project.projectId, moved);
        }
    }
}

function unreachable(project: InsideProject, reason: string): Looked {
    return { kind: 'unreachable', reason: `${project.inside.title} is not ready: ${reason}` };
}

function standingIn(looked: Looked, server: LanguageServerId): ProgramStanding {
    if (looked.kind === 'unreachable') {
        return looked;
    }

    const there = looked.programs.get(server);

    return { kind: there === undefined ? 'unknown' : there ? 'there' : 'missing' };
}

function sameStanding(one: ProgramStanding, other: ProgramStanding): boolean {
    return one.kind === other.kind && (one.kind !== 'unreachable' || other.kind !== 'unreachable' || one.reason === other.reason);
}
