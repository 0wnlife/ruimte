import { messageOf } from '@adecore/ui';
import type { EnvironmentInfo, EnvironmentManageAction, EnvironmentStatus } from '@ruimte/contracts';
import i18next from 'i18next';
import { environmentStatusOf, useEnvironments, type EnvironmentAction } from '@/environments/state';
import { defaultProjectStore, isScratchProject } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { pool, transportFor } from '@/transport';
import { fireAndForget, type Transport } from '@/transport-api/transport';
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
    const listed = await link.request('environment.list', { projectId: owner.projectId });
    useEnvironments.getState().setListed(owner.endpointId, listed.environments);
    return listed;
}

/* Whether the machine rebuilds and removes an environment; one from before that offers neither. */
export function machineManagesEnvironments(endpointId: string): boolean {
    return machineAnswers(pool.statusOf(endpointId), 'environment.manage');
}

// Machines whose list is on its way, so a burst of news about an environment not listed yet asks once.
const listing = new Set<string>();

/*
 * Lists the environments again where a rebuild or removal could be offered: on a fresh look at the project, and once
 * the project is bound to one the last list did not have. A failure leaves the list as it was, which offers neither.
 */
export function refreshListed(owner: EnvironmentOwner, environment: string | null, always: boolean): void {
    if (environment === null || !machineManagesEnvironments(owner.endpointId) || listing.has(owner.endpointId)) {
        return;
    }
    if (!always && useEnvironments.getState().listed[owner.endpointId]?.some((each) => each.id === environment) === true) {
        return;
    }
    listing.add(owner.endpointId);
    void fireAndForget(
        'environment.list',
        listEnvironments(owner).finally(() => listing.delete(owner.endpointId))
    );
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

/* An install that turned `failed` says so once, for the project on screen, with what the installer said. */
export function announceInstallFailure(owner: EnvironmentOwner, previous: EnvironmentStatus | null, status: EnvironmentStatus): void {
    const open = environmentProject();
    const install = status.install;
    if (
        install?.state !== 'failed' ||
        previous?.install?.state === 'failed' ||
        open === null ||
        open.endpointId !== owner.endpointId ||
        open.projectId !== owner.projectId
    ) {
        return;
    }
    const cli = status.clis?.find((each) => each.kind === install.kind)?.title ?? install.kind;
    useToasts.getState().show({
        kind: 'error',
        title: i18next.t('shell:environment.installFailed', { cli }),
        ...(install.detail === undefined ? {} : { description: install.detail })
    });
}

export function receiveStatus(endpointId: string, status: EnvironmentStatus): void {
    const previous = environmentStatusOf(endpointId, status.projectId);
    useEnvironments.getState().setStatus(endpointId, status);
    refreshListed({ endpointId, projectId: status.projectId }, status.environment, false);
    announceFailure({ endpointId, projectId: status.projectId }, previous, status);
    announceInstallFailure({ endpointId, projectId: status.projectId }, previous, status);
}

/* Whether the machine installs a CLI inside an environment; one from before that cannot. */
export function machineInstallsClis(endpointId: string): boolean {
    return machineAnswers(pool.statusOf(endpointId), 'environment.install');
}

/* Installs an agent CLI inside the project's environment; it answers at once, and how it ends arrives as `environment.changed`. */
export async function installEnvironmentCli(owner: EnvironmentOwner, kind: string, title: string): Promise<void> {
    const link = machineInstallsClis(owner.endpointId) ? transportFor(owner.endpointId) : null;
    if (link === null) {
        return;
    }
    try {
        receiveStatus(owner.endpointId, await link.request('environment.install', { projectId: owner.projectId, kind }));
    } catch (e) {
        useToasts.getState().show({ kind: 'error', title: i18next.t('shell:environment.installFailed', { cli: title }), description: messageOf(e) });
    }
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

/*
 * Asks the machine and takes in its answer, `starting` or `stopping`; how it ends arrives as `environment.changed`. A
 * rebuild or removal goes as `environment.manage`, which a machine from before it does not answer. A refusal rejects.
 */
export async function requestControl(owner: EnvironmentOwner, action: EnvironmentAction): Promise<void> {
    const link = linkOf(owner);
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    const status = isManageAction(action)
        ? await manageLink(owner, link).request('environment.manage', { projectId: owner.projectId, action })
        : await link.request('environment.control', { projectId: owner.projectId, action });
    receiveStatus(owner.endpointId, status);
}

function isManageAction(action: EnvironmentAction): action is EnvironmentManageAction {
    return action === 'rebuild' || action === 'remove';
}

function manageLink(owner: EnvironmentOwner, link: Transport): Transport {
    if (!machineManagesEnvironments(owner.endpointId)) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    return link;
}

/* The project on screen's environment, with a failure shown as a toast. */
export async function controlEnvironment(action: EnvironmentAction): Promise<void> {
    const owner = environmentProject();
    if (owner === null || linkOf(owner) === null) {
        return;
    }
    try {
        await requestControl(owner, action);
    } catch (e) {
        useToasts.getState().show({ kind: 'error', title: i18next.t(`shell:environment.controlFailed.${action}`), description: messageOf(e) });
    }
}
