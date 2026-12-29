import { messageOf } from '@adecore/ui';
import type { EnvironmentInfo, EnvironmentManageAction, EnvironmentStatus } from '@ruimte/contracts';
import i18next from 'i18next';
import { environmentStatusOf, useEnvironments, type EnvironmentControlAction, type EnvironmentLosses } from '@/environments/state';
import { defaultProjectStore, isScratchProject } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { pool, transportFor } from '@/transport';
import { fireAndForget, orNull, type Transport } from '@/transport-api/transport';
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

/*
 * What goes with the environment, with the worktrees inside read anew: an agent may have made one since the machine
 * last said. What it said before counts when it cannot answer now; the machine checks again before it does anything.
 */
export async function lossesOf(owner: EnvironmentOwner, known: EnvironmentStatus): Promise<EnvironmentLosses> {
    const now = await orNull('environment.status', linkOf(owner)?.request('environment.status', { projectId: owner.projectId, worktrees: true }));

    return now?.environment === known.environment ? now : known;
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
const INSTALL_FAILED_TOAST = 'environment-install-failed:';

export function failedToastId(owner: EnvironmentOwner): string {
    return `${FAILED_TOAST}${owner.endpointId}:${owner.projectId}`;
}

export function isFailedToast(id: string): boolean {
    return id.startsWith(FAILED_TOAST) || id.startsWith(INSTALL_FAILED_TOAST);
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

/*
 * An install this client saw running that turned `failed` says so once, for the project on screen, with what the installer
 * said. The machine keeps a failed one, which the environment dialog shows, so a first look at it is no news.
 */
export function announceInstallFailure(owner: EnvironmentOwner, previous: EnvironmentStatus | null, status: EnvironmentStatus): void {
    const open = environmentProject();
    const install = status.install;
    if (
        install?.state !== 'failed' ||
        previous?.install?.state !== 'installing' ||
        open === null ||
        open.endpointId !== owner.endpointId ||
        open.projectId !== owner.projectId
    ) {
        return;
    }
    const cli = status.clis?.find((each) => each.kind === install.kind)?.title ?? install.kind;
    useToasts.getState().show({
        id: `${INSTALL_FAILED_TOAST}${owner.endpointId}:${owner.projectId}`,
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

/* Installs an agent CLI inside `environment`, the one the person saw it missing from; it answers at once, and how it ends arrives as `environment.changed`. */
export async function installEnvironmentCli(owner: EnvironmentOwner, environment: string, kind: string, title: string): Promise<void> {
    const link = machineInstallsClis(owner.endpointId) ? transportFor(owner.endpointId) : null;
    if (link === null) {
        return;
    }
    try {
        receiveStatus(owner.endpointId, await link.request('environment.install', { projectId: owner.projectId, environment, kind }));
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

/* Asks the machine and takes in its answer, `starting` or `stopping`; how it ends arrives as `environment.changed`. A refusal rejects. */
async function requestControl(owner: EnvironmentOwner, action: EnvironmentControlAction): Promise<void> {
    const link = linkOf(owner);
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    receiveStatus(owner.endpointId, await link.request('environment.control', { projectId: owner.projectId, action }));
}

/*
 * A rebuild or removal of `environment`, the one the person was asked about: the machine refuses it once the project is
 * bound to another. Answered as a control is, and never sent to a machine from before it.
 */
export async function requestManage(owner: EnvironmentOwner, environment: string, action: EnvironmentManageAction): Promise<void> {
    const link = machineManagesEnvironments(owner.endpointId) ? linkOf(owner) : null;
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    receiveStatus(owner.endpointId, await link.request('environment.manage', { projectId: owner.projectId, environment, action }));
}

/* The project on screen's environment, with a failure shown as a toast. */
export async function controlEnvironment(action: EnvironmentControlAction): Promise<void> {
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
