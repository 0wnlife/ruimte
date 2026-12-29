import { ToolRefusal } from '@adecore/agents/context';
import { answerQuestion } from '@adecore/agents/coordination';
import type { ActionHandlers } from '@ruimte/actions';
import { externalActorTitle } from '../agent-calls/external-caller.ts';
import { field } from '../agent-calls/host.ts';
import { messageReach, messageTarget, unknownTarget } from '../agent-calls/talk.ts';
import { refuseOtherMachine } from '../canvas/remote-node.ts';
import { titleIn } from '../projects/project-index.ts';
import { hostService, type ServerActionContext } from './context.ts';

/* A target in the project the call works in, for a caller the rule about places does not hold. */
async function targetInPlace({ host, place }: ServerActionContext, nodeId: string) {
    const content = await host.projects.read(place.projectId);
    const kind = messageTarget(content.views, nodeId);

    if (kind === null) {
        throw unknownTarget(nodeId, 'of this project');
    }

    return { projectId: place.projectId, content, kind };
}

export const agentActions: ActionHandlers<ServerActionContext> = {
    'agent.answer': async ({ nodeId, requestId, answer, answers }, { actor, context }) => {
        const { host } = context;
        const caller = actor.id;
        if (nodeId === caller) {
            throw new ToolRefusal('self-answer', `${nodeId} is you; answer is for a question an agent you opened asks`);
        }
        /* Only an agent the caller opened, as the daemon wrote it down: a line would let two agents answer
           for each other, and an empty chat made with node new is a person's to use. */
        if ((host.agents?.startedBy(nodeId) ?? null) !== caller) {
            throw new ToolRefusal('not-yours', `${nodeId} is not a node you opened; you only answer the questions of an agent you opened yourself`);
        }
        const requests = hostService(context, 'requests', 'no-agent', `${nodeId} runs no chat on this machine that could ask anything`);
        answerQuestion(requests, nodeId, requestId, { answer, answers });
        return { output: { nodeId, requestId } };
    },
    'agent.alert': async ({ text }, { actor, context }) => {
        // Reading the place refuses a caller no project places.
        void context.place;
        context.host.messages.alert(actor.id, text);
        return { output: { nodeId: actor.id } };
    },
    'agent.notify': async ({ nodeId, text }, { actor, context }) => {
        const { host, place } = context;
        const caller = actor.id;
        if (nodeId === caller) {
            throw new ToolRefusal('self-notify', `${nodeId} is you; a node needs no message to itself`);
        }

        /* An agent is held to where it stands and who it knows (`mayMessage`). A person's client elsewhere is
           held to the project its credential reached instead, which the route checked. */
        const { projectId, content, kind } =
            actor.kind === 'agent' ? await messageReach(host, caller, nodeId, context.project) : await targetInPlace(context, nodeId);
        if (kind !== 'agent') {
            throw new ToolRefusal('not-an-agent', `${nodeId} is a ${kind} node; only a terminal or a chat has an agent that could read a message`);
        }
        refuseOtherMachine(host, nodeId);

        const hiddenTitle = host.hiddenAgents?.get(caller)?.node.title;
        // A caller of another project is named with its project, so a person reading along knows where the message came from.
        const own = context.external === undefined && place.projectId !== projectId ? await host.projects.read(place.projectId) : null;
        const fromTitle =
            context.external !== undefined
                ? externalActorTitle(context.external)
                : own === null
                  ? (hiddenTitle ?? titleIn(content.views, caller) ?? '')
                  : `${hiddenTitle ?? titleIn(own.views, caller) ?? ''} in ${own.name}`;

        const delivery = await host.messages.notify({
            projectId,
            targetId: nodeId,
            from: caller,
            fromTitle: field(fromTitle),
            text
        });

        const title = (host.hiddenAgents?.get(nodeId)?.node.title ?? titleIn(content.views, nodeId) ?? '').replace(/\s+/g, ' ').trim();

        return { output: { nodeId, at: delivery.at, detail: delivery.detail, ...(title === '' ? {} : { title }) } };
    }
};
