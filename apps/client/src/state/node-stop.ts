import { chatStateOf } from '@adecore/agents-react/chat';
import type { ChatStatuses } from '@adecore/agents-react/state';
import { endpointKey, endpointOfNode } from '@/state/keys';
import type { StatusOf } from '@/state/sessions';

type StopInfo = Parameters<typeof chatStateOf>[0];

/*
 * What the last turn of a chat stopped on, which its status leaves out: such a chat reads idle like one that finished.
 * It holds until the next turn opens, whoever looked at it meanwhile.
 */
export type NodeStop = { state: 'failed'; kind: string } | ({ state: 'paused'; limit: NonNullable<StopInfo['limit']> } & Pick<StopInfo, 'resumeAt'>);

export function chatStop(info: StopInfo | undefined): NodeStop | null {
    if (info === undefined) {
        return null;
    }

    const state = chatStateOf(info);

    if (state === 'paused' && info.limit !== undefined) {
        return { state, limit: info.limit, ...(info.resumeAt === undefined ? {} : { resumeAt: info.resumeAt }) };
    }

    // A machine from before `failure` leaves it out, and its chats keep reading as they did.
    return state === 'failed' && info.failure !== undefined ? { state, kind: info.failure.kind } : null;
}

export function nodeStop(node: StatusOf, chats: ChatStatuses, endpointId: string): NodeStop | null {
    if (node.kind !== 'chat' && node.kind !== 'design') {
        return null;
    }

    return chatStop(chats[endpointKey(endpointOfNode(node, endpointId), node.id)]?.info);
}

/* A usage limit is announced as one, and an overload as a finished turn, as the machine tells a phone (`push/service.ts`). */
export function stoppedOnUsage(stop: NodeStop | null): boolean {
    return stop?.state === 'paused' && stop.limit.kind === 'usage';
}

export function stoppedOnError(stop: NodeStop | null): boolean {
    return stop?.state === 'failed' && stop.kind !== 'overload';
}

export function sameStop(one: NodeStop | null, other: NodeStop | null): boolean {
    if (one?.state === 'failed') {
        return other?.state === 'failed' && one.kind === other.kind;
    }

    if (one?.state === 'paused') {
        return (
            other?.state === 'paused' && one.resumeAt === other.resumeAt && one.limit.kind === other.limit.kind && one.limit.resetsAt === other.limit.resetsAt
        );
    }

    return other === null;
}
