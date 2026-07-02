import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, readdirSync, chmodSync } from 'fs';
import { execSync } from 'child_process';
import { join, resolve } from 'path';
import { homedir } from 'os';
import { randomBytes } from 'crypto';
const DEFAULTS = {
    server: 'wss://msclaude.ai',
    dir: process.cwd(),
    name: `Agent-${process.platform}-${process.pid}`,
};
export const CONFIG_DIR = join(homedir(), '.agentlink');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const RUNTIME_FILE = join(CONFIG_DIR, 'agent.json');
const LOG_DIR = join(CONFIG_DIR, 'logs');
function ensureConfigDir() {
    if (!existsSync(CONFIG_DIR)) {
        mkdirSync(CONFIG_DIR, { recursive: true });
    }
}
export function loadConfig() {
    try {
        const raw = readFileSync(CONFIG_FILE, 'utf-8');
        return JSON.parse(raw);
    }
    catch {
        return {};
    }
}
export function saveConfig(partial) {
    ensureConfigDir();
    const existing = loadConfig();
    const merged = { ...existing, ...partial };
    // Remove keys explicitly set to undefined (e.g. clearing password)
    for (const key of Object.keys(merged)) {
        if (merged[key] === undefined) {
            delete merged[key];
        }
    }
    writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2) + '\n', 'utf-8');
}
export function getConfigPath() {
    return CONFIG_FILE;
}
/**
 * Resolve final config: CLI flags > config file > defaults.
 * When ignoreConfigFile is true, skip reading ~/.agentlink/config.json
 * (used by --ephemeral to avoid inheriting production config).
 */
export function resolveConfig(cliOptions, ignoreConfigFile = false) {
    const fileConfig = ignoreConfigFile ? {} : loadConfig();
    const dir = cliOptions.dir || fileConfig.dir || DEFAULTS.dir;
    const msentra = cliOptions.msentra ?? fileConfig.msentra ?? undefined;
    return {
        server: cliOptions.server || fileConfig.server || DEFAULTS.server,
        dir: resolve(dir),
        name: cliOptions.name || fileConfig.name || DEFAULTS.name,
        password: cliOptions.password || fileConfig.password || undefined,
        entra: msentra ? true : (cliOptions.entra ?? fileConfig.entra ?? undefined),
        msentra,
        entraClientId: cliOptions.entraClientId || fileConfig.entraClientId || undefined,
        entraTenantId: cliOptions.entraTenantId || fileConfig.entraTenantId || undefined,
        agent: cliOptions.agent || fileConfig.agent || 'claude',
        msInternal: msentra ? true : (cliOptions.msInternal ?? fileConfig.msInternal ?? undefined),
    };
}
// ── E2E encryption key management ──
/**
 * Convert a Uint8Array to a base64url-encoded string (URL-safe, no padding).
 */
export function encodeBase64Url(bytes) {
    return Buffer.from(bytes).toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}
/**
 * Decode a base64url-encoded string back to Uint8Array.
 */
export function decodeBase64Url(str) {
    // Restore standard base64 chars and padding
    let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4)
        b64 += '=';
    return new Uint8Array(Buffer.from(b64, 'base64'));
}
/**
 * Get or create the E2E encryption key.
 * - Loads from config.json if it exists
 * - Generates a new 32-byte key if not found, persists to config.json
 * - In ephemeral mode (AGENTLINK_NO_STATE), generates in-memory only
 * Returns the raw 32-byte key as Uint8Array.
 */
export function getOrCreateE2EKey(ignoreConfigFile = false) {
    if (!ignoreConfigFile) {
        const config = loadConfig();
        if (config.e2eKey) {
            const decoded = decodeBase64Url(config.e2eKey);
            if (decoded.length === 32) {
                return decoded;
            }
            console.warn('[AgentLink] Invalid e2eKey in config (expected 32 bytes, got ' + decoded.length + '). Regenerating.');
        }
    }
    const key = new Uint8Array(randomBytes(32));
    const encoded = encodeBase64Url(key);
    if (!ignoreConfigFile && !process.env.AGENTLINK_NO_STATE) {
        saveConfig({ e2eKey: encoded });
        // Set restrictive file permissions (user-only) on config.json
        try {
            if (process.platform !== 'win32') {
                chmodSync(join(CONFIG_DIR, 'config.json'), 0o600);
            }
        }
        catch {
            // Best-effort — may fail if file is owned by another user
        }
    }
    return key;
}
export function saveRuntimeState(state) {
    if (process.env.AGENTLINK_NO_STATE)
        return;
    ensureConfigDir();
    writeFileSync(RUNTIME_FILE, JSON.stringify(state, null, 2) + '\n', 'utf-8');
}
export function loadRuntimeState() {
    try {
        const raw = readFileSync(RUNTIME_FILE, 'utf-8');
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
export function clearRuntimeState() {
    if (process.env.AGENTLINK_NO_STATE)
        return;
    try {
        unlinkSync(RUNTIME_FILE);
    }
    catch {
        // file may not exist
    }
}
/** Remove only the pid field from agent.json, preserving sessionId for next start. */
export function clearRuntimePid() {
    if (process.env.AGENTLINK_NO_STATE)
        return;
    const state = loadRuntimeState();
    if (!state)
        return;
    delete state.pid;
    writeFileSync(RUNTIME_FILE, JSON.stringify(state, null, 2) + '\n', 'utf-8');
}
export function getLogDir() {
    if (!existsSync(LOG_DIR)) {
        mkdirSync(LOG_DIR, { recursive: true });
    }
    return LOG_DIR;
}
/** Return today's date as YYYY-MM-DD for log file naming. */
export function getLogDate() {
    const d = new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}
/** Delete log files older than `days` days from the log directory. */
export function cleanOldLogs(days = 7) {
    const dir = getLogDir();
    const cutoff = Date.now() - days * 86400_000;
    let entries;
    try {
        entries = readdirSync(dir);
    }
    catch {
        return;
    }
    for (const name of entries) {
        // Match agent-YYYY-MM-DD.log or agent-YYYY-MM-DD.err
        const m = name.match(/^agent-(\d{4}-\d{2}-\d{2})\.(log|err)$/);
        if (!m)
            continue;
        const fileDate = new Date(m[1] + 'T00:00:00').getTime();
        if (isNaN(fileDate) || fileDate >= cutoff)
            continue;
        try {
            unlinkSync(join(dir, name));
        }
        catch { }
    }
}
// ── Cross-platform process kill ──
export function killProcess(pid) {
    try {
        if (process.platform === 'win32') {
            // On Windows, process.kill(pid, 'SIGTERM') doesn't reliably terminate
            // processes started in separate console windows. Use taskkill instead.
            // Defense-in-depth: 5s timeout so a hanging taskkill can't block the caller indefinitely.
            execSync(`taskkill /pid ${pid} /f /t`, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
        }
        else {
            process.kill(pid, 'SIGTERM');
        }
        return true;
    }
    catch {
        return false;
    }
}
export function isProcessAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
// ── Per-conversation model persistence ──
const CONVERSATION_MODELS_FILE = join(CONFIG_DIR, 'conversation-models.json');
export function getConversationModel(sessionId) {
    try {
        const raw = readFileSync(CONVERSATION_MODELS_FILE, 'utf-8');
        const data = JSON.parse(raw);
        return data[sessionId] || null;
    }
    catch {
        return null;
    }
}
export function setConversationModel(sessionId, model) {
    ensureConfigDir();
    let data = {};
    try {
        data = JSON.parse(readFileSync(CONVERSATION_MODELS_FILE, 'utf-8'));
    }
    catch {
        // file doesn't exist yet
    }
    data[sessionId] = model;
    writeFileSync(CONVERSATION_MODELS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}
export function clearConversationModel(sessionId) {
    let data;
    try {
        data = JSON.parse(readFileSync(CONVERSATION_MODELS_FILE, 'utf-8'));
    }
    catch {
        return;
    }
    delete data[sessionId];
    writeFileSync(CONVERSATION_MODELS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}
// ── Brain data directory ──
// ── Per-conversation permission mode persistence ──
const CONVERSATION_PERMISSIONS_FILE = join(CONFIG_DIR, 'conversation-permissions.json');
export function getConversationPermission(sessionId) {
    try {
        const raw = readFileSync(CONVERSATION_PERMISSIONS_FILE, 'utf-8');
        const data = JSON.parse(raw);
        return data[sessionId] || null;
    }
    catch {
        return null;
    }
}
export function setConversationPermission(sessionId, mode) {
    ensureConfigDir();
    let data = {};
    try {
        data = JSON.parse(readFileSync(CONVERSATION_PERMISSIONS_FILE, 'utf-8'));
    }
    catch {
        // file doesn't exist yet
    }
    data[sessionId] = mode;
    writeFileSync(CONVERSATION_PERMISSIONS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}
export function clearConversationPermission(sessionId) {
    let data;
    try {
        data = JSON.parse(readFileSync(CONVERSATION_PERMISSIONS_FILE, 'utf-8'));
    }
    catch {
        return;
    }
    delete data[sessionId];
    writeFileSync(CONVERSATION_PERMISSIONS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf-8');
}
// ── Brain data directory ──
const BRAIN_INSTALL_FILE = join(homedir(), '.brain', 'install.json');
const BRAIN_DATA_FALLBACK = join(homedir(), 'BrainData');
/**
 * Resolve the Brain data directory.
 * Reads `brain_home` from ~/.brain/install.json; falls back to ~/BrainData.
 */
export function getBrainDataDir() {
    try {
        const data = JSON.parse(readFileSync(BRAIN_INSTALL_FILE, 'utf-8'));
        return data.brain_home ? resolve(data.brain_home) : BRAIN_DATA_FALLBACK;
    }
    catch {
        return BRAIN_DATA_FALLBACK;
    }
}
export function writePidFile(filePath, info) {
    writeFileSync(filePath, JSON.stringify(info, null, 2) + '\n', 'utf-8');
}
export function readPidFile(filePath) {
    try {
        const raw = readFileSync(filePath, 'utf-8');
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=config.js.map