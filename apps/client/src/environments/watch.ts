import { environmentProject, isFailedToast, machineHasEnvironments, receiveStatus, refreshListed } from '@/environments/actions';
import { useEnvironments } from '@/environments/state';
import { endpointKey } from '@/state/keys';
import { defaultProjectStore } from '@/state/project';
import { useToasts } from '@/state/toasts';
import { transportFor } from '@/transport';
import { fireAndForget } from '@/transport-api/transport';
import { watchPool } from '@/transport/pool-watch';

function readStatus(endpointId: string, projectId: string): void {
    if (!machineHasEnvironments(endpointId)) {
        return;
    }
    void fireAndForget(
        'environment.status',
        transportFor(endpointId)
            ?.request('environment.status', { projectId })
            .then((status) => {
                receiveStatus(endpointId, status);
                // A fresh look also asks what its provider can do now: the extension may have changed since.
                refreshListed({ endpointId, projectId }, status.environment, true);
            })
    );
}

/*
 * The environment of the project on screen. The clients that hold a project hear each change, so the status is asked once as a
 * link opens or the project changes, since what changed while the socket was closed was pushed to nobody.
 */
export function startEnvironmentWatch(): () => void {
    const offPool = watchPool((link, endpointId) => ({
        onOpen: () => {
            const open = environmentProject();
            if (open !== null && open.endpointId === endpointId) {
                readStatus(endpointId, open.projectId);
            }
        },
        subscriptions: [link.on('environment.changed', (status) => receiveStatus(endpointId, status)), () => useEnvironments.getState().forget(endpointId)]
    }));
    let last: string | null = null;
    const follow = (): void => {
        const open = environmentProject();
        const key = open === null ? null : endpointKey(open.endpointId, open.projectId);
        if (key === last) {
            return;
        }
        last = key;
        // A failure of the project before says nothing about this one.
        for (const toast of useToasts.getState().toasts) {
            if (isFailedToast(toast.id)) {
                useToasts.getState().dismiss(toast.id);
            }
        }
        if (open !== null) {
            readStatus(open.endpointId, open.projectId);
        }
    };
    follow();
    const offProject = defaultProjectStore.subscribe(follow);
    return () => {
        offPool();
        offProject();
    };
}
