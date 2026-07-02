/**
 * Provider configuration for AgentLink.
 *
 * A "provider" defines how to launch an agent CLI subprocess.
 * Built-in providers ("claude", "brain") delegate to sdk.ts resolvers.
 * Custom providers specify command/args/env directly.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { CONFIG_DIR } from './config.js';
import { resolveClaudeCommand, resolveBrainCommand } from './sdk.js';
// ── Constants ──────────────────────────────────────────────────────────────
const PROVIDERS_FILE = join(CONFIG_DIR, 'providers.json');
const BUILTIN_PROVIDERS = [
    {
        id: 'claude',
        name: 'Claude',
        preset: 'claude',
        command: 'claude',
        appendFlags: true,
        builtin: true,
    },
    {
        id: 'brain',
        name: 'Brain',
        preset: 'claude',
        command: 'brain',
        appendFlags: true,
        builtin: true,
    },
    {
        id: 'mai-agents',
        name: 'MAI Agents (LiteLLM)',
        preset: 'custom',
        command: 'sh',
        args: [],
        shell: true,
        appendFlags: false,
        builtin: true,
    },
    {
        id: 'agency',
        name: 'Agency (Claude)',
        preset: 'custom',
        command: 'agency.exe',
        args: ['claude'],
        shell: false,
        appendFlags: true,
        builtin: true,
    },
    {
        id: 'copilot',
        name: 'Copilot',
        preset: 'custom',
        command: 'copilot',
        args: [],
        shell: false,
        appendFlags: false,
        builtin: true,
        backendType: 'copilot',
    },
    {
        id: 'agency-copilot',
        name: 'Agency (Copilot)',
        preset: 'custom',
        command: 'agency.exe',
        args: ['copilot'],
        shell: false,
        appendFlags: false,
        builtin: true,
        backendType: 'copilot',
    },
];
// ── Public API ─────────────────────────────────────────────────────────────
export function loadProviders() {
    const custom = loadProvidersFile();
    // Start with builtins, then apply user overrides (e.g. mai-agents path config)
    const builtins = BUILTIN_PROVIDERS.map((b) => {
        const override = custom.providers.find((p) => p.id === b.id);
        if (override) {
            return { ...b, ...override, builtin: true };
        }
        return b;
    });
    const customConfigs = custom.providers
        .filter((p) => !BUILTIN_PROVIDERS.some((b) => b.id === p.id))
        .map((p) => ({ ...p, builtin: false }));
    return [...builtins, ...customConfigs];
}
export function getProvider(id) {
    const all = loadProviders();
    const found = all.find((p) => p.id === id);
    if (!found) {
        console.warn(`[Providers] Unknown provider "${id}", falling back to "claude"`);
        return BUILTIN_PROVIDERS[0];
    }
    return found;
}
export function getDefaultProviderId() {
    const file = loadProvidersFile();
    return file.default || 'claude';
}
export function setDefaultProviderId(id) {
    const file = loadProvidersFile();
    file.default = id;
    writeProvidersFile(file);
}
export function saveProvider(config) {
    if (config.id === 'claude' || config.id === 'brain') {
        throw new Error(`Cannot modify "${config.id}" — it is a core builtin provider`);
    }
    const file = loadProvidersFile();
    const idx = file.providers.findIndex((p) => p.id === config.id);
    if (idx >= 0) {
        file.providers[idx] = config;
    }
    else {
        file.providers.push(config);
    }
    writeProvidersFile(file);
}
export function deleteProvider(id) {
    if (id === 'claude' || id === 'brain') {
        throw new Error(`Cannot delete builtin provider "${id}"`);
    }
    const file = loadProvidersFile();
    file.providers = file.providers.filter((p) => p.id !== id);
    if (file.default === id) {
        file.default = 'claude';
    }
    writeProvidersFile(file);
}
export function listProviders() {
    return loadProviders();
}
/**
 * Get the backend type required by a provider.
 * Returns 'copilot' for the copilot provider, 'claude' for everything else.
 */
export function getBackendTypeForProvider(providerId) {
    const provider = getProvider(providerId);
    return provider.backendType || 'claude';
}
/**
 * Resolve a provider config into a spawn-ready ResolvedCommand.
 * Builtins delegate to sdk.ts; custom providers build from config fields.
 */
export function resolveProviderCommand(provider) {
    if (provider.builtin) {
        switch (provider.id) {
            case 'claude':
                return resolveClaudeCommand();
            case 'brain':
                return resolveBrainCommand();
        }
    }
    if (provider.shell && provider.args?.length) {
        // Combine command + args into a single shell string to avoid Node DEP0190 warning
        const parts = [provider.command, ...provider.args].map((a) => a.includes(' ') ? `"${a}"` : a);
        return {
            command: parts.join(' '),
            prefixArgs: [],
            spawnOpts: { shell: true },
        };
    }
    return {
        command: provider.command,
        prefixArgs: provider.args || [],
        spawnOpts: provider.shell ? { shell: true } : {},
    };
}
// ── Internal ───────────────────────────────────────────────────────────────
function loadProvidersFile() {
    try {
        const raw = readFileSync(PROVIDERS_FILE, 'utf-8');
        const parsed = JSON.parse(raw);
        return {
            default: parsed.default,
            providers: Array.isArray(parsed.providers) ? parsed.providers : [],
        };
    }
    catch {
        return { providers: [] };
    }
}
function writeProvidersFile(data) {
    if (!existsSync(CONFIG_DIR)) {
        mkdirSync(CONFIG_DIR, { recursive: true });
    }
    writeFileSync(PROVIDERS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}
//# sourceMappingURL=providers.js.map