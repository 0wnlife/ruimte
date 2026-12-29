import { Button, Icon } from '@adecore/ui';
import { CornerUpRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useInsideProject } from '@/state/project';
import { fileManagerName, useServer } from '@/state/server';
import { revealFile } from '@/surface/reveal-file';
import { useTransport } from '@/workspace/context';

/* The way out of a file a renderer cannot draw: the machine's file manager, open on it. */
export function RevealButton({ path }: { path: string }) {
    const { t } = useTranslation('panels');
    const platform = useServer((s) => s.platform);
    const transport = useTransport();
    // A file inside an environment reaches the machine's file manager as a copy, which the label says.
    const inside = useInsideProject();

    return (
        <Button variant="secondary" size="sm" onClick={() => revealFile(transport, path)}>
            <Icon icon={CornerUpRight} size={14} /> {t(inside ? 'file.revealCopyIn' : 'file.revealIn', { app: fileManagerName(platform) })}
        </Button>
    );
}
