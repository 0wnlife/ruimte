import { messageOf } from '@adecore/ui';
import type {
    EnvironmentBrowseResult,
    EnvironmentInfo,
    EnvironmentInstance,
    EnvironmentManageAction,
    EnvironmentStatus,
    ProjectSummary
} from '@ruimte/contracts';
import i18next from 'i18next';
import { environmentStatusOf, useEnvironments, type EnvironmentControlAction } from '@/environments/state';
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

/* An instance of an environment a project lives in, or is about to. */
export interface InstanceRef {
    environment: string;
    instance: string;
}

/* Whether the machine opens projects that live inside an environment; one from before that offers only folders on it. */
export function machineOpensInside(endpointId: string): boolean {
    return machineAnswers(pool.statusOf(endpointId), 'environment.browse');
}

function insideLink(endpointId: string): Transport {
    const link = machineOpensInside(endpointId) ? transportFor(endpointId) : null;
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    return link;
}

/* The environments a project can live inside: those whose provider lists instances. */
export async function insideEnvironments(endpointId: string): Promise<EnvironmentInfo[]> {
    const { environments } = await insideLink(endpointId).request('environment.list', {});
    return environments.filter((environment) => environment.instances !== false);
}

export async function listInstances(endpointId: string, environment: string): Promise<EnvironmentInstance[]> {
    return (await insideLink(endpointId).request('environment.instances', { environment })).instances;
}

/* Whether the machine can name a project inside a stopped instance (`project.register`), which a start needs first. */
export function machineRegistersInside(endpointId: string): boolean {
    return machineAnswers(pool.statusOf(endpointId), 'project.register');
}

/*
 * The project at a path inside an instance, known to the machine without reading inside, so its instance can be started
 * for it by its id; the project already there when there is one.
 */
export async function registerInside(endpointId: string, location: InstanceRef & { title: string }, folder: string): Promise<ProjectSummary> {
    const link = machineRegistersInside(endpointId) ? transportFor(endpointId) : null;
    if (link === null) {
        throw new Error(i18next.t('shell:environment.unsupported'));
    }
    return (await link.request('project.register', { location, folder })).summary;
}

/* The folders inside a ready instance, one level at a time; an empty path is its home folder. */
export function browseInstance(endpointId: string, location: InstanceRef, path: string): Promise<EnvironmentBrowseResult> {
    return insideLink(endpointId).request('environment.browse', { ...location, path });
}

// How often a start the client waits on is asked about: news of an instance goes only to clients holding a project in it.
export const READY_POLL_MS = 2_000;
// A start may build an image first; past this the client stops waiting and says so.
const READY_WAIT_MS = 10 * 60_000;

/*
 * Waits until an environment a person started is ready, asking the machine every `READY_POLL_MS`. A state that is
 * neither starting nor running ends the wait with its reason, so a failed start never reads as one still coming.
 */
export async function untilReady(ask: () => Promise<EnvironmentStatus>, wait: (ms: number) => Promise<void> = sleep): Promise<EnvironmentStatus> {
    const giveUp = Date.now() + READY_WAIT_MS;
    for (;;) {
        const status = await ask();
        if (status.ready) {
            return status;
        }
        if (status.state !== 'starting' && status.state !== 'running') {
            throw new Error(status.detail ?? i18next.t('shell:environment.notReady'));
        }
        if (Date.now() > giveUp) {
            throw new Error(i18next.t('shell:environment.notReady'));
        }
        await wait(READY_POLL_MS);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/* Starts the environment of a project that lives inside one and resolves once it is ready, so the project can open. */
export async function startProjectInside(endpointId: string, projectId: string): Promise<void> {
    const link = insideLink(endpointId);
    await link.request('environment.control', { projectId, action: 'start' });
    await untilReady(() => link.request('environment.status', { projectId }));
}
