import { Icon } from '@adecore/ui';
import { AppWindow } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ComputerApp } from '@/computer/actions';
import { PictureCanvas } from '@/computer/PictureCanvas';
import { transportFor } from '@/transport';
import { orNull } from '@/transport-api/transport';
import { useMachineAnswers } from '@/transport/features';

/* One ask per app and machine. An app without an icon is asked again later, since the helper may not have run. */
const icons = new Map<string, Promise<string | null>>();

function iconOf(endpointId: string, bundleId: string): Promise<string | null> {
    const key = `${endpointId}\u0000${bundleId}`;
    const known = icons.get(key);

    if (known !== undefined) {
        return known;
    }

    const asked = orNull('computer.icon', transportFor(endpointId)?.request('computer.icon', { bundleId })).then((answer) => {
        if (!answer?.image) {
            icons.delete(key);
        }

        return answer?.image ?? null;
    });
    icons.set(key, asked);

    return asked;
}

/* The icon of an app on that machine, or a plain window while there is none. */
export function AppIcon({ endpointId, app, size }: { endpointId: string; app: ComputerApp | null; size: 16 | 28 }) {
    const answers = useMachineAnswers(endpointId, 'computer.icon');
    const bundleId = app?.bundleId ?? null;
    const [icon, setIcon] = useState<{ bundleId: string; image: string } | null>(null);

    useEffect(() => {
        if (!answers || bundleId === null) {
            return;
        }

        let current = true;

        void iconOf(endpointId, bundleId).then((image) => {
            if (current && image !== null) {
                setIcon({ bundleId, image });
            }
        });

        return () => {
            current = false;
        };
    }, [answers, endpointId, bundleId]);

    return (
        <span className="grid shrink-0 place-items-center text-text-muted" style={{ width: size, height: size }}>
            {icon !== null && icon.bundleId === bundleId ? (
                <PictureCanvas image={icon.image} type="image/png" className="size-full" />
            ) : (
                <Icon icon={AppWindow} size={size === 16 ? 14 : 20} />
            )}
        </span>
    );
}
