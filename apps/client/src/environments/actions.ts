import { messageOf } from '@adecore/ui';
import type { EnvironmentInfo, EnvironmentStatus } from '@ruimte/contracts';
import i18next from 'i18next';
import { environmentStatusOf, useEnvironments, type EnvironmentAction } from '@/environments/state';
import { defaultProjectStore, isScratchProject } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { pool, transportFor } from '@/transport';
import type { Transport } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';

export interface EnvironmentOwner {
    endpointId: string;
    projectId: string;
}

/* The project on screen, unless it is the Chats project, which has no folder to run anything in. */
export function environmentProject(): EnvironmentOwner | null {
    const { current, currentEndpointId } = defaultProjectStore.getState();
    if (current === null || currentEndpointId === null || isScratchProject(current)) {
        return null;
    }
    return { endpointId: currentEndpointId, projectId: current.projectId };
}

/* Environments are newer than 0.18.0, so an older machine is never asked. */
export function machineHasEnvironments(endpointId: string): boolean {
    return machineAnswers(pool.statusOf(endpointId), 'environment.status');
}

function linkOf(owner: EnvironmentOwner | null): Transport | null {
    return owner === null || !machineHasEnvironments(owner.endpointId) ? null : transportFor(owner.endpointId);
}

/* What the project could run in, and which of those fit it; rejects on a machine without environments, so the dialog says the list failed. */
export async function listEnvironments(owner: EnvironmentOwner): Promise<{ environments: EnvironmentInfo[]; fitting: string[] }> {
    const link = machineAnswers(pool.statusOf(owner.endpointId), 'environment.list') ? transportFor(owner.endpointId) : null;
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    return link.request('environment.list', { projectId: owner.projectId });
}

const FAILED_TOAST = 'environment-failed:';

export function failedToastId(owner: EnvironmentOwner): string {
    return `${FAILED_TOAST}${owner.endpointId}:${owner.projectId}`;
}

export function isFailedToast(id: string): boolean {
    return id.startsWith(FAILED_TOAST);
}

/* Only a change into `failed` says so, and only for the project on screen; one toast per project, replaced by the next. */
export function announceFailure(owner: EnvironmentOwner, previous: EnvironmentStatus | null, status: EnvironmentStatus): void {
    const open = environmentProject();
    if (
        status.state !== 'failed' ||
        previous?.state === 'failed' ||
        open === null ||
        open.endpointId !== owner.endpointId ||
        open.projectId !== owner.projectId
    ) {
        return;
    }
    useToasts.getState().show({
        id: failedToastId(owner),
        kind: 'error',
        title: i18next.t('shell:environment.failed'),
        ...(status.detail === undefined ? {} : { description: status.detail })
    });
}

export function receiveStatus(endpointId: string, status: EnvironmentStatus): void {
    const previous = environmentStatusOf(endpointId, status.projectId);
    useEnvironments.getState().setStatus(endpointId, status);
    announceFailure({ endpointId, projectId: status.projectId }, previous, status);
}

/* A person's choice; null runs the project on the machine again. A failure rejects, so the dialog that asked keeps it on screen. */
export async function bindEnvironment(owner: EnvironmentOwner, environment: string | null): Promise<void> {
    const link = linkOf(owner);
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    const status = await link.request('environment.bind', { projectId: owner.projectId, environment });
    receiveStatus(owner.endpointId, status);
}

/* The answer is `starting` or `stopping`; how it ends arrives as `environment.changed`. */
export async function controlEnvironment(action: EnvironmentAction): Promise<void> {
    const owner = environmentProject();
    const link = linkOf(owner);
    if (owner === null || link === null) {
        return;
    }
    try {
        const status = await link.request('environment.control', { projectId: owner.projectId, action });
        receiveStatus(owner.endpointId, status);
    } catch (e) {
        useToasts.getState().show({ kind: 'error', title: i18next.t(`shell:environment.controlFailed.${action}`), description: messageOf(e) });
    }
}
