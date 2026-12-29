import { KeyedSerializer } from '@adecore/utils/async';
import type { LanguageServerId } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import type { PlaceKey } from '../disk/place-key.ts';
import type { InsideServers } from './inside-server-place.ts';
import { sameHome, type InsideHome, type LanguageInside } from './inside.ts';
import { isOpenIn, type ProjectLanguage } from './project-language.ts';
import type { ServerPlace } from './server-place.ts';
import type { SharedDocument } from './server.ts';

/* What following a project needs of the host, which owns its documents and what clients hear. */
export interface FollowedHost {
    openProjects(): Iterable<ProjectLanguage>;
    isOpen(project: ProjectLanguage): boolean;
    /* The place a project runs in now. */
    placeAt(projectId: string, folder: string): ServerPlace;
    /* Keeps servers that are ending in reach of whoever has to stop them all, until the work is done. */
    whileEnding(project: ProjectLanguage, work: () => Promise<unknown>): Promise<void>;
    clearDiagnostics(project: ProjectLanguage, document: SharedDocument, kind: LanguageServerId): void;
    /* Gives every open document the servers it has now, under the hold on build code as it is now. */
    judgeAgain(project: ProjectLanguage): Promise<void>;
    announce(project: ProjectLanguage, kind: LanguageServerId): Promise<void>;
    syncWatcher(projectId: string): void;
    sqlChanged(projectId: string): Promise<void>;
}

/* Keeps the servers of every open project where the project runs, as its environment comes and goes and a person links or unlinks it. */
export class PlaceFollower {
    private readonly inside: LanguageInside;
    private readonly servers: InsideServers;
    private readonly host: FollowedHost;
    /* One at a time per project. */
    private readonly turns = new KeyedSerializer();
    private readonly unhear: () => void;

    constructor(inside: LanguageInside, servers: InsideServers, host: FollowedHost) {
        this.inside = inside;
        this.servers = servers;
        this.host = host;
        this.unhear = inside.onChange((key) => this.placeChanged(key));
    }

    close(): void {
        this.unhear();
    }

    /* Waits until an open project that was just linked or unlinked has its servers where it runs now, so no answer is about the place it left. */
    async settle(project: ProjectLanguage): Promise<void> {
        if (!sameHome(project.place.home, this.inside.homeOf(project.projectId))) {
            await this.turns.run(project.projectId, () => this.follow(project));
        }
    }

    /* A server that is there now starts for the documents that wait for it; any other tells the clients where it stands. */
    programsChanged(project: ProjectLanguage, servers: readonly LanguageServerId[]): void {
        for (const id of servers) {
            const server = project.servers.get(id);

            if (server === undefined || server.documentCount === 0) {
                continue;
            }
            if (server.state === 'stopped' && this.servers.standing(project.projectId, id).kind === 'there') {
                void bestEffort('start a server its environment has now', server.ensureStarted());
            } else {
                void bestEffort('tell the clients where a server inside stands', this.host.announce(project, id));
            }
        }
    }

    /* An environment became ready or stopped being so, or a project was linked or unlinked, which every open project it is about follows. */
    private placeChanged(key: PlaceKey): void {
        for (const project of this.host.openProjects()) {
            if (project.place.home?.key === key || this.inside.homeOf(project.projectId)?.key === key) {
                void bestEffort(
                    'follow an environment that came or went',
                    this.turns.run(project.projectId, () => this.follow(project))
                );
            }
        }
    }

    private async follow(project: ProjectLanguage): Promise<void> {
        const home = this.inside.homeOf(project.projectId);

        if (!this.host.isOpen(project)) {
            return;
        }
        if (!sameHome(project.place.home, home)) {
            await this.moveServers(project);
        } else if (project.place.home !== null) {
            await this.followInside(project, project.place.home);
        }
    }

    /*
     * The folder of an open project was linked to an environment, to another one, or unlinked. No server goes on where the
     * project no longer runs: each ends there, and only then does every open document, whose path and text stay as they are,
     * get the servers of the place it runs in now.
     */
    private async moveServers(project: ProjectLanguage): Promise<void> {
        const left: ProjectLanguage = { ...project, servers: new Map(project.servers) };
        const served = new Map([...project.documents.values()].map((document) => [document, document.kinds]));
        const place = this.host.placeAt(project.projectId, project.folder);

        project.watcher?.close();
        project.servers.clear();
        Object.assign(project, { place, watcher: null });
        this.servers.forget(project.projectId);
        for (const document of served.keys()) {
            document.kinds = [];
        }
        await this.host.whileEnding(left, () =>
            Promise.all([...left.servers.values()].map((server) => bestEffort('stop a server where its project no longer runs', server.stop())))
        );
        for (const [document, kinds] of served) {
            document.reported = undefined;
            for (const kind of isOpenIn(project, document) ? kinds : []) {
                this.host.clearDiagnostics(project, document, kind);
            }
        }
        if (!this.host.isOpen(project)) {
            return;
        }
        await this.host.judgeAgain(project);
        for (const kind of left.servers.keys()) {
            await this.host.announce(project, kind);
        }
    }

    /*
     * The servers of a project after its environment came or went. Gone, they say so and nothing starts, since asking the
     * environment could make it ready again. Back, everything read of it is read anew: which servers it has, what each
     * document needs, the hold on build code and the watch, which went with it. A server that went down with the
     * environment starts again however short it had run, which is no loop of its own making.
     */
    private async followInside(project: ProjectLanguage, home: InsideHome): Promise<void> {
        const { place } = project;
        const reason = place.files.notReady();

        if (!this.host.isOpen(project)) {
            return;
        }
        project.watcher?.close();
        project.watcher = null;
        if (reason !== null) {
            this.servers.lost(place, home, reason);
            return;
        }
        this.host.syncWatcher(project.projectId);
        // Before the look starts what is down: a file the environment turns out not to show has no server to wait for.
        await this.host.judgeAgain(project);
        if (this.host.isOpen(project)) {
            await place.look();
        }
        if (!this.host.isOpen(project)) {
            return;
        }
        await bestEffort('tell the servers of an environment that is back what the SQL is read against', this.host.sqlChanged(project.projectId));
        for (const server of project.servers.values()) {
            if (server.documentCount > 0) {
                void bestEffort('start a server of an environment that is back', server.state === 'crashed' ? server.restart() : server.ensureStarted());
            }
        }
    }
}
