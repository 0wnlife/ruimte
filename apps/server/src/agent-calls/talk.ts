import { ToolRefusal } from '@adecore/agents/context';
import {
    isAgentKind,
    isCanvasView,
    nodeChats,
    viewChats,
    type CanvasNodeKind,
    type MainCanvas,
    type ProjectContent,
    type ProjectView
} from '@ruimte/contracts';
import { placesOf } from '../projects/project-index.ts';
import type { Reference } from '../projects/references.ts';
import { locatedPlace, type AgentHost } from './host.ts';
import { reachableLines, reachedPlace, SETTING_LINE, type ReachableProject } from './reach.ts';

/* Where one end of a message stands. Chats is a project like any other here: the chats without a project share it. */
export interface TalkPlace {
    projectId: string;
    /* The canvas it stands on; null for a view of its own. */
    canvasId: string | null;
    /* The main canvas that canvas stands on; null for none. */
    mainCanvasId: string | null;
}

/* What ties the sender to this one receiver, wherever either stands. */
export interface TalkTies {
    /* One of the two started the other. */
    related: boolean;
    /* The receiver sent the sender a message before. */
    answers: boolean;
    /* A person pointed the sender at the receiver with `#`. */
    pointedAt: boolean;
    /* The machine lets agents reach all open projects. */
    reachesAll: boolean;
}

function onOneCanvas(from: TalkPlace, to: TalkPlace): boolean {
    return from.canvasId !== null && from.canvasId === to.canvasId && from.projectId === to.projectId;
}

function onOneMainCanvas(from: TalkPlace, to: TalkPlace): boolean {
    return from.mainCanvasId !== null && from.mainCanvasId === to.mainCanvasId;
}

/* Whether an agent may send another one a message. The one place that says so; every way to message another agent asks it. */
export function mayMessage(from: TalkPlace, to: TalkPlace, ties: TalkTies): boolean {
    if (ties.related || ties.answers) {
        return true;
    }

    const opened = ties.pointedAt || ties.reachesAll;

    if (from.canvasId !== null) {
        return onOneCanvas(from, to) || (onOneMainCanvas(from, to) && opened);
    }

    return from.projectId === to.projectId || opened;
}

/* A project of this machine as a message finds it: Chats and the ones under Recent are among them. */
export interface TalkProject extends ReachableProject {
    /* Outside Recent. */
    open: boolean;
}

/* What the rule asks the daemon. */
export interface TalkHost {
    projects(): Promise<TalkProject[]>;
    /* Every project that places this id; two checkouts of one repository place the same ones. */
    placing(nodeId: string): string[];
    /* Whether `senderId` ever sent `receiverId` a message. */
    wroteTo(senderId: string, receiverId: string): boolean;
    /* Whether a person pointed the caller at this very id with `#`, in whatever project it stands. It opens messages and nothing else. */
    pointedAt(callerId: string, nodeId: string): boolean;
    /* The main canvas a canvas stands on; null for none. */
    mainCanvasOf(projectId: string, canvasId: string): Pick<MainCanvas, 'id' | 'members'> | null;
}

type RuleHost = {
    projects: Pick<AgentHost['projects'], 'locate'>;
    lineage: Pick<AgentHost['lineage'], 'madeBy'>;
    talk: Pick<TalkHost, 'wroteTo' | 'pointedAt' | 'mainCanvasOf'>;
};

function standingAt(host: Pick<RuleHost, 'talk'>, projectId: string, canvasId: string | null): TalkPlace {
    return { projectId, canvasId, mainCanvasId: canvasId === null ? null : (host.talk.mainCanvasOf(projectId, canvasId)?.id ?? null) };
}

/*
 * Where an agent stands when it sends: its own place, and for an agent that stands nowhere the place of
 * the one that started it, since it works for that one.
 */
export function talkPlace(host: RuleHost, nodeId: string): TalkPlace {
    const seen = new Set<string>();
    let place = locatedPlace(host.projects, nodeId);
    let current = nodeId;

    while (place.standing === 'hidden' && !seen.has(current)) {
        seen.add(current);
        const opener = host.lineage.madeBy(current);
        const above = opener === null ? null : host.projects.locate(opener);

        if (opener === null || above === null) {
            break;
        }

        place = above;
        current = opener;
    }

    return standingAt(host, place.projectId, place.canvasId);
}

function tiesOf(host: RuleHost, caller: string, nodeId: string, reachesAll: boolean): TalkTies {
    return {
        related: host.lineage.madeBy(nodeId) === caller || host.lineage.madeBy(caller) === nodeId,
        answers: host.talk.wroteTo(nodeId, caller),
        pointedAt: host.talk.pointedAt(caller, nodeId),
        reachesAll
    };
}

/*
 * A reference a person makes with `#`, with what it opens for this chat. `readsElsewhere` says whether the
 * chat may read in the project it stands in. Null when the chat could do nothing with it.
 */
export function talkReference(host: RuleHost, chatId: string, reference: Reference, reachesAll: boolean, readsElsewhere: boolean): Reference | null {
    const own = host.projects.locate(chatId);
    const readable = reference.project === undefined || readsElsewhere;
    const agent = reference.kind === 'chat' || reference.kind === 'terminal';
    let messageable = false;

    if (own !== null && agent) {
        const to = standingAt(host, reference.project ?? own.projectId, reference.canvas?.id ?? null);

        // The message that carries this reference is not in the thread yet.
        messageable = mayMessage(talkPlace(host, chatId), to, { ...tiesOf(host, chatId, reference.id, reachesAll), pointedAt: true });
    }

    if (!readable && !messageable) {
        return null;
    }

    return { ...reference, ...(readable ? {} : { unreadable: true }), ...(agent && !messageable ? { unmessageable: true } : {}) };
}

/* What a message to this id would reach: an agent, the kind of a node that has none, or null where the project has no such id. */
export function messageTarget(views: readonly ProjectView[], id: string): 'agent' | CanvasNodeKind | null {
    for (const view of views) {
        if (view.id === id && view.kind === 'terminal') {
            return 'agent';
        }
        if (viewChats(view).some((chat) => chat.id === id)) {
            return 'agent';
        }
        const node = isCanvasView(view)
            ? view.nodes.find((candidate) => candidate.id === id || nodeChats(candidate).some((chat) => chat.id === id))
            : undefined;
        if (node) {
            return isAgentKind(node.kind) ? 'agent' : node.kind;
        }
    }

    return null;
}

export function unknownTarget(nodeId: string, where: string): ToolRefusal {
    return new ToolRefusal('unknown-node', `${nodeId} is no terminal or chat ${where}`, [
        'see\tnode_list\tlists the nodes of a canvas with their ids',
        'see\tview_list\tlists the views of this project, a terminal or chat of its own among them'
    ]);
}

const OPENED_BY = 'once a person points you at it with # in a message, or while agents on this machine may reach all open projects';

/* Why the rule keeps this message back, naming what would let it through. */
function outOfTalk(from: TalkPlace, to: TalkPlace, nodeId: string): ToolRefusal {
    if (from.canvasId === null) {
        return new ToolRefusal('not-in-your-project', `${nodeId} is not in your project; you message it ${OPENED_BY}`, [SETTING_LINE]);
    }

    if (onOneMainCanvas(from, to)) {
        return new ToolRefusal('not-on-your-canvas', `${nodeId} is on another canvas of your main canvas; you message it ${OPENED_BY}`, [SETTING_LINE]);
    }

    return new ToolRefusal(
        'not-on-your-canvas',
        `${nodeId} is not on your canvas; from a canvas you message the terminals and chats on it, the agent that started you, an agent you started and any agent that sent you a message`,
        [`see\tnode_list view ${from.canvasId}\tlists the nodes of your canvas with their ids`]
    );
}

interface MessageReach {
    projectId: string;
    content: ProjectContent;
    kind: 'agent' | CanvasNodeKind;
}

/*
 * The project a message of an agent goes to, found by the id alone, since a message names its sender
 * without a project. Checked at every call, so what counts is where both stand now. `project` is the field
 * of that name, which picks one where two projects hold the id.
 */
export async function messageReach(
    host: Pick<AgentHost, 'projects' | 'lineage' | 'hiddenAgents' | 'reach' | 'talk'>,
    caller: string,
    nodeId: string,
    project: string | undefined
): Promise<MessageReach> {
    const own = locatedPlace(host.projects, caller).projectId;
    const from = talkPlace(host, caller);
    const known = await host.talk.projects();

    if (project !== undefined && project !== own && !known.some((candidate) => candidate.projectId === project)) {
        // The refusals of every other tool that takes `project`: the switch that is off, or the projects there are.
        await reachedPlace(host, caller, project);
    }

    const ties = tiesOf(host, caller, nodeId, host.reach?.enabled() === true);
    const tied = ties.related || ties.answers;
    const hidden = host.hiddenAgents?.get(nodeId);
    const placing = host.talk.placing(nodeId);
    // One in the caller's own project is the one it means, as in every tool without `project`.
    const candidates = project !== undefined ? [project] : placing.includes(own) ? [own] : placing;
    const found: MessageReach[] = [];
    let refusal = unknownTarget(nodeId, project === undefined ? 'you can message' : `of project ${project}`);

    for (const projectId of candidates) {
        const content = await host.projects.read(projectId);
        // An agent that stands nowhere is there only for the one that started it and for whoever it wrote to.
        const kind = messageTarget(content.views, nodeId) ?? (hidden?.projectId === projectId && tied ? 'agent' : null);

        if (kind === null) {
            continue;
        }

        const to = standingAt(host, projectId, placesOf(content.views).get(nodeId) ?? null);

        if (mayMessage(from, to, ties)) {
            found.push({ projectId, content, kind });
        } else {
            refusal = outOfTalk(from, to, nodeId);
        }
    }

    if (found.length === 0) {
        throw refusal;
    }

    // A project under Recent takes only what an answer or a started agent is owed, which waits there until it opens.
    const inReach = found.filter(
        ({ projectId }) => projectId === own || tied || known.some((candidate) => candidate.projectId === projectId && candidate.open)
    );
    const [first, ...others] = inReach;

    if (first === undefined) {
        throw new ToolRefusal('project-not-open', `${nodeId} is in a project that is not open on this machine; a person opens it first`);
    }

    if (others.length > 0) {
        throw new ToolRefusal(
            'project-required',
            `${nodeId} stands in more than one project; name the one you mean with project`,
            reachableLines(known.filter((candidate) => inReach.some(({ projectId }) => projectId === candidate.projectId)))
        );
    }

    return first;
}

/* A terminal or chat an agent may message on another canvas of its main canvas: where it is, never what is in it. */
interface MainCanvasAgent {
    id: string;
    kind: 'chat' | 'terminal';
    title: string;
    canvas: string;
}

/* Those agents while the machine lets agents reach all open projects; without that only a person's `#` names one. */
export async function mainCanvasAgents(host: Pick<AgentHost, 'projects' | 'lineage' | 'reach' | 'talk'>, caller: string): Promise<MainCanvasAgent[]> {
    const from = host.reach?.enabled() === true ? talkPlace(host, caller) : null;
    const members = from?.canvasId == null ? [] : (host.talk.mainCanvasOf(from.projectId, from.canvasId)?.members ?? []);
    const others = members.filter((member) => member.projectId !== from?.projectId || member.viewId !== from.canvasId);

    if (others.length === 0) {
        return [];
    }

    const open = new Set((await host.talk.projects()).filter((project) => project.open).map((project) => project.projectId));
    const agents: MainCanvasAgent[] = [];

    for (const { projectId, viewId } of others.filter((member) => open.has(member.projectId))) {
        const canvas = (await host.projects.read(projectId)).views.find((view) => view.id === viewId);

        if (canvas === undefined || !isCanvasView(canvas)) {
            continue;
        }

        // A node bound to another machine takes no message.
        for (const node of canvas.nodes.filter((candidate) => candidate.machine === undefined)) {
            const on = { canvas: canvas.name };

            if (node.kind === 'terminal') {
                agents.push({ id: node.id, kind: 'terminal', title: node.title, ...on });
            }

            agents.push(...nodeChats(node).map((chat) => ({ id: chat.id, kind: 'chat' as const, title: chat.name, ...on })));
        }
    }

    return agents;
}
