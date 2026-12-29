import type { ChatProvider } from '@adecore/agents/providers';
import { isRecord } from '@adecore/utils/record';
import type { ChatPlaces } from './chat-places.ts';

/*
 * Codex may name a generated image by the file it saved, which its backend reads on this machine from below the home folder
 * Codex itself reports. A process inside an environment could report any folder, so for a chat that runs there no home
 * counts and the image is not read. The shared backend has no option for it, so the field it keeps the home in is held here;
 * a version without that field throws, since it would read again.
 */
export function withSavedImagesOfMachine(provider: ChatProvider, places: ChatPlaces): ChatProvider {
    const createBackend = provider.createBackend.bind(provider);

    provider.createBackend = (launch, host) => {
        const backend = createBackend(launch, host);
        const protocol: unknown = 'protocol' in backend ? backend.protocol : null;

        if (!isRecord(protocol) || !('codexHome' in protocol)) {
            throw new Error('This version of the Codex backend does not say where it keeps the home folder Codex reports');
        }

        let home = protocol.codexHome;

        Object.defineProperty(protocol, 'codexHome', {
            get: () => (places.startedInside(launch.spawn) ? null : home),
            set: (reported: unknown) => {
                home = reported;
            }
        });

        return backend;
    };

    return provider;
}
