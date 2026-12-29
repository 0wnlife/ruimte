import type { AcpClientInfo } from '@adecore/agents/chat';
import {
    antigravityDefaultHome,
    antigravityUsageDirectory,
    createAntigravityProvider as createSharedAntigravityProvider,
    createCopilotProvider as createSharedCopilotProvider,
    createGrokProvider as createSharedGrokProvider,
    type AcpCatalogStore,
    type AcpVendorOptions,
    type ChatProvider,
    type LaunchDecorator
} from '@adecore/agents/providers';
import { withRuimteMcp } from '../ruimte-mcp.ts';
import { VERSION } from '../version.ts';

// How the daemon names itself to every ACP agent it starts.
export const RUIMTE_ACP_CLIENT: AcpClientInfo = { name: 'ruimte', title: 'Ruimte', version: VERSION };

/* Every built-in ACP agent names Ruimte, loads Ruimte's MCP server in its chats and has chats that fork (`chat/fork.ts`). */
function ruimteChats(catalogStore: AcpCatalogStore | undefined, launch: LaunchDecorator): AcpVendorOptions {
    return { client: RUIMTE_ACP_CLIENT, launch, forks: true, ...(catalogStore === undefined ? {} : { catalogStore }) };
}

export function createGrokProvider(catalogStore?: AcpCatalogStore, launch: LaunchDecorator = withRuimteMcp): ChatProvider {
    return createSharedGrokProvider(ruimteChats(catalogStore, launch));
}

/* A chat's Copilot loads Ruimte's MCP server from its session request, and its backend allows the tools on its line. */
export function createCopilotProvider(catalogStore?: AcpCatalogStore, usageLog?: string, launch: LaunchDecorator = withRuimteMcp): ChatProvider {
    return createSharedCopilotProvider({ ...ruimteChats(catalogStore, launch), ...(usageLog === undefined ? {} : { usageLog }) });
}

/*
 * An Antigravity chat logs every turn's usage too, since agy keeps no file the usage page can read. Under the daemon's
 * data folder every account runs apart from agy's shared keyring, the default one in `accounts/antigravity`.
 */
export function createAntigravityProvider(catalogStore?: AcpCatalogStore, home?: string, launch: LaunchDecorator = withRuimteMcp): ChatProvider {
    return createSharedAntigravityProvider({
        ...ruimteChats(catalogStore, launch),
        ...(home === undefined ? {} : { usageLog: antigravityUsageDirectory(home), defaultHome: antigravityDefaultHome(home) })
    });
}
