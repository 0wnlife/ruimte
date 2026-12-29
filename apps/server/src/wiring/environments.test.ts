import { describe, expect, test } from 'bun:test';
import { linuxInstallLine } from './environments.ts';

describe('how a CLI is installed inside an environment', () => {
    test("takes the provider's own line for Linux", () => {
        expect(linuxInstallLine({ linux: 'npm install -g @openai/codex', win32: 'npm install -g other' }, null)).toBe('npm install -g @openai/codex');
    });

    test('takes a line for another platform that runs on any POSIX system as it is, never Homebrew or PowerShell', () => {
        expect(linuxInstallLine({ darwin: 'brew install thing', win32: 'npm install -g @acme/cli' }, null)).toBe('npm install -g @acme/cli');
        expect(linuxInstallLine({ darwin: 'curl -fsSL https://acme.dev/install.sh | bash', win32: 'irm https://acme.dev/install.ps1 | iex' }, null)).toBe(
            'curl -fsSL https://acme.dev/install.sh | bash'
        );
        expect(linuxInstallLine({ darwin: 'brew install thing', win32: 'irm https://acme.dev/install.ps1 | iex' }, null)).toBeNull();
    });

    test('installs the npm package the machine has the CLI from where the provider gives nothing that runs there', () => {
        expect(linuxInstallLine({ darwin: 'brew install thing' }, '@acme/cli')).toBe('npm install -g @acme/cli');
        expect(linuxInstallLine(undefined, '@acme/cli')).toBe('npm install -g @acme/cli');
        expect(linuxInstallLine(undefined, null)).toBeNull();
    });

    test('a curl installer falls back to that package where there is no curl inside', () => {
        expect(linuxInstallLine({ linux: 'curl -fsSL https://claude.ai/install.sh | bash' }, '@anthropic-ai/claude-code')).toBe(
            'if command -v curl >/dev/null 2>&1; then curl -fsSL https://claude.ai/install.sh | bash; else npm install -g @anthropic-ai/claude-code; fi'
        );
    });
});
