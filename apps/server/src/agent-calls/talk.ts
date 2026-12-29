import { isSameCanvas, type MainCanvas } from '@ruimte/contracts';
import type { IndexedPlace } from '../projects/project-index.ts';
import { locatedPlace, type AgentHost } from './host.ts';
import type { ReachableProject } from './reach.ts';
import type { TalkPlace, TalkTies } from './talk-rule.ts';

/* A project of this machine as a message finds it: Chats and the ones under Recent are among them. */
export interface TalkProject extends ReachableProject {
    /* Outside Recent. */
    open: boolean;
}

/* What the rule asks the daemon. */
export interface TalkHost {
    projects(): Promise<TalkProject[]>;
    /* `open` of one project, for the note in front of a message, which is worded without waiting. */
    isOpen(projectId: string): boolean;
    /*
     * Where an agent stands, in the open project of those that place it: a copy under Recent may be known first and
     * stands on no main canvas. Null for an id nothing places.
     */
    standing(nodeId: string): IndexedPlace | null;
    /* Every project that places this id; two checkouts of one repository place the same ones. */
    placing(nodeId: string): string[];
    /* Whether `senderId` ever sent `receiverId` a message. */
    wroteTo(senderId: string, receiverId: string): boolean;
    /* Whether a person pointed the caller at this very id with `#`, in whatever project it stands. It opens messages and nothing else. */
    pointedAt(callerId: string, nodeId: string): boolean;
    /* The main canvas a canvas stands on, or whose own nodes it holds; null for none. */
    mainCanvasOf(projectId: string, canvasId: string): Pick<MainCanvas, 'id' | 'members' | 'ground'> | null;
}

export type RuleHost = {
    projects: Pick<AgentHost['projects'], 'machineOfNode'>;
    lineage: Pick<AgentHost['lineage'], 'startedBy'>;
    talk: Pick<TalkHost, 'standing' | 'wroteTo' | 'pointedAt' | 'mainCanvasOf'>;
};

/* The caller's own place, for everything the rule asks; refused for one no project places. */
export function ownPlace(host: { talk: Pick<TalkHost, 'standing'> }, caller: string): IndexedPlace {
    return locatedPlace({ locate: (nodeId) => host.talk.standing(nodeId) }, caller);
}

export function standingAt(host: { talk: Pick<TalkHost, 'mainCanvasOf'> }, projectId: string, canvasId: string | null): TalkPlace {
    const on = canvasId === null ? null : host.talk.mainCanvasOf(projectId, canvasId);

    if (canvasId === null || on === null) {
        return { projectId, canvasId, mainCanvas: null };
    }

    const itself = on.ground !== undefined && isSameCanvas(on.ground, { projectId, viewId: canvasId });

    return { projectId, canvasId, mainCanvas: { id: on.id, itself } };
}

/*
 * Where an agent stands when it sends: its own place, and for an agent that stands nowhere the place of
 * the one that started it, since it works for that one.
 */
export function talkPlace(host: RuleHost, nodeId: string): TalkPlace {
    const seen = new Set<string>();
    let place = ownPlace(host, nodeId);
    let current = nodeId;

    while (place.standing === 'hidden' && !seen.has(current)) {
        seen.add(current);
        const opener = host.lineage.startedBy(current);
        const above = opener === null ? null : host.talk.standing(opener);

        if (opener === null || above === null) {
            break;
        }

        place = above;
        current = opener;
    }

    return standingAt(host, place.projectId, place.canvasId);
}

/* An empty chat or terminal an agent made with `node_new` is a person's to use, so only one it started as an agent is related. */
export function tiesOf(host: RuleHost, caller: string, nodeId: string, reachesAll: boolean): TalkTies {
    return {
        related: host.lineage.startedBy(nodeId) === caller || host.lineage.startedBy(caller) === nodeId,
        answers: host.talk.wroteTo(nodeId, caller),
        pointedAt: host.talk.pointedAt(caller, nodeId),
        reachesAll
    };
}

/* A tie of the two agents themselves, which counts wherever they stand and whatever a person opened. */
export function isTied(ties: TalkTies): boolean {
    return ties.related || ties.answers;
}

/*
 * What keeps an agent the rule allows from taking a message: its project is under Recent, or it runs on
 * another machine. Null when nothing does. A project under Recent still takes what an answer or a started
 * agent is owed, which waits there until it opens.
 */
export function messageBlock(
    host: Pick<RuleHost, 'projects'>,
    nodeId: string,
    project: { own: boolean; open: boolean },
    ties: TalkTies
): 'closed' | 'other-machine' | null {
    if (!project.own && !project.open && !isTied(ties)) {
        return 'closed';
    }

    return host.projects.machineOfNode(nodeId) === null ? null : 'other-machine';
}
