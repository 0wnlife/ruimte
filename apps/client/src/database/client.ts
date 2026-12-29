import { createDatabaseClient, type DatabaseClient } from '@adecore/database';
import type { DatabaseResponse } from '@adecore/database/protocol';
import { perform } from '@/action-port/perform';
import { announceChange } from '@/database/changes';
import { databaseConnections, useDatabaseConnections } from '@/database/connections';
import { snapshotTrigger } from '@/database/snapshot-triggers';
import { ensureSqlBindings, sqlBindings } from '@/database/sql-bindings';
import { endpointKey } from '@/state/keys';
import { followPlaces, placesOnPage, projectIdIn } from '@/state/places';
import { fireAndForget } from '@/transport-api/transport';
import { useWindow, windowWorkspace } from '@/workspace/window';

const clients = new Map<string, { client: DatabaseClient; stop(): void }>();
let following = false;

/* The projects on this page, which is whose clients there are. All are on the machine of the window. */
function keysOnPage(): Set<string> {
    const workspace = windowWorkspace();

    return new Set(
        workspace === null
            ? []
            : placesOnPage().flatMap((stores) => {
                  const projectId = projectIdIn(stores);

                  return projectId === null ? [] : [endpointKey(workspace.connection.endpointId, projectId)];
              })
    );
}

/* A project that leaves the page takes its client with it, and the sessions it holds on the machine. One that only goes behind another keeps them. */
function follow(): void {
    const onPage = keysOnPage();

    for (const [key, { client, stop }] of [...clients]) {
        if (!onPage.has(key)) {
            clients.delete(key);
            stop();
            void client.dispose();
        }
    }
}

/*
 * One client per project, shared by every database surface so they use one session on the machine. Every
 * request goes as a person's action. Reading a connection's tree and a statement that changes a schema both
 * have the machine take its schema snapshots again.
 */
export function databaseClientFor(key: string): DatabaseClient {
    const known = clients.get(key);
    if (known !== undefined) {
        return known.client;
    }
    ensureSqlBindings();
    const observe = snapshotTrigger(
        () => databaseConnections.list(useDatabaseConnections.getState()),
        (connectionId) => sqlBindings.refresh(connectionId)
    );
    const client = createDatabaseClient(async (request) => {
        const response = (await perform('database.request', { request })).response as DatabaseResponse;
        observe({ request, response });
        return response;
    });
    // A statement that changed a schema leaves the snapshot the language servers read behind; a machine that cannot take one again says nothing.
    client.onSchemaChange((change) => {
        void fireAndForget('sqlBindings.refresh', sqlBindings.refresh(change.connectionId, change.schema));
    });
    const workspace = windowWorkspace();
    const stop = workspace?.connection.transport.on('database.changed', (change) => {
        if (endpointKey(workspace.connection.endpointId, change.projectId) === key) {
            announceChange(client, change);
        }
    });
    clients.set(key, { client, stop: () => stop?.() });
    if (!following) {
        following = true;
        useWindow.subscribe(follow);
        followPlaces(({ project }) => project.subscribe(follow), follow);
    }
    return client;
}
