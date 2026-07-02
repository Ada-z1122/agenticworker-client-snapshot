/**
 * Copilot CLI process driver for AgentLink.
 *
 * Parallel to claude.ts but simpler:
 * - Each turn spawns a new `copilot --output-format json` process
 * - Prompt is written to stdin to avoid command-line length limits
 * - No persistent process, no control_request protocol
 * - JSONL stdout parsed and emitted as backend_event messages
 * - Session state stored at ~/.copilot/session-state/<id>/
 */
import { spawn, execFileSync } from 'child_process';
import { createInterface } from 'readline';
import { readdirSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { homedir, platform } from 'os';
import { randomUUID } from 'crypto';
import { processUserMessage } from './history-message-transform.js';
import { copilotCapabilities } from './backends/types.js';
import { CONFIG_DIR } from './config.js';
import { getCleanEnv } from './sdk.js';
import { getProvider, resolveProviderCommand } from './providers.js';
import { FileCache } from './file-cache.js';
// ── Module state ───────────────────────────────────────────────────────────
const conversations = new Map();
const sendFns = new Set();
let globalModel = null;
const MODEL_PATTERN = /^[a-zA-Z0-9._-]+$/;
const CONTEXT_TIERS = new Set(['default', 'long_context']);
const REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
/** Heartbeat interval for turn liveness (15 seconds). */
const TURN_HEARTBEAT_INTERVAL_MS = 15_000;
function generateTurnId() {
    return `turn_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}
// ── Send fanout (same pattern as claude.ts) ────────────────────────────────
function sendFn(msg) {
    for (const fn of sendFns) {
        try {
            fn(msg);
        }
        catch (e) { /* ignore */ }
    }
}
export function addCopilotSendFn(fn) {
    sendFns.add(fn);
    return () => { sendFns.delete(fn); };
}
function resolveDirectExecution(cmdPath) {
    if (platform() !== 'win32')
        return null;
    if (!cmdPath.toLowerCase().endsWith('.cmd'))
        return null;
    const basedir = dirname(cmdPath);
    // npm .cmd wrappers live next to node_modules; the copilot package is
    // @github/copilot with npm-loader.js as its bin entry.
    const scriptPath = join(basedir, 'node_modules', '@github', 'copilot', 'npm-loader.js');
    if (existsSync(scriptPath)) {
        return { exe: process.execPath, script: scriptPath };
    }
    // Fallback: try reading the .cmd to extract the script path.
    // Typical pattern: "%~dp0\node_modules\...\something.js" %*
    try {
        const content = readFileSync(cmdPath, 'utf-8');
        const match = content.match(/"%~dp0\\([^"]+\.js)"/);
        if (match) {
            const fallbackScript = join(basedir, match[1]);
            if (existsSync(fallbackScript)) {
                return { exe: process.execPath, script: fallbackScript };
            }
        }
    }
    catch { /* can't read — fall through */ }
    return null;
}
// ── Session ref helper ─────────────────────────────────────────────────────
function sessionRef(sessionId) {
    return {
        backendType: 'copilot',
        backendSessionId: sessionId,
    };
}
function startCopilotTurn(state) {
    state.turnActive = true;
    state.turnId = generateTurnId();
    state.stateVersion++;
    sendFn({
        type: 'turn_started',
        conversationId: state.conversationId,
        claudeSessionId: state.copilotSessionId,
        turnId: state.turnId,
        stateVersion: state.stateVersion,
    });
    if (!state.heartbeatTimer) {
        state.heartbeatTimer = setInterval(() => {
            if (!state.turnActive) {
                if (state.heartbeatTimer)
                    clearInterval(state.heartbeatTimer);
                state.heartbeatTimer = null;
                return;
            }
            sendFn({
                type: 'turn_heartbeat',
                conversationId: state.conversationId,
                claudeSessionId: state.copilotSessionId,
                turnId: state.turnId,
                stateVersion: state.stateVersion,
                phase: 'running',
                lastActivityAt: Date.now(),
            });
        }, TURN_HEARTBEAT_INTERVAL_MS);
    }
}
function finishCopilotTurn(state) {
    state.turnActive = false;
    state.stateVersion++;
    if (state.heartbeatTimer) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
    }
}
function emitCopilotCancelled(conversationId, state) {
    sendFn({
        type: 'backend_event',
        conversationId,
        event: { type: 'turn_cancelled', session: sessionRef(state?.copilotSessionId || '') },
    });
    sendFn({
        type: 'execution_cancelled',
        conversationId,
        claudeSessionId: state?.copilotSessionId || null,
        turnId: state?.turnId || null,
        stateVersion: state?.stateVersion || 0,
    });
}
function buildCopilotUsage(state, rawUsage) {
    return {
        provider: 'copilot',
        model: state.model || undefined,
        contextTier: state.contextTier || undefined,
        reasoningEffort: state.reasoningEffort || undefined,
        durationMs: Number(rawUsage?.totalApiDurationMs ?? 0),
        sessionDurationMs: Number(rawUsage?.sessionDurationMs ?? 0),
    };
}
function sendCopilotSetupError(state, message) {
    sendFn({
        type: 'backend_event',
        conversationId: state.conversationId,
        event: { type: 'error', message },
    });
    sendFn({
        type: 'backend_event',
        conversationId: state.conversationId,
        event: {
            type: 'turn_completed',
            session: sessionRef(state.copilotSessionId || ''),
        },
    });
    sendFn({
        type: 'turn_completed',
        conversationId: state.conversationId,
        workDir: state.workDir,
        claudeSessionId: state.copilotSessionId,
        turnId: state.turnId,
        stateVersion: state.stateVersion,
    });
}
// ── Resolve copilot executable path ────────────────────────────────────────
let resolvedCopilotPath = null;
function resolveCopilotPath() {
    if (resolvedCopilotPath)
        return resolvedCopilotPath;
    const isWin = platform() === 'win32';
    // Try where/which
    try {
        const bin = isWin ? 'where' : 'which';
        const output = execFileSync(bin, ['copilot'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 5000,
            windowsHide: true,
        }).toString().trim();
        const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
        if (isWin && lines.length > 1) {
            resolvedCopilotPath = lines.find(l => /\.(cmd|exe)$/i.test(l)) || lines[0];
        }
        else {
            resolvedCopilotPath = lines[0] || null;
        }
    }
    catch {
        // where/which failed — try PowerShell on Windows
        if (isWin) {
            try {
                const psOutput = execFileSync('powershell.exe', [
                    '-NoProfile', '-Command',
                    '(Get-Command copilot -ErrorAction SilentlyContinue).Source',
                ], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    timeout: 8000,
                    windowsHide: true,
                }).toString().trim();
                if (psOutput && existsSync(psOutput)) {
                    resolvedCopilotPath = psOutput;
                }
            }
            catch { /* ignore */ }
        }
    }
    if (!resolvedCopilotPath) {
        // Fallback: just use 'copilot' and hope it's in PATH
        resolvedCopilotPath = 'copilot';
    }
    console.log(`[Copilot] Resolved command: ${resolvedCopilotPath}`);
    return resolvedCopilotPath;
}
// ── Conversation management ────────────────────────────────────────────────
export function getCopilotConversation(conversationId) {
    return conversations.get(conversationId);
}
export function getCopilotConversations() {
    return conversations;
}
/**
 * Rebind a running copilot conversation to a new conversationId.
 * Used when web client refreshes and generates a new UUID for the same session.
 * Returns true if a running conversation was found and rebound.
 */
export function rebindCopilotConversation(copilotSessionId, newConvId) {
    for (const [oldConvId, state] of conversations) {
        if ((state.copilotSessionId === copilotSessionId || state.lastCopilotSessionId === copilotSessionId)
            && oldConvId !== newConvId) {
            conversations.delete(oldConvId);
            state.conversationId = newConvId;
            conversations.set(newConvId, state);
            return true;
        }
    }
    return false;
}
export function createCopilotPlaceholder(conversationId, opts) {
    if (conversations.has(conversationId))
        return;
    conversations.set(conversationId, {
        conversationId,
        child: null,
        abortController: null,
        copilotSessionId: null,
        lastCopilotSessionId: null,
        workDir: process.cwd(),
        turnActive: false,
        providerId: opts?.providerId || 'copilot',
        model: null,
        contextTier: null,
        reasoningEffort: null,
        turnId: null,
        stateVersion: 0,
        heartbeatTimer: null,
        sessionNotified: false,
    });
}
export function restartCopilotConversation(conversationId, opts) {
    const state = conversations.get(conversationId);
    const wasTurnActive = state?.turnActive || false;
    const copilotSessionId = state?.copilotSessionId || null;
    if (state) {
        cleanupCopilotConversation(conversationId);
    }
    conversations.set(conversationId, {
        conversationId,
        child: null,
        abortController: null,
        copilotSessionId: null,
        lastCopilotSessionId: copilotSessionId,
        workDir: state?.workDir || process.cwd(),
        turnActive: false,
        providerId: opts?.providerId || state?.providerId || 'copilot',
        model: opts?.model || state?.model || null,
        contextTier: state?.contextTier || null,
        reasoningEffort: state?.reasoningEffort || null,
        turnId: null,
        stateVersion: (state?.stateVersion || 0) + 1,
        heartbeatTimer: null,
        sessionNotified: false,
    });
    return { wasTurnActive, copilotSessionId };
}
export function setModel(conversationId, model) {
    if (conversationId) {
        const state = conversations.get(conversationId);
        if (state)
            state.model = model;
    }
    else {
        globalModel = model;
    }
}
export function normalizeCopilotRunOptions(input) {
    const options = {};
    if (!input)
        return { options };
    if (input.model != null && input.model !== '') {
        if (!MODEL_PATTERN.test(input.model)) {
            return { options, error: `Invalid Copilot model name: ${input.model}` };
        }
        options.model = input.model;
    }
    if (input.context != null && input.context !== '') {
        if (!CONTEXT_TIERS.has(input.context)) {
            return { options, error: `Invalid Copilot context tier: ${input.context}` };
        }
        options.context = input.context;
    }
    if (input.effort != null && input.effort !== '') {
        if (!REASONING_EFFORTS.has(input.effort)) {
            return { options, error: `Invalid Copilot reasoning effort: ${input.effort}` };
        }
        options.effort = input.effort;
    }
    return { options };
}
function processFilesForCopilot(files) {
    if (!files?.length)
        return [];
    const attachDir = join(CONFIG_DIR, 'tmp-attachments');
    if (!existsSync(attachDir)) {
        mkdirSync(attachDir, { recursive: true });
    }
    return files.map((file, index) => {
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const diskName = `${Date.now()}-${index}-${randomUUID().slice(0, 8)}-${safeName}`;
        const diskPath = join(attachDir, diskName);
        writeFileSync(diskPath, Buffer.from(file.data, 'base64'));
        console.log(`[Copilot] Saved attachment: ${diskPath}`);
        return diskPath;
    });
}
export function handleCopilotChat(conversationId, text, workDir, options, files) {
    let state = conversations.get(conversationId);
    if (!state) {
        state = {
            conversationId,
            child: null,
            abortController: null,
            copilotSessionId: null,
            lastCopilotSessionId: null,
            workDir,
            turnActive: false,
            providerId: 'copilot',
            model: null,
            contextTier: null,
            reasoningEffort: null,
            turnId: null,
            stateVersion: 0,
            heartbeatTimer: null,
            sessionNotified: false,
        };
        conversations.set(conversationId, state);
    }
    state.workDir = workDir;
    if (options?.providerId) {
        state.providerId = options.providerId;
    }
    // Determine session to resume
    const resumeId = options?.resumeSessionId
        || state.copilotSessionId
        || state.lastCopilotSessionId;
    if (resumeId) {
        state.copilotSessionId = resumeId;
        state.lastCopilotSessionId = resumeId;
    }
    // For new sessions, pre-assign a sessionId via --session-id so we know it
    // immediately (don't have to wait for the `result` event).
    if (!resumeId) {
        state.copilotSessionId = randomUUID();
    }
    const normalized = normalizeCopilotRunOptions(options?.copilotOptions);
    if (normalized.error) {
        sendCopilotSetupError(state, normalized.error);
        return;
    }
    if (normalized.options.model)
        state.model = normalized.options.model;
    if (normalized.options.context)
        state.contextTier = normalized.options.context;
    if (normalized.options.effort)
        state.reasoningEffort = normalized.options.effort;
    let attachmentPaths;
    try {
        attachmentPaths = processFilesForCopilot(files);
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sendCopilotSetupError(state, `Failed to save Copilot attachment: ${message}`);
        return;
    }
    // Build args. The prompt is sent via stdin (not -p) so large fork-context
    // prompts don't hit Windows command-line length limits.
    const args = [
        '--output-format', 'json',
        '--allow-all',
        '-s',
        '--no-ask-user',
    ];
    if (resumeId) {
        args.push(`--resume=${resumeId}`);
    }
    else {
        args.push(`--session-id=${state.copilotSessionId}`);
    }
    const model = state.model || globalModel;
    if (model) {
        args.push('--model', model);
    }
    if (state.contextTier) {
        args.push('--context', state.contextTier);
    }
    if (state.reasoningEffort) {
        args.push('--effort', state.reasoningEffort);
    }
    for (const attachmentPath of attachmentPaths) {
        args.push('--attachment', attachmentPath);
    }
    args.push('-C', workDir);
    // Spawn copilot process
    const controller = new AbortController();
    state.abortController = controller;
    startCopilotTurn(state);
    // Emit turn_started
    sendFn({
        type: 'backend_event',
        conversationId,
        event: {
            type: 'turn_started',
            session: sessionRef(state.copilotSessionId || 'pending'),
        },
    });
    const provider = getProvider(state.providerId);
    const { command, prefixArgs, spawnOpts } = state.providerId === 'copilot'
        ? { command: resolveCopilotPath(), prefixArgs: [], spawnOpts: {} }
        : resolveProviderCommand(provider);
    // On Windows, .cmd files can't be spawned directly. Resolve the underlying
    // node script when possible; otherwise fall back to cmd.exe /c. The prompt
    // itself goes through stdin, so fallback argument handling stays small.
    const isWin = platform() === 'win32';
    const direct = resolveDirectExecution(command);
    let spawnCmd;
    let spawnArgs;
    if (direct) {
        spawnCmd = direct.exe;
        spawnArgs = [direct.script, ...prefixArgs, ...args];
    }
    else if (isWin) {
        if (command.toLowerCase().endsWith('.cmd')) {
            // Fallback: cmd.exe /c (may truncate multi-line prompts)
            spawnCmd = process.env.COMSPEC || 'cmd.exe';
            spawnArgs = ['/c', command, ...prefixArgs, ...args];
        }
        else {
            spawnCmd = command;
            spawnArgs = [...prefixArgs, ...args];
        }
    }
    else {
        spawnCmd = command;
        spawnArgs = [...prefixArgs, ...args];
    }
    const child = spawn(spawnCmd, spawnArgs, {
        cwd: provider.cwd || workDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...getCleanEnv(), ...(provider.env || {}) },
        signal: controller.signal,
        ...spawnOpts,
        windowsHide: true,
    });
    state.child = child;
    child.stdin?.end(text);
    // Parse JSONL stdout
    const rl = createInterface({ input: child.stdout });
    let stderrBuf = '';
    child.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString();
    });
    rl.on('line', (line) => {
        if (!line.trim())
            return;
        try {
            const event = JSON.parse(line);
            handleCopilotEvent(state, event);
        }
        catch {
            // Non-JSON output, ignore
        }
    });
    child.on('close', (code) => {
        // Ignore close from a stale process — a new turn has already spawned.
        if (state.child !== child)
            return;
        state.child = null;
        state.abortController = null;
        if (state.turnActive) {
            finishCopilotTurn(state);
            // If turn wasn't completed by a result event, emit error or cancellation
            if (code !== 0 && code !== null) {
                const errMsg = stderrBuf.trim() || `Copilot process exited with code ${code}`;
                sendFn({
                    type: 'backend_event',
                    conversationId,
                    event: { type: 'error', message: errMsg },
                });
            }
            // Emit backend_event turn_completed so web clears processing state
            sendFn({
                type: 'backend_event',
                conversationId,
                event: {
                    type: 'turn_completed',
                    session: sessionRef(state.copilotSessionId || ''),
                },
            });
            // Also emit top-level turn_completed for backward compat
            sendFn({
                type: 'turn_completed',
                conversationId,
                workDir: state.workDir,
                claudeSessionId: state.copilotSessionId,
                turnId: state.turnId,
                stateVersion: state.stateVersion,
            });
        }
    });
    child.on('error', (err) => {
        if (state.child !== child)
            return;
        state.child = null;
        finishCopilotTurn(state);
        // If this was a new session (pre-assigned via --session-id), the session
        // was never actually created. Clear the ID so we don't try to --resume it.
        if (!resumeId) {
            state.copilotSessionId = null;
        }
        sendFn({
            type: 'backend_event',
            conversationId,
            event: { type: 'error', message: `Failed to start copilot: ${err.message}` },
        });
        sendFn({
            type: 'backend_event',
            conversationId,
            event: {
                type: 'turn_completed',
                session: sessionRef(state.copilotSessionId || ''),
            },
        });
        sendFn({
            type: 'turn_completed',
            conversationId,
            workDir: state.workDir,
            claudeSessionId: state.copilotSessionId,
            turnId: state.turnId,
            stateVersion: state.stateVersion,
        });
    });
}
// ── JSONL event handler ────────────────────────────────────────────────────
function handleCopilotEvent(state, event) {
    const convId = state.conversationId;
    // On first non-ephemeral event, notify web so sidebar refreshes
    // and currentClaudeSessionId is set correctly.
    if (!state.sessionNotified && !event.ephemeral) {
        state.sessionNotified = true;
        sendFn({
            type: 'backend_event',
            conversationId: convId,
            event: { type: 'session_started', session: sessionRef(state.copilotSessionId || 'pending') },
        });
    }
    const session = sessionRef(state.copilotSessionId || 'pending');
    switch (event.type) {
        case 'assistant.message_delta': {
            const data = event.data;
            if (data?.deltaContent) {
                sendFn({
                    type: 'backend_event',
                    conversationId: convId,
                    event: { type: 'text_delta', session, text: data.deltaContent },
                });
            }
            break;
        }
        case 'assistant.reasoning_delta': {
            const data = event.data;
            if (data?.deltaContent) {
                sendFn({
                    type: 'backend_event',
                    conversationId: convId,
                    event: { type: 'reasoning_delta', session, text: data.deltaContent },
                });
            }
            break;
        }
        case 'assistant.message': {
            const data = event.data;
            if (data?.model) {
                state.model = data.model;
            }
            // Emit tool_started for each tool request (skip report_intent)
            if (data?.toolRequests) {
                for (const tr of data.toolRequests) {
                    if (tr.name === 'report_intent')
                        continue;
                    sendFn({
                        type: 'backend_event',
                        conversationId: convId,
                        event: {
                            type: 'tool_started',
                            session,
                            tool: {
                                id: tr.toolCallId,
                                name: tr.name,
                                itemKind: tr.name,
                                input: tr.arguments,
                                status: 'in_progress',
                            },
                        },
                    });
                }
            }
            break;
        }
        case 'tool.execution_complete': {
            const data = event.data;
            if (data?.toolCallId) {
                // Skip report_intent results
                if (data.toolName === 'report_intent')
                    break;
                sendFn({
                    type: 'backend_event',
                    conversationId: convId,
                    event: {
                        type: 'tool_completed',
                        session,
                        tool: {
                            id: data.toolCallId,
                            name: data.toolName || '',
                            output: data.success
                                ? (data.result?.content || data.result?.detailedContent)
                                : (data.error?.message || 'Tool execution failed'),
                            isError: !data.success,
                            status: 'completed',
                        },
                    },
                });
            }
            break;
        }
        case 'session.tools_updated': {
            const data = event.data;
            if (data?.model) {
                state.model = data.model;
            }
            break;
        }
        case 'result': {
            const sessionId = event.sessionId;
            if (sessionId) {
                state.copilotSessionId = sessionId;
                state.lastCopilotSessionId = sessionId;
            }
            finishCopilotTurn(state);
            const usage = buildCopilotUsage(state, event.usage);
            // Emit backend_event turn_completed
            sendFn({
                type: 'backend_event',
                conversationId: convId,
                event: {
                    type: 'turn_completed',
                    session: sessionRef(state.copilotSessionId || ''),
                    usage,
                },
            });
            // Also emit top-level turn_completed (for backward compat with web)
            sendFn({
                type: 'turn_completed',
                conversationId: convId,
                workDir: state.workDir,
                claudeSessionId: state.copilotSessionId,
                turnId: state.turnId,
                stateVersion: state.stateVersion,
                usage,
            });
            break;
        }
    }
}
// ── Cancel ──────────────────────────────────────────────────────────────────
export function cancelCopilotExecution(conversationId) {
    const state = conversations.get(conversationId);
    if (!state) {
        emitCopilotCancelled(conversationId);
        return;
    }
    if (!state.child) {
        if (state.turnActive) {
            finishCopilotTurn(state);
        }
        emitCopilotCancelled(conversationId, state);
        return;
    }
    finishCopilotTurn(state);
    emitCopilotCancelled(conversationId, state);
    if (platform() === 'win32') {
        try {
            spawn('cmd', ['/c', 'taskkill', '/pid', String(state.child.pid), '/f', '/t'], {
                stdio: 'ignore',
                windowsHide: true,
            });
        }
        catch { /* ignore */ }
    }
    else {
        state.child.kill('SIGTERM');
    }
    state.child = null;
    state.abortController = null;
}
function cleanupCopilotConversation(conversationId) {
    const state = conversations.get(conversationId);
    if (!state)
        return;
    if (state.child) {
        cancelCopilotExecution(conversationId);
    }
    if (state.heartbeatTimer) {
        clearInterval(state.heartbeatTimer);
        state.heartbeatTimer = null;
    }
    // Preserve session ID for resume
    if (state.copilotSessionId) {
        state.lastCopilotSessionId = state.copilotSessionId;
    }
    conversations.delete(conversationId);
}
export function cleanupAllCopilotConversations() {
    for (const convId of conversations.keys()) {
        cleanupCopilotConversation(convId);
    }
}
// ── Session listing ────────────────────────────────────────────────────────
const COPILOT_SESSION_DIR = join(homedir(), '.copilot', 'session-state');
const COPILOT_SESSION_LIST_LIMIT = 150;
function normalizeCursorPath(value) {
    const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function normalizeSessionLimit(limit) {
    if (limit == null)
        return COPILOT_SESSION_LIST_LIMIT;
    if (limit === Number.POSITIVE_INFINITY)
        return Number.POSITIVE_INFINITY;
    if (!Number.isFinite(limit) || limit <= 0)
        return COPILOT_SESSION_LIST_LIMIT;
    return Math.min(Math.floor(limit), 500);
}
function compareCursorSortKeys(a, b) {
    const lastModifiedDiff = b.lastModified - a.lastModified;
    if (lastModifiedDiff !== 0)
        return lastModifiedDiff;
    const sessionDiff = a.sessionId.localeCompare(b.sessionId);
    if (sessionDiff !== 0)
        return sessionDiff;
    return a.tieBreaker.localeCompare(b.tieBreaker);
}
function encodeCopilotCursor(scope, sortKey, workDir) {
    return Buffer.from(JSON.stringify({
        v: 1,
        provider: 'copilot',
        scope,
        ...(scope === 'workdir' && workDir ? { workDir: normalizeCursorPath(workDir) } : {}),
        lastModified: sortKey.lastModified,
        sessionId: sortKey.sessionId,
        tieBreaker: sortKey.tieBreaker,
    }), 'utf-8').toString('base64url');
}
function decodeCopilotCursor(cursor, scope, workDir) {
    let parsed;
    try {
        parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    }
    catch {
        throw new Error('Invalid copilot session list cursor');
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid copilot session list cursor');
    }
    const value = parsed;
    if (value.v !== 1
        || value.provider !== 'copilot'
        || value.scope !== scope
        || typeof value.lastModified !== 'number'
        || !Number.isFinite(value.lastModified)
        || typeof value.sessionId !== 'string'
        || typeof value.tieBreaker !== 'string') {
        throw new Error('Invalid copilot session list cursor');
    }
    if (scope === 'workdir' && value.workDir !== normalizeCursorPath(workDir || '')) {
        throw new Error('Copilot session list cursor does not match requested workDir');
    }
    return { lastModified: value.lastModified, sessionId: value.sessionId, tieBreaker: value.tieBreaker };
}
function parseSimpleYaml(content) {
    const result = {};
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const match = lines[i].match(/^(\w[\w_-]*)\s*:\s*(.*)$/);
        if (!match)
            continue;
        let val = match[2].trim();
        // Handle YAML block scalars (|-, |, >-, >) — collect indented continuation lines
        if (val === '|-' || val === '|' || val === '>-' || val === '>') {
            const blockLines = [];
            while (i + 1 < lines.length && (lines[i + 1].startsWith('  ') || lines[i + 1] === '')) {
                i++;
                if (lines[i] === '') {
                    blockLines.push('');
                }
                else {
                    blockLines.push(lines[i].replace(/^ {2}/, ''));
                }
            }
            val = blockLines.join(val.startsWith('>') ? ' ' : '\n').trim();
        }
        else {
            // Remove quotes
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
        }
        result[match[1]] = val;
    }
    return result;
}
function parseCopilotWorkspaceYaml(filePath, stats) {
    const yaml = parseSimpleYaml(readFileSync(filePath, 'utf-8'));
    const sourceDir = filePath.replace(/\\/g, '/').split('/').slice(-2, -1)[0] || '';
    const cwd = yaml.cwd || '';
    const updatedAt = yaml.updated_at ? new Date(yaml.updated_at).getTime() : 0;
    const title = yaml.name || 'Untitled';
    const folderName = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd;
    return {
        sessionId: yaml.id || sourceDir,
        title,
        preview: title.length > 60 ? title.substring(0, 60) + '...' : title,
        lastModified: updatedAt || stats.mtimeMs,
        projectPath: cwd,
        projectFolder: folderName,
        sourcePath: filePath,
    };
}
const copilotWorkspaceCache = new FileCache({
    name: 'copilot-workspace',
    compute: parseCopilotWorkspaceYaml,
    maxEntries: 10000,
    ttlMs: 0,
    debug: false,
});
function listCopilotWorkspaceFiles() {
    if (!existsSync(COPILOT_SESSION_DIR))
        return [];
    try {
        const dirs = readdirSync(COPILOT_SESSION_DIR, { withFileTypes: true });
        const files = [];
        for (const dir of dirs) {
            if (!dir.isDirectory())
                continue;
            const wsPath = join(COPILOT_SESSION_DIR, dir.name, 'workspace.yaml');
            if (existsSync(wsPath))
                files.push(wsPath);
        }
        return files;
    }
    catch {
        return [];
    }
}
function getCopilotSessionEntries(workDir) {
    const normalizedWorkDir = workDir ? normalizeCursorPath(workDir) : '';
    const entries = [];
    for (const wsPath of listCopilotWorkspaceFiles()) {
        const parsed = copilotWorkspaceCache.get(wsPath);
        if (!parsed)
            continue;
        if (normalizedWorkDir && normalizeCursorPath(parsed.projectPath) !== normalizedWorkDir)
            continue;
        entries.push({
            session: parsed,
            sortKey: {
                lastModified: parsed.lastModified,
                sessionId: parsed.sessionId,
                tieBreaker: normalizeCursorPath(wsPath),
            },
        });
    }
    entries.sort((a, b) => compareCursorSortKeys(a.sortKey, b.sortKey));
    return entries;
}
export function listCopilotSessions(workDir) {
    return listCopilotSessionsPage(workDir, { limit: Number.POSITIVE_INFINITY }).sessions;
}
export function listCopilotSessionsPage(workDir, options = {}) {
    const entries = getCopilotSessionEntries(workDir);
    const limit = normalizeSessionLimit(options.limit);
    let startIndex = 0;
    if (options.cursor) {
        const cursor = decodeCopilotCursor(options.cursor, 'workdir', workDir);
        startIndex = entries.findIndex(entry => compareCursorSortKeys(entry.sortKey, cursor) > 0);
        if (startIndex < 0)
            return { sessions: [], hasMore: false };
    }
    const pageEntries = limit === Number.POSITIVE_INFINITY
        ? entries.slice(startIndex)
        : entries.slice(startIndex, startIndex + limit);
    const nextIndex = startIndex + pageEntries.length;
    const hasMore = nextIndex < entries.length;
    return {
        sessions: pageEntries.map(({ session }) => ({
            sessionId: session.sessionId,
            title: session.title,
            preview: session.preview,
            lastModified: session.lastModified,
        })),
        hasMore,
        ...(hasMore && pageEntries.length > 0 ? { nextCursor: encodeCopilotCursor('workdir', pageEntries[pageEntries.length - 1].sortKey, workDir) } : {}),
    };
}
// ── Session history ────────────────────────────────────────────────────────
export function readCopilotSessionMessages(_workDir, sessionId) {
    const eventsPath = join(COPILOT_SESSION_DIR, sessionId, 'events.jsonl');
    if (!existsSync(eventsPath))
        return [];
    const messages = [];
    try {
        const content = readFileSync(eventsPath, 'utf-8');
        for (const line of content.split('\n')) {
            if (!line.trim())
                continue;
            try {
                const event = JSON.parse(line);
                // Skip ephemeral events
                if (event.ephemeral)
                    continue;
                switch (event.type) {
                    case 'user.message': {
                        const data = event.data;
                        if (data?.content) {
                            const processed = processUserMessage(data.content, event.timestamp || event.createdAt);
                            messages.push(...processed.prefixEntries);
                            if (processed.userEntry)
                                messages.push(processed.userEntry);
                        }
                        break;
                    }
                    case 'assistant.message': {
                        const data = event.data;
                        // Add thinking message if reasoning is present
                        if (data?.reasoningText) {
                            messages.push({ role: 'assistant', content: data.reasoningText, isThinking: true });
                        }
                        if (data?.content) {
                            messages.push({ role: 'assistant', content: data.content });
                        }
                        if (data?.toolRequests) {
                            for (const tr of data.toolRequests) {
                                if (tr.name === 'report_intent')
                                    continue;
                                messages.push({
                                    role: 'tool',
                                    content: '',
                                    toolName: tr.name,
                                    toolInput: JSON.stringify(tr.arguments || {}),
                                });
                            }
                        }
                        break;
                    }
                    case 'tool.execution_complete': {
                        const data = event.data;
                        if (data?.toolName === 'report_intent')
                            break;
                        if (data) {
                            // Find the most recent tool message without output and update it
                            for (let i = messages.length - 1; i >= 0; i--) {
                                if (messages[i].role === 'tool' && messages[i].toolName === data.toolName && !messages[i].toolOutput) {
                                    messages[i].toolOutput = data.success
                                        ? (data.result?.content || '')
                                        : (data.error?.message || 'Failed');
                                    break;
                                }
                            }
                        }
                        break;
                    }
                }
            }
            catch {
                // Skip unparseable lines
            }
        }
    }
    catch {
        // File not readable
    }
    return messages;
}
export function listAllCopilotSessions(limit = 500) {
    return listAllCopilotSessionsPage({ limit }).sessions;
}
export function listAllCopilotSessionsPage(options = {}) {
    const entries = getCopilotSessionEntries();
    const limit = normalizeSessionLimit(options.limit);
    let startIndex = 0;
    if (options.cursor) {
        const cursor = decodeCopilotCursor(options.cursor, 'global');
        startIndex = entries.findIndex(entry => compareCursorSortKeys(entry.sortKey, cursor) > 0);
        if (startIndex < 0)
            return { sessions: [], hasMore: false, indexState: 'ready' };
    }
    const pageEntries = limit === Number.POSITIVE_INFINITY
        ? entries.slice(startIndex)
        : entries.slice(startIndex, startIndex + limit);
    const nextIndex = startIndex + pageEntries.length;
    const hasMore = nextIndex < entries.length;
    return {
        sessions: pageEntries.map(({ session }) => ({
            sessionId: session.sessionId,
            projectPath: session.projectPath,
            projectFolder: session.projectFolder,
            stableIdentity: normalizeCursorPath(session.sourcePath),
            title: session.title,
            firstPrompt: session.title,
            lastModified: session.lastModified,
        })),
        hasMore,
        ...(hasMore && pageEntries.length > 0 ? { nextCursor: encodeCopilotCursor('global', pageEntries[pageEntries.length - 1].sortKey) } : {}),
        indexState: 'ready',
    };
}
// ── Session rename ─────────────────────────────────────────────────────────
export function renameCopilotSession(_workDir, sessionId, newTitle) {
    const wsPath = resolve(COPILOT_SESSION_DIR, sessionId, 'workspace.yaml');
    if (!wsPath.startsWith(resolve(COPILOT_SESSION_DIR)))
        return false;
    if (!existsSync(wsPath))
        return false;
    try {
        let content = readFileSync(wsPath, 'utf-8');
        // Replace name: line
        content = content.replace(/^name:\s*.*/m, `name: ${newTitle}`);
        // Set user_named: true
        content = content.replace(/^user_named:\s*.*/m, 'user_named: true');
        writeFileSync(wsPath, content, 'utf-8');
        return true;
    }
    catch {
        return false;
    }
}
// ── Session deletion ───────────────────────────────────────────────────────
export function deleteCopilotSession(_workDir, sessionId) {
    const sessionDir = resolve(COPILOT_SESSION_DIR, sessionId);
    // Prevent path traversal — ensure resolved path is under session-state dir
    if (!sessionDir.startsWith(resolve(COPILOT_SESSION_DIR)))
        return false;
    if (!existsSync(sessionDir))
        return false;
    try {
        rmSync(sessionDir, { recursive: true, force: true });
        return true;
    }
    catch {
        return false;
    }
}
// ── Capabilities export ────────────────────────────────────────────────────
export { copilotCapabilities };
//# sourceMappingURL=copilot.js.map