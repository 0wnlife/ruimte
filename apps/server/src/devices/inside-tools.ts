import type { AndroidSdk } from './android-sdk.ts';
import { DeviceError } from './device-error.ts';
import type { InsideDevicePlace } from './inside-place.ts';
import { spawnInside } from './inside-runners.ts';

/* What an environment has for devices, each found by name and checked by what it says it is. */
export interface InsideDeviceTools {
    android: AndroidSdk | null;
    simctl: boolean;
}

/*
 * Finds the device tooling inside, run with the login PATH there: adb from `ANDROID_HOME` or `ANDROID_SDK_ROOT`, else
 * the SDK the `adb` on PATH sits in, else `~/Android/Sdk`, as on the machine (`android-sdk.ts`); the emulator of that
 * SDK or on PATH; the AVD folder; and `xcrun simctl`. Each is reported with the first line it prints about itself.
 */
export const DEVICE_TOOLS_SCRIPT = `PATH=\${1:-$PATH}; export PATH
say() { printf '%s=%s\\n' "$1" "$2"; }
root=
for candidate in "$ANDROID_HOME" "$ANDROID_SDK_ROOT"; do
  if [ -n "$candidate" ] && [ -x "$candidate/platform-tools/adb" ]; then root=$candidate; break; fi
done
adb=$(command -v adb 2>/dev/null)
if [ -z "$root" ] && [ -n "$adb" ]; then
  real=$(readlink -f "$adb" 2>/dev/null || printf '%s' "$adb")
  candidate=$(dirname "$(dirname "$real")")
  if [ -x "$candidate/platform-tools/adb" ]; then root=$candidate; fi
fi
if [ -z "$root" ] && [ -x "$HOME/Android/Sdk/platform-tools/adb" ]; then root=$HOME/Android/Sdk; fi
if [ -n "$root" ]; then adb=$root/platform-tools/adb; fi
if [ -n "$adb" ]; then say adb "$adb"; say adb-version "$("$adb" version 2>/dev/null | head -n 1)"; fi
emulator=
if [ -n "$root" ] && [ -x "$root/emulator/emulator" ]; then emulator=$root/emulator/emulator; fi
if [ -z "$emulator" ]; then emulator=$(command -v emulator 2>/dev/null); fi
if [ -n "$emulator" ]; then say emulator "$emulator"; say emulator-version "$("$emulator" -version 2>/dev/null | grep -i -m 1 'emulator version')"; fi
say avd-home "\${ANDROID_AVD_HOME:-\${ANDROID_USER_HOME:-\${ANDROID_EMULATOR_HOME:-$HOME/.android}}/avd}"
if command -v xcrun >/dev/null 2>&1; then say simctl "$(xcrun simctl help 2>&1 | head -n 1)"; fi
`;

// What each tool prints about itself; a program by that name that says something else is not it.
const ADB_IDENTITY = /^Android Debug Bridge version \d+\.\d+/;
const EMULATOR_IDENTITY = /Android emulator version \d+/i;
const SIMCTL_IDENTITY = /usage: simctl/i;

export function parseDeviceTools(stdout: string): InsideDeviceTools {
    const values = new Map<string, string>();
    for (const line of stdout.split('\n')) {
        const at = line.indexOf('=');
        if (at > 0) {
            values.set(line.slice(0, at), line.slice(at + 1).trim());
        }
    }
    const adb = values.get('adb') ?? '';
    const emulator = values.get('emulator') ?? '';
    const avdHome = values.get('avd-home') ?? '';
    const android =
        adb.startsWith('/') && ADB_IDENTITY.test(values.get('adb-version') ?? '') && avdHome.startsWith('/')
            ? { adb, emulator: emulator.startsWith('/') && EMULATOR_IDENTITY.test(values.get('emulator-version') ?? '') ? emulator : null, avdHome }
            : null;
    return { android, simctl: SIMCTL_IDENTITY.test(values.get('simctl') ?? '') };
}

export async function findDeviceTools(place: InsideDevicePlace): Promise<InsideDeviceTools> {
    const looked = await spawnInside(place, DEVICE_TOOLS_SCRIPT, [place.loginPath]);
    if (looked.exitCode !== 0) {
        throw new DeviceError('device-environment-unavailable', looked.stderr.trim() || 'the device tooling could not be looked for');
    }
    return parseDeviceTools(looked.stdout);
}
