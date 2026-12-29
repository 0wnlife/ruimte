import { watchHostSkills } from '@/chat/host-skills';
import { watchReachedProjects } from '@/chat/reached-referables';
import { ensureDatabaseConnections } from '@/database/connections';
import { startNewDesignChats } from '@/design/new-chats';
import { startPageReload } from '@/launches/page-reload';
import { startLaunchWatch } from '@/launches/watch';
import { startMainCanvas } from '@/main-canvas/sync';
import { workspaceEffects } from '@/registry/workspace-effects';
import { watchMainCanvases } from '@/state/main-canvases';
import { machineAnswers } from '@/transport/features';
import { pool } from '@/transport/index';
import { startViewWindows } from '@/view-windows/start';
import { stopVoice } from '@/voice/controller';
import { watchEveryMachine } from '@/workspace/connections';
import { startGuests } from '@/workspace/guests';

export function installWorkspaceEffects(): void {
    workspaceEffects.add(
        // The project's agents open its databases with the passwords this window holds, so they are read with the project rather than with the panel.
        { id: 'database-connections', mounted: () => ensureDatabaseConnections() },
        { id: 'voice', mounted: () => stopVoice },
        { id: 'launch-watch', mounted: () => startLaunchWatch() },
        { id: 'page-reload', mounted: () => startPageReload() },
        { id: 'new-design-chats', mounted: () => startNewDesignChats() },
        { id: 'view-windows', mounted: () => startViewWindows() },
        // Only a workspace shows main canvases, so the start screen's chunk does without them.
        {
            id: 'main-canvas-list',
            mounted: () =>
                watchEveryMachine((endpointId, transport) =>
                    watchMainCanvases(endpointId, transport, () => machineAnswers(pool.statusOf(endpointId), 'canvas.mainCanvases'))
                )
        },
        // After the windows, which say where a canvas stands.
        { id: 'main-canvas', mounted: () => startMainCanvas() },
        { id: 'main-canvas-projects', mounted: () => startGuests() },
        // Only a chat in a workspace offers Ruimte's skills, so the start screen's chunk does without them.
        {
            id: 'host-skills',
            mounted: () =>
                watchEveryMachine((endpointId, transport) =>
                    watchHostSkills(endpointId, transport, () => machineAnswers(pool.statusOf(endpointId), 'skill.list'))
                )
        },
        {
            id: 'reached-projects',
            mounted: () =>
                watchEveryMachine((endpointId, transport) =>
                    watchReachedProjects(endpointId, transport, () => machineAnswers(pool.statusOf(endpointId), 'project.referables'))
                )
        }
    );
}
