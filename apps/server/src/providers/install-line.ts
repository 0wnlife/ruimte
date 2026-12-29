interface InstallCommands {
    darwin?: string;
    linux?: string;
    win32?: string;
}

// A line that runs on any POSIX system as it is: a curl installer, a package manager of a language. Never Homebrew or PowerShell.
const PORTABLE_INSTALL = /^(curl|wget|npm|pnpm|bun|npx|pipx|pip3?|uv|cargo|go)\s/;

/*
 * How a CLI is installed inside, where containers run Linux: the provider's own Linux line, else one of its other lines
 * that runs on any POSIX system as it is, else `npm install -g` of the package the machine has it from. A curl
 * installer falls back to that package where there is no curl inside. Null when none of these is there.
 */
export function linuxInstallLine(commands: InstallCommands | undefined, npmPackage: string | null): string | null {
    const npm = npmPackage === null ? null : `npm install -g ${npmPackage}`;
    const line =
        commands?.linux ?? [commands?.darwin, commands?.win32].find((candidate) => candidate !== undefined && PORTABLE_INSTALL.test(candidate)) ?? null;

    if (line === null) {
        return npm;
    }
    if (npm !== null && /^curl\s/.test(line)) {
        return `if command -v curl >/dev/null 2>&1; then ${line}; else ${npm}; fi`;
    }

    return line;
}

/* `linuxInstallLine` with the machine asked for its package only where the line has a use for it: a curl installer, or no usable line. */
export function installLineInside(commands: InstallCommands | undefined, npmPackage: () => string | null): string | null {
    const own = linuxInstallLine(commands, null);

    return own !== null && !/^curl\s/.test(own) ? own : linuxInstallLine(commands, npmPackage());
}
