import { ToolRefusal } from '@adecore/agents/context';
import { isAgentKind, isCanvasView, nodeChats, viewChats, type CanvasNodeKind, type ProjectContent, type ProjectView } from '@ruimte/contracts';
import { placesOf } from '../projects/project-index.ts';
import type { AgentHost } from './host.ts';
import { reachableLines, reachedPlace, SETTING_LINE } from './reach.ts';
import { mayMessage, onOneMainCanvas, type TalkPlace, type TalkTies } from './talk-rule.ts';
import { isTied, messageBlock, ownPlace, standingAt, talkPlace, tiesOf } from './talk.ts';

type TargetHost = Pick<AgentHost, 'projects' | 'lineage' | 'hiddenAgents' | 'reach' | 'talk'>;

/* What a message to an id would reach: an agent, or the kind of a node that has none. */
type TargetKind = 'agent' | CanvasNodeKind;

interface MessageTarget {
    projectId: string;
    content: ProjectContent;
    kind: TargetKind;
}

function kindInViews(views: readonly ProjectView[], id: string): TargetKind | null {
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

/*
 * The id in one project; null where the project has no such id. An agent that stands in no view is there
 * only for the one that started it and for whoever it wrote to.
 */
function targetIn(host: TargetHost, projectId: string, content: ProjectContent, nodeId: string, ties: TalkTies): MessageTarget | null {
    const hidden = isTied(ties) && host.hiddenAgents?.get(nodeId)?.projectId === projectId;
    const kind = kindInViews(content.views, nodeId) ?? (hidden ? 'agent' : null);

    return kind === null ? null : { projectId, content, kind };
}

const LISTS = [
    'see\tnode_list\tlists the nodes of a canvas with their ids',
    'see\tview_list\tlists the views of this project, a terminal or chat of its own among them'
];

/* A target in the project the call works in, for a caller the rule about places does not hold. */
export async function targetInProject(host: TargetHost, caller: string, projectId: string, nodeId: string): Promise<MessageTarget> {
    const content = await host.projects.read(projectId);
    const target = targetIn(host, projectId, content, nodeId, tiesOf(host, caller, nodeId, false));

    if (target === null) {
        throw new ToolRefusal('unknown-node', `${nodeId} is no terminal or chat of this project`, LISTS);
    }

    return target;
}

const OPENED_BY = 'once a person points you at it with # in a message, or while agents on this machine may reach all open projects';
const FROM_MAIN_CANVAS =
    'from a main canvas itself you message the terminals and chats on it and on its canvases, the agent that started you, an agent you started and any agent that sent you a message';
const FROM_CANVAS =
    'from a canvas you message the terminals and chats on it, the agent that started you, an agent you started and any agent that sent you a message';

/*
 * The one answer for an id that is nowhere and for one the caller may not message outside its own project
 * and main canvas, so it never tells that something it may not reach exists.
 */
function unknownTarget(from: TalkPlace, nodeId: string, project: string | undefined, reachesAll: boolean): ToolRefusal {
    const what = `${nodeId} is no terminal or chat ${project === undefined ? '' : `of project ${project} `}you can message`;

    if (from.mainCanvas?.itself === true) {
        return new ToolRefusal('unknown-node', `${what}; ${FROM_MAIN_CANVAS}`, LISTS);
    }

    if (from.canvasId !== null && from.mainCanvas === null) {
        return new ToolRefusal('unknown-node', `${what}; ${FROM_CANVAS}`, LISTS);
    }

    if (reachesAll) {
        return new ToolRefusal('unknown-node', what, LISTS);
    }

    const outside = from.canvasId === null ? 'outside your project' : 'on another canvas of your main canvas';

    return new ToolRefusal('unknown-node', `${what}; you message one ${outside} ${OPENED_BY}`, [...LISTS, SETTING_LINE]);
}

/* Why the rule keeps back a message to an agent of the caller's own project or main canvas, naming what would let it through. */
function outOfTalk(from: TalkPlace, to: TalkPlace, nodeId: string): ToolRefusal {
    if (onOneMainCanvas(from, to)) {
        const where = to.mainCanvas?.itself === true ? 'on your main canvas itself' : 'on another canvas of your main canvas';

        return new ToolRefusal('not-on-your-canvas', `${nodeId} is ${where}; you message it ${OPENED_BY}`, [SETTING_LINE]);
    }

    const reach = from.mainCanvas?.itself === true ? FROM_MAIN_CANVAS : FROM_CANVAS;

    return new ToolRefusal('not-on-your-canvas', `${nodeId} is not on your canvas; ${reach}`, [
        `see\tnode_list view ${from.canvasId}\tlists the nodes of your canvas with their ids`
    ]);
}

/*
 * The project a message of an agent goes to, found by the id alone, since a message names its sender
 * without a project. Checked at every call, so what counts is where both stand now. `project` is the field
 * of that name, which picks one where two projects hold the id.
 */
export async function messageReach(host: TargetHost, caller: string, nodeId: string, project: string | undefined): Promise<MessageTarget> {
    const own = ownPlace(host, caller).projectId;
    const from = talkPlace(host, caller);
    const reachesAll = host.reach?.enabled() === true;
    const known = await host.talk.projects();
    const isKnown = (projectId: string): boolean => projectId === own || known.some((candidate) => candidate.projectId === projectId);

    if (project !== undefined && reachesAll && !isKnown(project)) {
        // The refusal of every other tool that takes `project`, which lists the projects there are.
        await reachedPlace(host, caller, project);
    }

    const ties = tiesOf(host, caller, nodeId, reachesAll);
    const placing = host.talk.placing(nodeId);
    // One in the caller's own project is the one it means, as in every tool without `project`.
    const candidates = project !== undefined ? [project] : placing.includes(own) ? [own] : placing;
    const found: MessageTarget[] = [];
    let refusal = unknownTarget(from, nodeId, project, reachesAll);

    for (const projectId of candidates.filter(isKnown)) {
        let content: ProjectContent;

        try {
            content = await host.projects.read(projectId);
        } catch (e) {
            if (projectId === own) {
                throw e;
            }

            // Another copy may still be the one that takes it; only who may message this one hears that it is there.
            if (isTied(ties) || ties.pointedAt) {
                refusal = new ToolRefusal('project-unreadable', `${nodeId} is in a project this machine cannot read now`);
            }

            continue;
        }

        const target = targetIn(host, projectId, content, nodeId, ties);

        if (target === null) {
            continue;
        }

        const to = standingAt(host, projectId, placesOf(content.views).get(nodeId) ?? null);

        // What has no agent in the caller's own project goes on to the refusal that says so, since a `#` would not help there.
        if (mayMessage(from, to, ties) || (projectId === own && target.kind !== 'agent')) {
            found.push(target);
        } else if (target.kind === 'agent' && ((projectId === own && from.canvasId !== null) || onOneMainCanvas(from, to))) {
            refusal = outOfTalk(from, to, nodeId);
        }
    }

    if (found.length === 0) {
        throw refusal;
    }

    const isOpen = (projectId: string): boolean => projectId === own || known.some((candidate) => candidate.projectId === projectId && candidate.open);
    const inReach = found.filter(({ projectId }) => messageBlock(host, nodeId, { own: projectId === own, open: isOpen(projectId) }, ties) !== 'closed');
    const open = inReach.filter(({ projectId }) => isOpen(projectId));
    // An answer also reaches a copy under Recent, which is meant only where no open one is left.
    const meant = open.length > 0 ? open : inReach;
    const [first, ...others] = meant;

    if (first === undefined) {
        throw new ToolRefusal('project-not-open', `${nodeId} is in a project that is not open on this machine; a person opens it first`);
    }

    if (others.length > 0) {
        throw new ToolRefusal(
            'project-required',
            `${nodeId} stands in more than one project; name the one you mean with project`,
            reachableLines(known.filter((candidate) => meant.some(({ projectId }) => projectId === candidate.projectId)))
        );
    }

    return first;
}
