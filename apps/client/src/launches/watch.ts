import { formatDuration } from '@adecore/ui/format';
import type { LaunchStatus } from '@ruimte/contracts';
import i18next from 'i18next';
import { mayNotify, raiseNotification } from '@/attention/system-notification';
import { isOnScreen, nameOfLaunch, projectOnScreen, projectsOnScreen, showLaunchOutput, startLaunch } from '@/launches/actions';
import { offerFailedLaunch } from '@/launches/launch-to-chat';
import { worktreeRunKey } from '@/launches/model';
import { useLaunches } from '@/launches/state';
import { basenameOf } from '@/paths/file-path';
import { endpointKey } from '@/state/keys';
import { followPlaces } from '@/state/places';
import { useProject } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { transportFor } from '@/transport';
import { fireAndForget } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';
import { watchPool } from '@/transport/pool-watch';

/* Asks the machine for the launches of a project; `useLaunches` holds them once it answered. */
export function readLaunches(endpointId: string, projectId: string): void {
    void fireAndForget(
        'launches.read',
        transportFor(endpointId)
            ?.request('launches.read', { projectId })
            .then((document) => useLaunches.getState().setDocument(endpointId, projectId, document))
    );
}

const FAILED_TOAST = 'launch-failed:';

function failedToastsOf(endpointId: string, projectId: string): string {
    return `${FAILED_TOAST}${endpointId}:${projectId}:`;
}

function failedToastId(endpointId: string, status: LaunchStatus): string {
    const run = status.worktree === undefined ? status.launchId : worktreeRunKey(status.launchId, status.worktree);

    return `${failedToastsOf(endpointId, status.projectId)}${run}`;
}

/* The failure notification of each launch, closed before the next failure of that launch raises its own. */
const failureNotifications = new Map<string, Notification>();

/* Only a launch that went down by itself says so; one a person or an agent stopped is expected to end. */
function announceFailure(endpointId: string, previous: LaunchStatus | undefined, status: LaunchStatus): void {
    const failed = status.state === 'exited' && previous?.state !== 'exited' && !status.stopped && status.exitCode !== 0;
    const owner = { endpointId, projectId: status.projectId };
    if (!failed || !isOnScreen(owner)) {
        return;
    }
    const title = i18next.t('launches:failed.title', { name: nameOfLaunch(owner, status.launchId) });
    const { worktree } = status;
    const description = i18next.t(worktree === undefined ? 'launches:failed.description' : 'launches:failed.descriptionInWorktree', {
        code: status.exitCode ?? '?',
        duration: formatDuration((status.endedAt ?? Date.now()) - status.startedAt),
        worktree: basenameOf(worktree ?? '')
    });
    const id = failedToastId(endpointId, status);
    const show = (): void => showLaunchOutput(status.launchId, owner, worktree);
    const again = (): void => {
        useToasts.getState().dismiss(id);
        void startLaunch(status.launchId, { owner });
    };
    useToasts.getState().show({
        id,
        kind: 'error',
        title,
        description,
        actions: [
            { label: i18next.t('launches:showOutput'), run: show },
            // A person starts a launch only in the project folder, which is not where this one failed.
            ...(worktree === undefined ? [{ label: i18next.t('launches:failed.again'), run: again }] : []),
            // The toasts stand in the bottom right corner, and the menu opens from there.
            {
                label: i18next.t('chat:selection.title'),
                run: () => void offerFailedLaunch(owner, status, { x: window.innerWidth - 16, y: window.innerHeight - 16 })
            }
        ]
    });
    if (document.hasFocus() || !mayNotify()) {
        return;
    }

    failureNotifications.get(id)?.close();
    failureNotifications.set(id, raiseNotification(title, { body: description }, show));
}

/*
 * What runs on every machine this client holds a socket for, and the launches of the projects on
 * screen. The daemon pushes each change to every socket; a socket that opens asks once, since what
 * changed while it was closed was pushed to nobody.
 */
export function startLaunchWatch(): () => void {
    // The projects on screen whose launches were asked for, by a link that opened or by the follow below.
    let asked = new Set<string>();
    const offPool = watchPool((link, endpointId) => ({
        onOpen: () => {
            // A failed ask leaves the list as it was; the next open link asks again.
            void fireAndForget(
                'launch.list',
                link.request('launch.list', {}).then(({ launches, worktrees }) => {
                    const inProjects = worktrees === undefined ? launches : launches.filter((status) => status.worktree === undefined);
                    useLaunches.getState().setList(endpointId, inProjects, worktrees);
                })
            );
            for (const open of projectsOnScreen()) {
                if (open.endpointId === endpointId) {
                    asked.add(endpointKey(endpointId, open.projectId));
                    readLaunches(endpointId, open.projectId);
                }
            }
        },
        subscriptions: [
            link.on('launch.status', (status) => {
                // A machine with a run per worktree says this one in `launch.worktreeStatus` too.
                if (status.worktree !== undefined && machineAnswers(link.connection, 'launch.approveWorktrees')) {
                    return;
                }

                const previous = useLaunches.getState().statuses[endpointKey(endpointId, status.projectId)]?.[status.launchId];
                useLaunches.getState().setStatus(endpointId, status);

                if (status.state !== 'exited') {
                    // It runs again, so the output and the restart the toast offers are of a run that is gone.
                    useToasts.getState().dismiss(failedToastId(endpointId, status));
                }

                announceFailure(endpointId, previous, status);
            }),
            link.on('launch.worktreeStatus', (status) => {
                const run = worktreeRunKey(status.launchId, status.worktree ?? '');
                const previous = useLaunches.getState().worktreeRuns[endpointKey(endpointId, status.projectId)]?.[run];
                useLaunches.getState().setWorktreeStatus(endpointId, status);

                if (status.state !== 'exited') {
                    useToasts.getState().dismiss(failedToastId(endpointId, status));
                }

                announceFailure(endpointId, previous, status);
            }),
            link.on('launches.changed', (payload) => useLaunches.getState().setDocument(endpointId, payload.projectId, payload.document))
        ]
    }));
    let front: string | null = null;
    const follow = (): void => {
        const inFront = projectOnScreen();
        const key = inFront === null ? null : endpointKey(inFront.endpointId, inFront.projectId);
        if (key !== front) {
            front = key;
            // The question was about the project that was in front.
            useLaunches.getState().setAsk(null);
        }
        const open = projectsOnScreen();
        const ofOpen = open.map(({ endpointId, projectId }) => failedToastsOf(endpointId, projectId));
        for (const toast of useToasts.getState().toasts) {
            // What was offered about a project acts on nothing once it is off screen.
            if (toast.id.startsWith(FAILED_TOAST) && !ofOpen.some((prefix) => toast.id.startsWith(prefix))) {
                useToasts.getState().dismiss(toast.id);
            }
        }
        const before = asked;
        asked = new Set(open.map(({ endpointId, projectId }) => endpointKey(endpointId, projectId)));
        for (const { endpointId, projectId } of open) {
            if (!before.has(endpointKey(endpointId, projectId))) {
                readLaunches(endpointId, projectId);
            }
        }
    };
    follow();
    const offPlaces = followPlaces(({ project }) => project.subscribe(follow), follow);
    const offFront = useProject.subscribe(follow);
    return () => {
        offPool();
        offPlaces();
        offFront();
    };
}
