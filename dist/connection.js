import WebSocket from 'ws';
import os from 'os';
import path from 'path';
import { performance } from 'perf_hooks';
import { createRequire } from 'module';
import { loadRuntimeState, saveRuntimeState, getBrainDataDir, getConversationPermission, setConversationPermission, clearConversationPermission, getOrCreateE2EKey, encodeBase64Url, CONFIG_DIR } from './config.js';
import { handleListDirectory, handleReadFile, handleUpdateFile, handleCreateFile, handleCreateDirectory, handleDeleteFile, handleUploadFile, handleUploadFileChunk, handleDownloadFile, handleDownloadChunkAck } from './directory-handlers.js';
import { handleGitStatus, handleGitDiff, handleGitStage, handleGitUnstage, handleGitDiscard, handleGitCommit, handleGitWorktreeList, handleGitStash, handleGitPull, handleGitPush, handleGitDeleteFile, resolveToRepoRoot } from './git-handlers.js';
import { handleCreateTeam, handleDissolveTeam, handleListTeams, handleGetTeam, handleGetTeamAgentHistory, handleDeleteTeam, handleRenameTeam } from './team-handlers.js';
import { handleCreateLoop, handleUpdateLoop, handleDeleteLoop, handleListLoops, handleGetLoop, handleRunLoop, handleCancelLoopExecution, handleListLoopExecutions, handleGetLoopExecutionMessages, handleQueryLoopStatus } from './loop-handlers.js';
import { loadSessionMetadata, loadAllSessionMetadata, deleteSessionMetadata } from './session-metadata.js';
import { listRecaps, getRecapDetail, runActionItemsCli } from './recap.js';
import { listActions, getActionDetail } from './action.js';
import { listIcms } from './playground-icm.js';
import { listBriefings, getBriefingDetail } from './briefing.js';
import { listDevops, getDevopsDetail } from './devops.js';
import { listProjects, getProjectDetail } from './project.js';
import { brainSearch, getSearchIndexStats } from './search.js';
import { listBrainSessions, loadBrainChatEntries, sendBrainChatMessage, getBrainSessionStatus, deleteBrainSession } from './brain-chat.js';
import { listProviders, saveProvider, deleteProvider, getDefaultProviderId, setDefaultProviderId, getBackendTypeForProvider } from './providers.js';
import { createTunnelHandler } from './tunnel.js';
import { createTerminalManager } from './terminal.js';
import { mkdirSync } from 'fs';
const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const TEAM_SESSIONS_DIR = path.join(CONFIG_DIR, 'team-sessions');
const LOOP_SESSIONS_DIR = path.join(CONFIG_DIR, 'loop-sessions');
import { handleChat as claudeHandleChat, addSendFn, abort as abortClaude, abortAll as abortAllClaude, cancelExecution as claudeCancelExecution, handleUserAnswer, handleToolPermissionResponse, handleBtwQuestion, getConversation, getConversations, getIsCompacting, clearSessionId, evictByClaudeSessionId, rebindConversation, addOutputObserver, removeOutputObserver, addCloseObserver, removeCloseObserver, setOutputObserver, clearOutputObserver, setCloseObserver, clearCloseObserver, restartConversation, createPlaceholderConversation, getPendingQuestions, getPendingToolPermissions, setModel, addOnSessionStarted, getBackendType, setBackendType, isCopilotBackend, addCopilotSendFn, handleCopilotChat, cancelCopilotExecution, listCopilotSessionsPage, listAllCopilotSessionsPage, readCopilotSessionMessages, deleteCopilotSession, renameCopilotSession, getCopilotConversation, getCopilotConversations, createCopilotPlaceholder, restartCopilotConversation, rebindCopilotConversation, copilotCapabilities } from './runtime.js';
import { DEFAULT_SESSION_LIST_LIMIT, LEGACY_SESSION_LIST_CAP, listSessions, listSessionsPageAsync, readSessionMessages, deleteSession, renameSession, listAllRecentSessionsPage, getSessionCacheStats } from './history.js';
import { claudeCapabilities } from './backends/types.js';
import { searchSessions } from './search-sessions.js';
import { formatSessionExport, isSessionExportFormat } from './session-export.js';
import { listMemoryFiles, updateMemoryFile, deleteMemoryFile } from './memory.js';
import { decodeKey, parseMessage, encryptAndSend, e2eEncrypt, e2eDecrypt, isE2EEncrypted } from './encryption.js';
import { setTeamSendFn, setTeamClaudeFns, getActiveTeam, serializeTeam } from './team.js';
import { refreshEntraToken, isTokenExpired } from './entra.js';
import { initEntraTimers, startEntraRetryTimer, stopEntraRetryTimer, scheduleEntraRefresh, cancelEntraRefresh, } from './agent-entra-timer.js';
import { initScheduler, getRunningExecutions, } from './scheduler.js';
let tunnelHandler = null;
let terminalManager = null;
const RECONNECT_BASE_DELAY = 1000;
const RECONNECT_MAX_DELAY = 10_000;
const HEARTBEAT_INTERVAL = 45_000; // Send ping every 45s (staggered from server's 30s)
const HEARTBEAT_TIMEOUT = 15_000; // Max wait for pong before declaring dead
const MAX_SESSION_EXPORT_BYTES = 8 * 1024 * 1024;
const SESSION_EXPORT_CHUNK_SIZE = 64 * 1024;
const state = {
    ws: null,
    sessionId: null,
    sessionKey: null,
    e2eKey: null,
    e2eNegotiated: false,
    reconnectAttempts: 0,
    shouldReconnect: true,
    workDir: process.cwd(),
    config: null,
    entraToken: null,
};
let unsubscribeSend = null;
let unsubscribeCopilotSend = null;
let unsubscribeSessionStarted = null;
let heartbeatInterval = null;
let heartbeatTimeout = null;
// Wire Entra timer module to this connection's state and send fn.
initEntraTimers({
    getToken: () => state.entraToken,
    setToken: (token) => { state.entraToken = token; },
    send: (msg) => send(msg),
});
/**
 * Set the Entra token for this connection. Called before connect()
 * after the CLI acquires the token (interactive browser flow or cache).
 */
export function setEntraToken(token) {
    state.entraToken = token;
}
/**
 * Connect to the relay server. Returns the sessionId on first successful registration.
 * Reconnects are handled internally — this Promise only covers the initial connect.
 */
export function connect(config) {
    state.workDir = config.dir;
    state.config = config;
    state.shouldReconnect = true;
    // Initialize E2E encryption key
    const ignoreConfig = !!process.env.AGENTLINK_NO_STATE;
    state.e2eKey = getOrCreateE2EKey(ignoreConfig);
    // Restore previous sessionId so the session URL survives agent restarts (e.g. upgrade)
    const prev = loadRuntimeState();
    if (prev?.sessionId && prev.server === config.server) {
        state.sessionId = prev.sessionId;
        console.log(`[AgentLink] Restoring session: ${prev.sessionId}`);
    }
    // Wire up the Claude module to send messages through our WebSocket.
    // Use additive subscribers so the ClaudeBackend adapter (PR3+) can coexist;
    // capture unsubscribes so disconnect() can detach without leaks.
    if (unsubscribeSend) {
        try {
            unsubscribeSend();
        }
        catch { /* ignore */ }
    }
    unsubscribeSend = addSendFn(send);
    // Also wire up copilot module to send through same WebSocket
    if (unsubscribeCopilotSend) {
        try {
            unsubscribeCopilotSend();
        }
        catch { /* ignore */ }
    }
    unsubscribeCopilotSend = addCopilotSendFn(send);
    // Wire up action item session linkage
    if (unsubscribeSessionStarted) {
        try {
            unsubscribeSessionStarted();
        }
        catch { /* ignore */ }
    }
    unsubscribeSessionStarted = addOnSessionStarted(checkPendingActionItem);
    // Initialize the tunnel handler for port proxy
    tunnelHandler = createTunnelHandler(send);
    // Initialize the terminal manager for web terminal
    terminalManager = createTerminalManager(send);
    // Wire up the Team module with send and claude dependencies
    setTeamSendFn(send);
    setTeamClaudeFns({
        handleChat: claudeHandleChat,
        cancelExecution: claudeCancelExecution,
        addOutputObserver,
        removeOutputObserver,
        addCloseObserver,
        removeCloseObserver,
        // Deprecated aliases kept for team.ts backward compat
        setOutputObserver,
        clearOutputObserver,
        setCloseObserver,
        clearCloseObserver,
    });
    // Initialize the Loop scheduler
    initScheduler({
        send,
        handleChat: claudeHandleChat,
        cancelExecution: claudeCancelExecution,
        addOutputObserver,
        removeOutputObserver,
        addCloseObserver,
        removeCloseObserver,
    });
    return new Promise((resolve, reject) => {
        doConnect(config, (sessionId) => resolve(sessionId), (err) => reject(err));
    });
}
function stopHeartbeat() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
    if (heartbeatTimeout) {
        clearTimeout(heartbeatTimeout);
        heartbeatTimeout = null;
    }
}
function startHeartbeat() {
    stopHeartbeat();
    if (!state.ws)
        return;
    const ws = state.ws;
    function sendPing() {
        // Staleness guard: if state.ws has changed, this timer belongs to an
        // old connection — stop and let the new connection manage its own.
        if (state.ws !== ws) {
            stopHeartbeat();
            return;
        }
        if (ws.readyState !== WebSocket.OPEN)
            return;
        try {
            ws.ping();
        }
        catch {
            return;
        }
        heartbeatTimeout = setTimeout(() => {
            heartbeatTimeout = null;
            if (state.ws !== ws)
                return;
            if (ws.readyState !== WebSocket.OPEN)
                return;
            console.warn('[AgentLink] Heartbeat timeout — server unresponsive, reconnecting...');
            ws.terminate();
        }, HEARTBEAT_TIMEOUT);
    }
    ws.on('pong', () => {
        if (heartbeatTimeout) {
            clearTimeout(heartbeatTimeout);
            heartbeatTimeout = null;
        }
    });
    sendPing();
    heartbeatInterval = setInterval(sendPing, HEARTBEAT_INTERVAL);
}
/**
 * Internal connect. Calls onRegistered on success, onError on failure.
 * For reconnects, both callbacks are no-ops.
 */
function doConnect(config, onRegistered, onError) {
    const wsUrl = buildWsUrl(config);
    console.log(`[AgentLink] Connecting to ${config.server}...${state.sessionId ? ` (session: ${state.sessionId})` : ''}`);
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    let settled = false;
    ws.on('open', () => {
        state.reconnectAttempts = 0;
        console.log('[AgentLink] Connected to server');
        startHeartbeat();
    });
    ws.on('message', async (data) => {
        try {
            const raw = data.toString();
            let parsed;
            try {
                parsed = JSON.parse(raw);
            }
            catch {
                console.error('[AgentLink] Failed to parse message');
                return;
            }
            if (parsed.type === 'registered') {
                const newSessionId = parsed.sessionId;
                const previousSessionId = state.sessionId;
                state.sessionId = newSessionId;
                if (typeof parsed.sessionKey === 'string') {
                    state.sessionKey = decodeKey(parsed.sessionKey);
                }
                if (!settled) {
                    settled = true;
                    onRegistered(state.sessionId);
                }
                // Always check for session ID changes and update runtime state
                if (previousSessionId && previousSessionId !== newSessionId) {
                    console.warn(`[AgentLink] Session ID changed: ${previousSessionId} → ${newSessionId}`);
                    const prev = loadRuntimeState();
                    if (prev) {
                        const httpBase = (state.config?.server || '')
                            .replace(/^wss:/, 'https:')
                            .replace(/^ws:/, 'http:');
                        const e2eFragment = state.e2eKey ? `#/?k=${encodeBase64Url(state.e2eKey)}` : '';
                        saveRuntimeState({
                            ...prev,
                            sessionId: newSessionId,
                            sessionUrl: `${httpBase}/${state.config?.entra ? 'ms' : 's'}/${newSessionId}${e2eFragment}`,
                        });
                    }
                }
                console.log(`[AgentLink] Registered, session: ${state.sessionId}`);
                // Sync initial proxy config to server
                if (tunnelHandler) {
                    send({ type: 'proxy_config_updated', config: tunnelHandler.getProxyConfig() });
                }
                // Send Entra auth token if in Entra mode
                if (state.config?.entra) {
                    if (state.entraToken) {
                        if (isTokenExpired(state.entraToken.idToken)) {
                            // Token expired (e.g. laptop sleep froze setTimeout) — refresh first
                            console.log('[AgentLink] Entra token expired, refreshing before auth...');
                            refreshEntraToken(false).then((token) => {
                                state.entraToken = token;
                                console.log('[AgentLink] Entra token refreshed, sending entra_auth...');
                                send({ type: 'entra_auth', token: token.idToken });
                                scheduleEntraRefresh();
                            }).catch((err) => {
                                console.warn('[AgentLink] Pre-auth refresh failed:', err.message);
                                // Send expired token anyway — server clockTolerance may accept it
                                send({ type: 'entra_auth', token: state.entraToken.idToken });
                            });
                        }
                        else {
                            console.log('[AgentLink] Sending entra_auth to server...');
                            send({ type: 'entra_auth', token: state.entraToken.idToken });
                            scheduleEntraRefresh();
                        }
                    }
                    else {
                        // No in-memory token (e.g. reconnect after restart) — try refresh from cache
                        console.log('[AgentLink] No Entra token, attempting refresh from cache...');
                        refreshEntraToken(false).then((token) => {
                            state.entraToken = token;
                            console.log('[AgentLink] Entra token refreshed, sending entra_auth...');
                            send({ type: 'entra_auth', token: token.idToken });
                        }).catch((err) => {
                            console.warn('[AgentLink] Entra token refresh failed:', err.message);
                            startEntraRetryTimer();
                        });
                    }
                }
            }
            else {
                let msg = await parseMessage(raw, state.sessionKey);
                if (msg) {
                    // E2E decryption layer
                    if (isE2EEncrypted(msg) && state.e2eKey) {
                        const decrypted = await e2eDecrypt(msg, state.e2eKey);
                        if (decrypted) {
                            msg = decrypted;
                        }
                        else {
                            console.error('[AgentLink] Failed to E2E-decrypt message');
                            return;
                        }
                    }
                    // Handle E2E status from web client (scheme D: single-mode toggle).
                    // enabled: true  → client has key, switch to E2E mode
                    // enabled: false → client has no key, switch to plaintext mode
                    if (msg.type === 'e2e_status') {
                        const enabled = !!msg.enabled;
                        if (enabled) {
                            console.log('[AgentLink] Web client enabled E2E encryption');
                            state.e2eNegotiated = true;
                            // Send ack E2E-encrypted so client can verify key correctness
                            if (state.e2eKey && state.ws && state.ws.readyState === WebSocket.OPEN) {
                                const ackPayload = await e2eEncrypt({ type: 'e2e_status_ack', enabled: true }, state.e2eKey);
                                await encryptAndSend(state.ws, ackPayload, state.sessionKey);
                            }
                        }
                        else {
                            console.log('[AgentLink] Web client disabled E2E encryption');
                            state.e2eNegotiated = false;
                            // Send plaintext ack (no E2E wrapping). Include e2eAvailable so
                            // the web client knows it can upgrade by using the key URL.
                            if (state.ws && state.ws.readyState === WebSocket.OPEN) {
                                const ack = { type: 'e2e_status_ack', enabled: false };
                                if (state.e2eKey)
                                    ack.e2eAvailable = true;
                                await encryptAndSend(state.ws, ack, state.sessionKey);
                            }
                        }
                        return;
                    }
                    handleServerMessage(msg);
                }
                else {
                    console.error(`[AgentLink] Failed to decrypt message (key=${state.sessionKey ? 'set' : 'null'}, raw=${raw.slice(0, 120)})`);
                }
            }
        }
        catch (err) {
            console.error('[AgentLink] Unhandled error in message handler:', err.message, err.stack);
        }
    });
    ws.on('close', () => {
        stopHeartbeat();
        console.log('[AgentLink] Disconnected from server');
        if (state.shouldReconnect) {
            scheduleReconnect(config);
        }
    });
    ws.on('error', (err) => {
        console.error(`[AgentLink] WebSocket error: ${err.message}`);
        // On first connect, reject the promise so index.ts can handle the error.
        // On reconnect, do nothing — close handler will schedule another attempt.
        if (!settled && !state.sessionId) {
            settled = true;
            onError(err);
        }
    });
}
/** Get the E2E key for embedding in the session URL. */
export function getE2EKey() {
    return state.e2eKey;
}
export function disconnect() {
    state.shouldReconnect = false;
    stopHeartbeat();
    stopEntraRetryTimer();
    cancelEntraRefresh();
    abortAllClaude();
    if (unsubscribeSend) {
        try {
            unsubscribeSend();
        }
        catch { /* ignore */ }
        unsubscribeSend = null;
    }
    if (unsubscribeSessionStarted) {
        try {
            unsubscribeSessionStarted();
        }
        catch { /* ignore */ }
        unsubscribeSessionStarted = null;
    }
    if (tunnelHandler)
        tunnelHandler.cleanup();
    if (terminalManager)
        terminalManager.cleanup();
    if (state.ws) {
        state.ws.close();
        state.ws = null;
    }
}
let sendQueue = Promise.resolve();
export function send(msg) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        sendQueue = sendQueue.then(async () => {
            if (!state.ws || state.ws.readyState !== WebSocket.OPEN)
                return;
            let payload = msg;
            // Don't E2E-encrypt messages the server must inspect (it only decrypts
            // the transport layer, not the E2E layer):
            //   - ping/pong: keepalive, must work even with wrong E2E key
            //   - entra_auth: server validates JWT and gates all other messages
            //   - workdir_changed: server syncs its agent state
            //   - proxy_config_updated: server caches proxy config for web clients
            //   - tunnel_response / tunnel_ws_*: server-to-server relay for port proxy;
            //     server must read these to match pendingRequests and forward to web
            const skipE2E = [
                'ping', 'pong', 'entra_auth', 'workdir_changed', 'proxy_config_updated',
                'tunnel_response', 'tunnel_ws_opened', 'tunnel_ws_message',
                'tunnel_ws_close', 'tunnel_ws_error',
            ];
            if (state.e2eKey && state.e2eNegotiated && !skipE2E.includes(msg.type)) {
                payload = await e2eEncrypt(msg, state.e2eKey);
            }
            return encryptAndSend(state.ws, payload, state.sessionKey);
        }).catch((err) => {
            console.error(`[AgentLink] send() failed for ${msg.type}:`, err.message);
        });
    }
    else {
        console.warn(`[AgentLink] Cannot send ${msg.type}: WebSocket not open (readyState=${state.ws?.readyState})`);
    }
}
function buildWsUrl(config) {
    const base = config.server.replace(/\/$/, '');
    const params = new URLSearchParams({
        type: 'agent',
        id: config.name,
        name: config.name,
        workDir: state.workDir,
        hostname: os.hostname(),
        version: pkg.version,
    });
    // On reconnect, send previous sessionId so the URL stays valid
    if (state.sessionId) {
        params.set('sessionId', state.sessionId);
    }
    else {
        console.warn('[AgentLink] No sessionId to send on reconnect — server will assign a new one');
    }
    // Send password if configured (server will hash it)
    if (config.password) {
        params.set('password', config.password);
    }
    // Send entra flag if enabled
    if (config.entra) {
        params.set('entra', '1');
    }
    if (config.msInternal) {
        params.set('msInternal', '1');
    }
    // Forward selected backend so the server can route accordingly. Default
    // 'claude' makes this a no-op for existing servers that ignore the param.
    params.set('backendType', config.agent ?? 'claude');
    return `${base}/?${params}`;
}
function scheduleReconnect(config) {
    const delay = Math.min(RECONNECT_BASE_DELAY * Math.pow(1.5, state.reconnectAttempts), RECONNECT_MAX_DELAY);
    state.reconnectAttempts++;
    console.log(`[AgentLink] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${state.reconnectAttempts})...`);
    setTimeout(() => {
        state.sessionKey = null; // Reset key; new one will come from server
        state.e2eNegotiated = false; // Reset; web client must re-send e2e_status
        // On reconnect, callbacks are no-ops — we don't need to resolve/reject anything
        doConnect(config, () => {
            console.log('[AgentLink] Reconnected successfully');
        }, () => {
            // Connection failed, close handler will schedule next attempt
        });
    }, delay);
}
const BRAIN_DATA_DIR = getBrainDataDir();
const BRAIN_SERVER = 'http://localhost:8001';
// Pending action item IDs: conversationId → actionItemId
// Used to link a chat's Claude session to an action item for CLI start
const pendingActionItems = new Map();
function handleServerMessage(msg) {
    console.log(`[AgentLink] ← ${msg.type}`);
    switch (msg.type) {
        case 'entra_auth_ok':
            console.log(`[AgentLink] Entra identity verified: ${msg.email}`);
            stopEntraRetryTimer();
            scheduleEntraRefresh();
            break;
        case 'entra_auth_failed': {
            const reason = msg.reason;
            console.error(`[AgentLink] Entra auth failed: ${reason}`);
            if (reason === 'token_expired') {
                // Try refreshing the token and resending
                console.log('[AgentLink] Attempting token refresh...');
                refreshEntraToken(false).then((token) => {
                    state.entraToken = token;
                    send({ type: 'entra_auth', token: token.idToken });
                }).catch((err) => {
                    console.error('[AgentLink] Token refresh failed:', err.message);
                    console.log('[AgentLink] Starting periodic retry (every 5 min). Run "agentlink-client entra-login" to re-authenticate.');
                    startEntraRetryTimer();
                });
            }
            break;
        }
        case 'chat': {
            const chatConvId = msg.conversationId;
            const existingConv = chatConvId ? getConversation(chatConvId) : getConversation();
            const isBrainMode = msg.brainMode;
            const msgProviderId = msg.providerId;
            const recapId = msg.recapId;
            const briefingDate = msg.briefingDate;
            const devopsEntityType = msg.devopsEntityType;
            const devopsEntityId = msg.devopsEntityId;
            const devopsEntityTitle = msg.devopsEntityTitle;
            const projectName = msg.projectName;
            const icmId = msg.icmId;
            const actionItemId = msg.actionItemId;
            const explicitWorkDir = msg.workDir;
            // Backward compat: brainMode: true without providerId → "brain"
            const effectiveProviderId = msgProviderId || (isBrainMode ? 'brain' : undefined);
            console.log(`[AgentLink] chat: conversationId=${chatConvId}, existingConv.planMode=${existingConv?.planMode}, providerId=${effectiveProviderId || '(default)'}`);
            const chatOptions = {
                resumeSessionId: msg.resumeSessionId,
            };
            if (effectiveProviderId) {
                chatOptions.providerId = effectiveProviderId;
            }
            if (recapId) {
                chatOptions.recapId = recapId;
            }
            if (briefingDate) {
                chatOptions.briefingDate = briefingDate;
            }
            if (devopsEntityType) {
                chatOptions.devopsEntityType = devopsEntityType;
            }
            if (devopsEntityId) {
                chatOptions.devopsEntityId = devopsEntityId;
            }
            if (devopsEntityTitle) {
                chatOptions.devopsEntityTitle = devopsEntityTitle;
            }
            if (projectName) {
                chatOptions.projectName = projectName;
            }
            if (icmId) {
                chatOptions.icmId = String(icmId);
            }
            // Determine the working directory for this chat.  For resumed sessions
            // the JSONL may live in a different cwd than the agent's current workDir
            // (e.g. action-item sessions spawned by BrainCore live in $HOME).  When
            // no existingConv is found (agent restarted, or cache-hit skipped
            // resume_conversation), probe the filesystem to find the right directory.
            let chatDir = explicitWorkDir ?? existingConv?.workDir;
            if (!chatDir && (recapId || briefingDate || devopsEntityType || projectName || icmId)) {
                // Brain-mode session: try BRAIN_DATA_DIR first, then homedir fallback
                const probeSessionId = chatOptions.resumeSessionId
                    || existingConv?.claudeSessionId;
                if (probeSessionId) {
                    const inBrain = readSessionMessages(BRAIN_DATA_DIR, probeSessionId);
                    if (inBrain.length > 0) {
                        chatDir = BRAIN_DATA_DIR;
                    }
                    else {
                        const inHome = readSessionMessages(os.homedir(), probeSessionId);
                        if (inHome.length > 0)
                            chatDir = os.homedir();
                    }
                }
                if (!chatDir)
                    chatDir = BRAIN_DATA_DIR;
            }
            if (!chatDir)
                chatDir = state.workDir;
            // Track actionItemId for linking to Claude session on session_started
            if (actionItemId && chatConvId) {
                pendingActionItems.set(chatConvId, actionItemId);
            }
            // Auto-switch backend if chat message's providerId requires a different backend
            if (effectiveProviderId) {
                const requiredBt = getBackendTypeForProvider(effectiveProviderId);
                if (requiredBt !== getBackendType()) {
                    setBackendType(requiredBt);
                    console.log(`[AgentLink] Backend auto-switched to ${requiredBt} (chat providerId=${effectiveProviderId})`);
                    const caps = requiredBt === 'copilot' ? copilotCapabilities() : claudeCapabilities();
                    send({
                        type: 'backend_info',
                        backend: requiredBt,
                        capabilities: caps,
                    });
                }
            }
            // Route to copilot or claude based on current backend
            if (isCopilotBackend()) {
                const copilotMsg = msg;
                handleCopilotChat(chatConvId || '', copilotMsg.prompt, chatDir, {
                    resumeSessionId: chatOptions.resumeSessionId,
                    providerId: effectiveProviderId,
                    copilotOptions: copilotMsg.copilotOptions,
                }, copilotMsg.files);
            }
            else {
                claudeHandleChat(chatConvId, msg.prompt, chatDir, chatOptions, msg.files);
            }
            break;
        }
        case 'cancel_execution':
            if (isCopilotBackend()) {
                cancelCopilotExecution(msg.conversationId || '');
            }
            else {
                claudeCancelExecution(msg.conversationId);
            }
            break;
        case 'list_sessions': {
            const m = msg;
            const dir = m.workDir?.trim() ? path.resolve(m.workDir) : state.workDir;
            // Use providerId from message to determine backend, falling back to global state
            const sessionBackend = m.providerId
                ? getBackendTypeForProvider(m.providerId)
                : getBackendType();
            if (sessionBackend === 'copilot') {
                handleListCopilotSessionsFn(dir, {
                    limit: m.limit,
                    cursor: m.cursor,
                    mode: m.mode,
                    requestId: m.requestId,
                    providerId: m.providerId,
                    legacy: m.limit == null && !m.cursor && !m.mode && !m.requestId,
                });
            }
            else {
                void handleListSessions(dir, {
                    limit: m.limit,
                    cursor: m.cursor,
                    mode: m.mode,
                    requestId: m.requestId,
                    providerId: m.providerId,
                    legacy: m.limit == null && !m.cursor && !m.mode && !m.requestId,
                });
            }
            break;
        }
        case 'list_brain_sessions':
            handleListBrainSessions();
            break;
        case 'list_recent_sessions': {
            const m = msg;
            const recentBackend = m.providerId
                ? getBackendTypeForProvider(m.providerId)
                : getBackendType();
            if (recentBackend === 'copilot') {
                const page = listAllCopilotSessionsPage({ limit: m.limit, cursor: m.cursor });
                console.log(`[AgentLink] → recent_sessions_list (${page.sessions.length} copilot sessions) hasMore=${page.hasMore}`);
                send({
                    type: 'recent_sessions_list',
                    sessions: page.sessions,
                    hasMore: page.hasMore,
                    nextCursor: page.nextCursor,
                    indexState: page.indexState,
                    ...(m.mode ? { mode: m.mode } : {}),
                    ...(m.requestId ? { requestId: m.requestId } : {}),
                    ...(m.providerId ? { providerId: m.providerId } : {}),
                });
            }
            else {
                handleListRecentSessions(m);
            }
            break;
        }
        case 'search_sessions': {
            const m = msg;
            const dir = m.workDir?.trim() ? path.resolve(m.workDir) : state.workDir;
            handleSearchSessions({ ...m, resolvedWorkDir: dir });
            break;
        }
        case 'cancel_search':
            handleCancelSearch(msg);
            break;
        case 'list_directory': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleListDirectory(msg, dir, send);
            break;
        }
        case 'read_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleReadFile(msg, dir, send);
            break;
        }
        case 'git_read_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            resolveToRepoRoot(msg, dir)
                .then((repoRoot) => {
                const filePath = msg.filePath;
                // Security: reject absolute paths and .. traversal
                if (path.isAbsolute(filePath) || filePath.includes('..')) {
                    send({ type: 'file_content', filePath, error: 'Invalid file path' });
                    return;
                }
                const resolved = path.resolve(repoRoot, filePath);
                if (!resolved.startsWith(repoRoot)) {
                    send({ type: 'file_content', filePath, error: 'Invalid file path' });
                    return;
                }
                handleReadFile({ filePath }, repoRoot, send);
            });
            break;
        }
        case 'update_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleUpdateFile(msg, dir, send);
            break;
        }
        case 'create_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleCreateFile(msg, dir, send);
            break;
        }
        case 'create_directory': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleCreateDirectory(msg, dir, send);
            break;
        }
        case 'delete_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleDeleteFile(msg, dir, send);
            break;
        }
        case 'upload_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleUploadFile(msg, dir, send);
            break;
        }
        case 'upload_file_chunk': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleUploadFileChunk(msg, dir, send);
            break;
        }
        case 'download_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleDownloadFile(msg, dir, send);
            break;
        }
        case 'download_chunk_ack':
            handleDownloadChunkAck(msg);
            break;
        case 'change_workdir':
            // No-op: multi-dir mode uses per-message workDir (Phase 1 wsSend injection).
            // Still send workdir_changed response so old web clients don't hang.
            send({ type: 'workdir_changed', workDir: msg.workDir || state.workDir });
            break;
        case 'new_conversation':
            // Backward compat: old web client sends this to reset the single conversation
            abortClaude();
            clearSessionId('default');
            console.log('[AgentLink] New conversation — session cleared');
            break;
        case 'resume_conversation': {
            const m = msg;
            const convId = m.conversationId;
            // Explicit workDir from frontend (e.g. action-item resume) — normalize to absolute path
            const explicitWorkDir = m.workDir?.trim() ? path.resolve(m.workDir) : undefined;
            // Determine backend: use providerId from message, fall back to global state
            const resumeBackend = m.providerId
                ? getBackendTypeForProvider(m.providerId)
                : getBackendType();
            // Route to copilot backend
            if (resumeBackend === 'copilot') {
                // Rebind running copilot process to new conversationId (handles page refresh)
                if (convId) {
                    rebindCopilotConversation(m.claudeSessionId, convId);
                }
                // Create a copilot placeholder so follow-up chats auto-resume
                if (convId) {
                    createCopilotPlaceholder(convId, { providerId: m.providerId || 'copilot' });
                    const placeholder = getCopilotConversation(convId);
                    if (placeholder) {
                        placeholder.copilotSessionId = m.claudeSessionId;
                        placeholder.workDir = explicitWorkDir || state.workDir;
                    }
                }
                const resolvedWorkDir = explicitWorkDir || state.workDir;
                const history = readCopilotSessionMessages(resolvedWorkDir, m.claudeSessionId);
                // Check if this session has an active copilot process running
                const copilotState = getCopilotConversation(convId || '');
                const isCopilotProcessing = !!(copilotState?.turnActive && copilotState?.child);
                console.log(`[AgentLink] → conversation_resumed (${history.length} copilot messages, session ${m.claudeSessionId.slice(0, 8)})`);
                send({
                    type: 'conversation_resumed',
                    conversationId: convId,
                    claudeSessionId: m.claudeSessionId,
                    history,
                    isCompacting: false,
                    isProcessing: isCopilotProcessing,
                    planMode: false,
                    permissionMode: 'normal',
                    ...(typeof m.scrollToMessageIdx === 'number' ? { scrollToMessageIdx: m.scrollToMessageIdx } : {}),
                    ...(m.searchQuery ? { searchQuery: m.searchQuery } : {}),
                });
                break;
            }
            if (!convId) {
                // Backward compat: single-session mode
                const conv = getConversation();
                if (!conv || conv.claudeSessionId !== m.claudeSessionId) {
                    abortClaude();
                }
            }
            else {
                // Multi-session: rebind running conversation to new conversationId
                // (handles page refresh where web client generates a new UUID)
                rebindConversation(m.claudeSessionId, convId);
                // If rebind didn't find an active process (agent restarted, or this is
                // a historical session with no live process), seed a placeholder so
                // follow-up chat messages find the claudeSessionId and auto-resume.
                if (!getConversation(convId)) {
                    createPlaceholderConversation(convId);
                    const placeholder = getConversation(convId);
                    if (placeholder) {
                        placeholder.claudeSessionId = m.claudeSessionId;
                    }
                }
            }
            const { history, workDir: resolvedWorkDir } = readClaudeSessionHistoryWithFallback(m.claudeSessionId, explicitWorkDir);
            console.log(`[AgentLink] → conversation_resumed (${history.length} messages, session ${m.claudeSessionId.slice(0, 8)})`);
            // Include live status so the web client can restore compacting/processing state
            // In multi-session mode, look up by conversationId; in single-session mode, use default
            const currentConv = convId ? getConversation(convId) : getConversation();
            const isSameSession = currentConv?.claudeSessionId === m.claudeSessionId
                || currentConv?.lastClaudeSessionId === m.claudeSessionId;
            // Restore persisted permission mode (falls back to 'normal' if not found)
            const persistedPermission = getConversationPermission(m.claudeSessionId) || 'normal';
            if (currentConv) {
                const currentMode = currentConv.permissionMode ?? (currentConv.planMode ? 'plan' : 'normal');
                const persistedMode = persistedPermission;
                const modeChanged = currentMode !== persistedMode;
                currentConv.planMode = persistedMode === 'plan';
                currentConv.permissionMode = persistedMode;
                // Only restart when the persisted mode differs from what's running,
                // and never interrupt an active turn.
                if (modeChanged && currentConv.child && !currentConv.turnActive) {
                    restartConversation(convId, { planMode: currentConv.planMode, permissionMode: currentConv.permissionMode });
                }
                // Remember the cwd the JSONL was found in so follow-up chats resume
                // in the same directory (Claude refuses --resume across cwds).
                currentConv.workDir = resolvedWorkDir;
                // Ensure claudeSessionId is set so follow-up chats auto-resume
                // (handleChat reads existing.claudeSessionId for sessionToResume).
                if (!currentConv.claudeSessionId) {
                    currentConv.claudeSessionId = m.claudeSessionId;
                }
            }
            send({
                type: 'conversation_resumed',
                conversationId: convId,
                claudeSessionId: m.claudeSessionId,
                history,
                isCompacting: isSameSession && (convId ? getIsCompacting(convId) : getIsCompacting()),
                isProcessing: isSameSession && currentConv?.turnActive === true,
                planMode: persistedPermission === 'plan',
                permissionMode: persistedPermission,
                ...(typeof m.scrollToMessageIdx === 'number' ? { scrollToMessageIdx: m.scrollToMessageIdx } : {}),
                ...(m.searchQuery ? { searchQuery: m.searchQuery } : {}),
            });
            // Re-deliver any pending AskUserQuestion requests so the refreshed web client
            // can display the question card and allow the user to answer.
            if (convId && isSameSession) {
                const pending = getPendingQuestions(convId);
                const redeliveryWorkDir = currentConv?.workDir || resolvedWorkDir;
                for (const pq of pending) {
                    send({
                        type: 'ask_user_question',
                        conversationId: convId,
                        requestId: pq.requestId,
                        questions: pq.questions,
                        workDir: redeliveryWorkDir,
                    });
                }
                // Re-deliver pending tool permission requests (same pattern as ask_user_question)
                const pendingPerms = getPendingToolPermissions(convId);
                for (const pp of pendingPerms) {
                    send({
                        type: 'tool_permission_request',
                        conversationId: convId,
                        requestId: pp.requestId,
                        toolName: pp.toolName,
                        displayName: pp.displayName,
                        input: pp.input,
                        decisionReason: pp.decisionReason,
                        workDir: redeliveryWorkDir,
                    });
                }
            }
            break;
        }
        case 'ask_user_answer': {
            const m = msg;
            handleUserAnswer(m.requestId, m.answers);
            break;
        }
        case 'delete_session': {
            const m = msg;
            const sessionBackend = m.providerId
                ? getBackendTypeForProvider(m.providerId)
                : getBackendType();
            const dir = m.workDir?.trim()
                ? path.resolve(m.workDir)
                : (m.providerId === 'brain' ? BRAIN_DATA_DIR : state.workDir);
            if (sessionBackend === 'copilot') {
                const ok = deleteCopilotSession(dir, m.sessionId);
                console.log(`[AgentLink] delete copilot session ${m.sessionId}: ${ok}`);
                handleListCopilotSessionsFn(dir);
            }
            else {
                handleDeleteSession(m.sessionId, dir);
            }
            break;
        }
        case 'rename_session': {
            const m = msg;
            const sessionBackend = m.providerId
                ? getBackendTypeForProvider(m.providerId)
                : getBackendType();
            const dir = m.workDir?.trim()
                ? path.resolve(m.workDir)
                : (m.providerId === 'brain' ? BRAIN_DATA_DIR : state.workDir);
            if (sessionBackend === 'copilot') {
                const ok = renameCopilotSession(dir, m.sessionId, m.newTitle);
                console.log(`[AgentLink] rename copilot session ${m.sessionId}: ${ok}`);
                handleListCopilotSessionsFn(dir);
            }
            else {
                handleRenameSession(m.sessionId, m.newTitle, dir);
            }
            break;
        }
        case 'export_session': {
            const m = msg;
            const requestId = m.requestId || '';
            const dir = m.workDir?.trim() ? path.resolve(m.workDir) : state.workDir;
            const exportBackend = m.providerId
                ? getBackendTypeForProvider(m.providerId)
                : getBackendType();
            if (!m.sessionId || !isSessionExportFormat(m.format)) {
                send({ type: 'error', message: 'Invalid session export request.', requestId });
                break;
            }
            let readResult;
            if (exportBackend === 'copilot') {
                readResult = { history: readCopilotSessionMessages(dir, m.sessionId), workDir: dir };
            }
            else if (exportBackend === 'claude') {
                readResult = readClaudeSessionHistoryWithFallback(m.sessionId, dir);
            }
            else {
                send({ type: 'error', message: `Session export is not supported for ${exportBackend}.`, requestId });
                break;
            }
            if (readResult.history.length === 0) {
                send({ type: 'error', message: 'Session history was not found or is empty.', requestId });
                break;
            }
            let result;
            try {
                result = formatSessionExport({
                    sessionId: m.sessionId,
                    backend: exportBackend,
                    title: m.title,
                    workDir: readResult.workDir,
                    lastModified: m.lastModified,
                }, readResult.history, m.format);
            }
            catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                send({ type: 'error', message: `Session export failed: ${message}`, requestId });
                break;
            }
            if (Buffer.byteLength(result.content, 'utf8') > MAX_SESSION_EXPORT_BYTES) {
                send({
                    type: 'error',
                    message: 'Session export is too large. Try exporting a shorter session.',
                    requestId,
                });
                break;
            }
            sendSessionExportResult(requestId, m.sessionId, result);
            break;
        }
        case 'query_active_conversations': {
            const active = [];
            const pushActive = (convId, conv) => {
                const sessionId = conv.claudeSessionId ?? conv.copilotSessionId ?? null;
                if (conv.turnActive) {
                    active.push({
                        conversationId: convId,
                        claudeSessionId: sessionId,
                        isProcessing: true,
                        isCompacting: !!conv.isCompacting,
                        turnId: conv.turnId,
                        stateVersion: conv.stateVersion,
                    });
                }
                else if (sessionId) {
                    // Include idle but resumable conversations so other tabs can
                    // learn the backend session ID for multi-device continuity.
                    active.push({
                        conversationId: convId,
                        claudeSessionId: sessionId,
                        isProcessing: false,
                        isCompacting: false,
                        turnId: conv.turnId,
                        stateVersion: conv.stateVersion,
                    });
                }
            };
            for (const [convId, conv] of getConversations()) {
                pushActive(convId, { ...conv, isCompacting: getIsCompacting(convId) });
            }
            for (const [convId, conv] of getCopilotConversations()) {
                pushActive(convId, conv);
            }
            const activeTeamState = getActiveTeam();
            // Collect running loop executions for status recovery
            const runningLoops = [];
            for (const [execId, exec] of getRunningExecutions()) {
                runningLoops.push({ executionId: execId, loopId: exec.loopId, conversationId: exec.conversationId });
            }
            console.log(`[AgentLink] → active_conversations (${active.length} active)`);
            send({
                type: 'active_conversations',
                conversations: active,
                activeTeam: activeTeamState ? serializeTeam(activeTeamState) : null,
                runningLoopExecutions: runningLoops,
                turnEvents: true,
            });
            break;
        }
        case 'query_turn_status': {
            const m = msg;
            const buildTurnStatus = (convId, conv) => {
                const isProc = conv.turnActive;
                const isComp = isProc && !!(conv.isCompacting);
                const status = isProc ? (isComp ? 'compacting' : 'processing') : 'idle';
                return {
                    type: 'turn_status',
                    conversationId: convId,
                    claudeSessionId: conv.claudeSessionId ?? conv.copilotSessionId ?? null,
                    turnId: conv.turnId,
                    status,
                    isProcessing: isProc,
                    isCompacting: isComp,
                    stateVersion: conv.stateVersion,
                };
            };
            if (m.turnId) {
                let found = false;
                for (const [convId, conv] of getConversations()) {
                    if (conv.turnId === m.turnId) {
                        send(buildTurnStatus(convId, conv));
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    for (const [convId, conv] of getCopilotConversations()) {
                        if (conv.turnId === m.turnId) {
                            send(buildTurnStatus(convId, conv));
                            found = true;
                            break;
                        }
                    }
                }
                if (!found) {
                    send({ type: 'turn_status', turnId: m.turnId, status: 'unknown', isProcessing: false, isCompacting: false, stateVersion: 0 });
                }
            }
            else if (m.conversationId) {
                const conv = getConversation(m.conversationId);
                if (conv) {
                    send(buildTurnStatus(m.conversationId, conv));
                }
                else {
                    const copilotConv = getCopilotConversation(m.conversationId);
                    if (copilotConv) {
                        send(buildTurnStatus(m.conversationId, copilotConv));
                    }
                    else {
                        send({ type: 'turn_status', conversationId: m.conversationId, status: 'unknown', isProcessing: false, isCompacting: false, stateVersion: 0 });
                    }
                }
            }
            else {
                send({ type: 'turn_status', status: 'unknown', isProcessing: false, isCompacting: false, stateVersion: 0, error: 'missing_turnId_or_conversationId' });
            }
            break;
        }
        case 'create_team':
            mkdirSync(TEAM_SESSIONS_DIR, { recursive: true });
            handleCreateTeam(msg, TEAM_SESSIONS_DIR, send);
            break;
        case 'dissolve_team':
            handleDissolveTeam();
            break;
        case 'list_teams':
            handleListTeams(undefined, send);
            break;
        case 'get_team':
            handleGetTeam(msg, send);
            break;
        case 'get_team_agent_history':
            handleGetTeamAgentHistory(msg, send);
            break;
        case 'delete_team':
            handleDeleteTeam(msg, send);
            break;
        case 'rename_team':
            handleRenameTeam(msg, send);
            break;
        // ── Loop (Scheduled Tasks) handlers ────────────────────────────────
        case 'create_loop':
            mkdirSync(LOOP_SESSIONS_DIR, { recursive: true });
            handleCreateLoop(msg, LOOP_SESSIONS_DIR, send);
            break;
        case 'update_loop':
            handleUpdateLoop(msg, send);
            break;
        case 'delete_loop':
            handleDeleteLoop(msg, send);
            break;
        case 'list_loops':
            handleListLoops(undefined, send);
            break;
        case 'get_loop':
            handleGetLoop(msg, send);
            break;
        case 'run_loop':
            handleRunLoop(msg, send);
            break;
        case 'cancel_loop_execution':
            handleCancelLoopExecution(msg);
            break;
        case 'list_loop_executions':
            handleListLoopExecutions(msg, send);
            break;
        case 'get_loop_execution_messages':
            handleGetLoopExecutionMessages(msg, send);
            break;
        case 'query_loop_status':
            handleQueryLoopStatus(send);
            break;
        case 'ping':
            send({ type: 'pong', ts: msg.ts });
            break;
        case 'list_memory': {
            const dir = msg.workDir || state.workDir;
            const result = listMemoryFiles(dir);
            send({ type: 'memory_list', memoryDir: result.memoryDir, files: result.files });
            break;
        }
        case 'update_memory': {
            const { filename, content } = msg;
            const dir = msg.workDir || state.workDir;
            const result = updateMemoryFile(dir, filename, content);
            send({ type: 'memory_updated', filename, ...result });
            break;
        }
        case 'delete_memory': {
            const { filename } = msg;
            const dir = msg.workDir || state.workDir;
            const result = deleteMemoryFile(dir, filename);
            send({ type: 'memory_deleted', filename, ...result });
            break;
        }
        case 'btw_question': {
            const { question, conversationId, claudeSessionId } = msg;
            const dir = msg.workDir || state.workDir;
            handleBtwQuestion(question, conversationId, dir, send, claudeSessionId);
            break;
        }
        case 'set_model': {
            const { model, conversationId } = msg;
            // Validate model name: only allow alphanumeric, hyphens, underscores, dots
            if (!model || !/^[a-zA-Z0-9._-]+$/.test(model)) {
                send({ type: 'error', code: 'model_not_supported', message: `Invalid model name: ${model}` });
                break;
            }
            console.log(`[AgentLink] set_model: model=${model}, conversationId=${conversationId}`);
            setModel(conversationId, model);
            // Kill current Claude process so next message spawns with new --model flag
            const conv = getConversation(conversationId);
            if (conv) {
                restartConversation(conversationId);
            }
            send({ type: 'model_changed', model, conversationId });
            break;
        }
        case 'set_plan_mode': {
            const { enabled, conversationId } = msg;
            console.log(`[AgentLink] set_plan_mode: enabled=${enabled}, conversationId=${conversationId}`);
            const conv = getConversation(conversationId);
            if (conv) {
                // Restart with new mode
                const result = restartConversation(conversationId, { planMode: enabled });
                if (result.wasTurnActive) {
                    send({ type: 'execution_cancelled', conversationId });
                }
            }
            else {
                // No conversation yet — create placeholder
                createPlaceholderConversation(conversationId, { planMode: enabled });
            }
            send({ type: 'plan_mode_changed', enabled, conversationId });
            break;
        }
        case 'set_permission_mode': {
            const { mode, conversationId } = msg;
            console.log(`[AgentLink] set_permission_mode: mode=${mode}, conversationId=${conversationId}`);
            const planMode = mode === 'plan';
            const conv = getConversation(conversationId);
            if (conv) {
                const result = restartConversation(conversationId, {
                    planMode,
                    permissionMode: mode,
                });
                if (result.wasTurnActive) {
                    send({ type: 'execution_cancelled', conversationId });
                }
            }
            else {
                createPlaceholderConversation(conversationId, {
                    planMode,
                    permissionMode: mode,
                });
            }
            send({ type: 'permission_mode_changed', mode, conversationId });
            // Persist permission mode for this conversation's session
            const convAfter = getConversation(conversationId);
            const sid = convAfter?.claudeSessionId || convAfter?.lastClaudeSessionId;
            if (sid) {
                if (mode === 'normal')
                    clearConversationPermission(sid);
                else
                    setConversationPermission(sid, mode);
            }
            break;
        }
        case 'tool_permission_response': {
            const { requestId, behavior } = msg;
            console.log(`[AgentLink] tool_permission_response: ${behavior} (${requestId})`);
            handleToolPermissionResponse(requestId, behavior);
            break;
        }
        case 'set_brain_mode': {
            // Backward compat: map brainMode toggle to providerId
            const { enabled, conversationId } = msg;
            const providerId = enabled ? 'brain' : 'claude';
            console.log(`[AgentLink] set_brain_mode (compat): enabled=${enabled} → providerId=${providerId}`);
            const conv = getConversation(conversationId);
            if (conv) {
                const result = restartConversation(conversationId, { providerId });
                if (result.wasTurnActive) {
                    send({ type: 'execution_cancelled', conversationId });
                }
            }
            else {
                createPlaceholderConversation(conversationId, { providerId });
            }
            send({ type: 'brain_mode_changed', enabled, conversationId });
            send({ type: 'provider_changed', providerId, conversationId });
            break;
        }
        case 'set_provider': {
            const { providerId, conversationId } = msg;
            console.log(`[AgentLink] set_provider: providerId=${providerId}, conversationId=${conversationId}`);
            // Detect backend type change
            const newBackendType = getBackendTypeForProvider(providerId);
            const oldBackendType = getBackendType();
            const backendChanged = newBackendType !== oldBackendType;
            if (backendChanged) {
                // Just switch backend type — don't touch any conversations.
                // Each backend maintains its own independent conversation space.
                // In-flight tasks on the old backend continue running; their events
                // are routed to background via the web's backgroundRouting handler.
                setBackendType(newBackendType);
                console.log(`[AgentLink] Backend switched: ${oldBackendType} → ${newBackendType}`);
            }
            else if (oldBackendType === 'copilot') {
                // Same backend (copilot): provider sync during reconnect must not
                // restart an active subprocess.
                const existingCopilotConv = conversationId ? getCopilotConversation(conversationId) : undefined;
                if (existingCopilotConv?.turnActive) {
                    existingCopilotConv.providerId = providerId;
                }
                else if (conversationId && existingCopilotConv) {
                    const result = restartCopilotConversation(conversationId, { providerId });
                    if (result.wasTurnActive) {
                        send({ type: 'execution_cancelled', conversationId });
                    }
                }
                else if (conversationId) {
                    createCopilotPlaceholder(conversationId, { providerId });
                }
            }
            else {
                // Same backend (claude), existing logic
                const conv = getConversation(conversationId);
                if (conv) {
                    const result = restartConversation(conversationId, { providerId });
                    if (result.wasTurnActive) {
                        send({ type: 'execution_cancelled', conversationId });
                    }
                }
                else {
                    createPlaceholderConversation(conversationId, { providerId });
                }
            }
            send({ type: 'provider_changed', providerId, conversationId });
            // Send backend_info when backend type changed
            if (backendChanged) {
                const caps = newBackendType === 'copilot'
                    ? copilotCapabilities()
                    : claudeCapabilities();
                send({
                    type: 'backend_info',
                    backend: newBackendType,
                    capabilities: caps,
                });
            }
            break;
        }
        case 'list_providers': {
            const providers = listProviders();
            const defaultId = getDefaultProviderId();
            send({ type: 'providers_list', providers, default: defaultId });
            // Send backend_info so the web can gate protocol-sensitive features.
            send({
                type: 'backend_info',
                backend: getBackendType(),
                capabilities: getBackendType() === 'copilot' ? copilotCapabilities() : claudeCapabilities(),
            });
            break;
        }
        case 'save_provider': {
            try {
                const config = msg.provider;
                saveProvider(config);
                const providers = listProviders();
                const defaultId = getDefaultProviderId();
                send({ type: 'providers_list', providers, default: defaultId });
            }
            catch (err) {
                send({ type: 'provider_error', message: String(err.message) });
            }
            break;
        }
        case 'delete_provider': {
            try {
                deleteProvider(msg.providerId);
                const providers = listProviders();
                const defaultId = getDefaultProviderId();
                send({ type: 'providers_list', providers, default: defaultId });
            }
            catch (err) {
                send({ type: 'provider_error', message: String(err.message) });
            }
            break;
        }
        case 'set_default_provider': {
            setDefaultProviderId(msg.providerId);
            const providers = listProviders();
            send({ type: 'providers_list', providers, default: msg.providerId });
            break;
        }
        case 'git_worktree_list': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitWorktreeList(msg, dir, send);
            break;
        }
        case 'git_status': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitStatus(msg, dir, send);
            break;
        }
        case 'git_diff': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitDiff(msg, dir, send);
            break;
        }
        case 'git_stage': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitStage(msg, dir, send);
            break;
        }
        case 'git_unstage': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitUnstage(msg, dir, send);
            break;
        }
        case 'git_discard': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitDiscard(msg, dir, send);
            break;
        }
        case 'git_commit': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitCommit(msg, dir, send);
            break;
        }
        case 'git_stash': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitStash(msg, dir, send);
            break;
        }
        case 'git_pull': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitPull(msg, dir, send);
            break;
        }
        case 'git_push': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitPush(msg, dir, send);
            break;
        }
        case 'git_delete_file': {
            const dir = msg.workDir?.trim() ? path.resolve(msg.workDir) : state.workDir;
            handleGitDeleteFile(msg, dir, send);
            break;
        }
        case 'list_recaps':
            handleListRecaps();
            break;
        case 'get_recap_detail':
            handleGetRecapDetailMsg(msg);
            break;
        case 'get_action_items':
            handleGetActionItems(msg);
            break;
        case 'get_action_item_plan':
            handleGetActionItemPlan(msg);
            break;
        case 'dismiss_action_item':
            handleDismissActionItem(msg);
            break;
        case 'list_actions':
            handleListActions();
            break;
        case 'get_action_detail':
            handleGetActionDetail(msg);
            break;
        case 'complete_action_item':
            handleCompleteActionItem(msg);
            break;
        case 'list_briefings':
            handleListBriefings();
            break;
        case 'get_briefing_detail':
            handleGetBriefingDetailMsg(msg);
            break;
        case 'list_devops':
            handleListDevops();
            break;
        case 'get_devops_detail':
            handleGetDevopsDetailMsg(msg);
            break;
        case 'list_projects':
            handleListProjects();
            break;
        case 'get_project_detail':
            handleGetProjectDetailMsg(msg);
            break;
        case 'brain_search':
            handleBrainSearch(msg);
            break;
        case 'get_search_index_stats':
            handleGetSearchIndexStats();
            break;
        case 'list_icms':
            handleListIcms(msg);
            break;
        case 'icm_auth_status':
            handleIcmAuthStatus();
            break;
        case 'icm_auth_start':
            handleIcmAuthStart();
            break;
        case 'icm_setup':
            handleIcmSetup(msg);
            break;
        // ── Port Proxy tunnel handlers ──────────────────────────────────────
        case 'tunnel_request':
            if (tunnelHandler)
                tunnelHandler.handleTunnelRequest(msg);
            break;
        case 'tunnel_ws_open':
            if (tunnelHandler)
                tunnelHandler.handleTunnelWsOpen(msg);
            break;
        case 'tunnel_ws_message':
            if (tunnelHandler)
                tunnelHandler.handleTunnelWsMessage(msg);
            break;
        case 'tunnel_ws_close':
            if (tunnelHandler)
                tunnelHandler.handleTunnelWsClose(msg);
            break;
        case 'get_proxy_config':
            if (tunnelHandler)
                send({ type: 'proxy_config_updated', config: tunnelHandler.getProxyConfig() });
            break;
        case 'proxy_config_update':
            if (tunnelHandler)
                tunnelHandler.handleProxyConfigUpdate(msg);
            break;
        // ── Brain Chat handlers ────────────────────────────────────────────
        case 'brainchat_list_sessions':
            handleBrainChatListSessions();
            break;
        case 'brainchat_load':
            handleBrainChatLoad(msg);
            break;
        case 'brainchat_send':
            handleBrainChatSend(msg);
            break;
        case 'brainchat_poll':
            handleBrainChatPoll(msg);
            break;
        case 'brainchat_delete_session':
            handleBrainChatDeleteSession(msg);
            break;
        // ── Terminal handlers ──────────────────────────────────────────────
        case 'terminal_open':
            if (terminalManager)
                terminalManager.open(msg.cols, msg.rows, msg.workDir || os.homedir());
            break;
        case 'terminal_input':
            if (terminalManager)
                terminalManager.write(msg.data);
            break;
        case 'terminal_resize':
            if (terminalManager)
                terminalManager.resize(msg.cols, msg.rows);
            break;
        case 'terminal_close':
            if (terminalManager)
                terminalManager.close();
            break;
        case 'terminal_reconnect':
            if (terminalManager)
                terminalManager.reconnect(msg.cols, msg.rows);
            break;
        default:
            console.log(`[AgentLink] Unhandled server message: ${msg.type}`);
            send({ type: 'error', message: `Unsupported command: ${msg.type}. Please upgrade your agent: agentlink-client upgrade` });
    }
}
async function handleListRecaps() {
    try {
        const recaps = await listRecaps(BRAIN_DATA_DIR);
        console.log(`[AgentLink] → recaps_list (${recaps.length} recaps)`);
        send({ type: 'recaps_list', recaps });
    }
    catch (err) {
        console.error('[AgentLink] listRecaps failed:', err);
        send({ type: 'recaps_list', recaps: [], error: String(err) });
    }
}
async function handleListIcms(msg) {
    try {
        const incidents = await listIcms(msg.query, msg.force);
        console.log(`[AgentLink] → icm_list (${incidents.length} incidents)`);
        send({ type: 'icm_list', incidents });
    }
    catch (err) {
        console.error('[AgentLink] listIcms failed:', err);
        send({ type: 'icm_list', incidents: [], error: String(err) });
    }
}
async function handleIcmAuthStatus() {
    try {
        const res = await fetch(`${BRAIN_SERVER}/api/icm/auth/status`);
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            let detail = text;
            try {
                detail = JSON.parse(text).detail || text;
            }
            catch { /* not JSON */ }
            send({ type: 'icm_auth_status', authenticated: false, error: detail || `Brain returned ${res.status}` });
            return;
        }
        const data = await res.json();
        send({ type: 'icm_auth_status', authenticated: data.authenticated, account: data.account });
    }
    catch (err) {
        send({ type: 'icm_auth_status', authenticated: false, error: String(err) });
    }
}
async function handleIcmAuthStart() {
    try {
        const res = await fetch(`${BRAIN_SERVER}/api/icm/auth/start`, { method: 'POST' });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            let detail = text;
            try {
                detail = JSON.parse(text).detail || text;
            }
            catch { /* not JSON */ }
            throw new Error(detail || `ICM auth start failed (${res.status})`);
        }
        const data = await res.json();
        if (data.started !== true) {
            throw new Error(data.detail || 'ICM auth did not start');
        }
        send({ type: 'icm_auth_started', ok: true });
    }
    catch (err) {
        send({ type: 'icm_auth_started', ok: false, error: String(err) });
    }
}
async function handleIcmSetup(msg) {
    try {
        const res = await fetch(`${BRAIN_SERVER}/api/icm/setup`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ incidentId: msg.incidentId }),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            let detail = text;
            try {
                detail = JSON.parse(text).detail || text;
            }
            catch { /* not JSON */ }
            throw new Error(detail || `Setup failed (${res.status})`);
        }
        const data = await res.json();
        if (data.ok === false || data.team_id == null) {
            throw new Error(data.detail || 'Setup succeeded but team ID was not returned');
        }
        send({ type: 'icm_setup_done', ok: true, teamId: data.team_id });
    }
    catch (err) {
        send({ type: 'icm_setup_done', ok: false, error: String(err) });
    }
}
async function handleGetRecapDetailMsg(msg) {
    try {
        const detail = await getRecapDetail(BRAIN_DATA_DIR, msg.sidecarPath, msg.recapPath);
        console.log(`[AgentLink] → recap_detail (${msg.recapId})`);
        send({ type: 'recap_detail', recapId: msg.recapId, detail });
    }
    catch (err) {
        console.error(`[AgentLink] getRecapDetail failed for ${msg.recapId}:`, err);
        send({ type: 'recap_detail', recapId: msg.recapId, detail: null, error: String(err) });
    }
}
async function handleListBriefings() {
    try {
        const briefings = await listBriefings(BRAIN_DATA_DIR);
        console.log(`[AgentLink] → briefings_list (${briefings.length} briefings)`);
        send({ type: 'briefings_list', briefings });
    }
    catch (err) {
        console.error('[AgentLink] listBriefings failed:', err);
        send({ type: 'briefings_list', briefings: [], error: String(err) });
    }
}
async function handleGetBriefingDetailMsg(msg) {
    try {
        const detail = await getBriefingDetail(BRAIN_DATA_DIR, msg.date);
        console.log(`[AgentLink] → briefing_detail (${msg.date})`);
        send({ type: 'briefing_detail', date: msg.date, content: detail.content });
    }
    catch (err) {
        console.error(`[AgentLink] getBriefingDetail failed for ${msg.date}:`, err);
        send({ type: 'briefing_detail', date: msg.date, content: null, error: String(err) });
    }
}
async function handleListDevops() {
    try {
        const result = await listDevops(BRAIN_DATA_DIR);
        console.log(`[AgentLink] → devops_list (${result.pullRequests.length} PRs, ${result.workItems.length} WIs)`);
        send({ type: 'devops_list', pullRequests: result.pullRequests, workItems: result.workItems, userName: result.userName });
    }
    catch (err) {
        console.error('[AgentLink] listDevops failed:', err);
        send({ type: 'devops_list', pullRequests: [], workItems: [], userName: '', error: String(err) });
    }
}
async function handleGetDevopsDetailMsg(msg) {
    try {
        const detail = await getDevopsDetail(BRAIN_DATA_DIR, msg.entityType, msg.entityId);
        console.log(`[AgentLink] → devops_detail (${msg.entityType}/${msg.entityId})`);
        send({ type: 'devops_detail', ...detail });
    }
    catch (err) {
        console.error(`[AgentLink] getDevopsDetail failed for ${msg.entityType}/${msg.entityId}:`, err);
        send({ type: 'devops_detail', entityType: msg.entityType, entityId: msg.entityId, description: '', mentions: '', error: String(err) });
    }
}
async function handleListProjects() {
    try {
        const projects = await listProjects(BRAIN_DATA_DIR);
        console.log(`[AgentLink] → projects_list (${projects.length} projects)`);
        send({ type: 'projects_list', projects });
    }
    catch (err) {
        console.error('[AgentLink] listProjects failed:', err);
        send({ type: 'projects_list', projects: [], error: String(err) });
    }
}
async function handleGetProjectDetailMsg(msg) {
    try {
        const detail = await getProjectDetail(BRAIN_DATA_DIR, msg.projectName);
        console.log(`[AgentLink] → project_detail (${msg.projectName})`);
        send({ type: 'project_detail', ...detail });
    }
    catch (err) {
        console.error(`[AgentLink] getProjectDetail failed for ${msg.projectName}:`, err);
        send({ type: 'project_detail', name: msg.projectName, error: String(err) });
    }
}
async function handleBrainSearch(msg) {
    try {
        const result = await brainSearch(BRAIN_DATA_DIR, msg.query, msg.sources, msg.limit);
        console.log(`[AgentLink] → search_results (${result.totalResults} results for "${msg.query}")`);
        send({ type: 'search_results', ...result });
    }
    catch (err) {
        console.error(`[AgentLink] brainSearch failed for "${msg.query}":`, err);
        send({ type: 'search_results', query: msg.query, groups: [], totalResults: 0, error: String(err) });
    }
}
async function handleGetSearchIndexStats() {
    try {
        const stats = await getSearchIndexStats(BRAIN_DATA_DIR);
        console.log(`[AgentLink] → search_index_stats (${stats.sources.length} sources)`);
        send({ type: 'search_index_stats', ...stats });
    }
    catch (err) {
        console.error('[AgentLink] getSearchIndexStats failed:', err);
        send({ type: 'search_index_stats', sources: [], error: String(err) });
    }
}
// ── Brain Chat handlers ──────────────────────────────────────────────
async function handleBrainChatListSessions() {
    try {
        const sessions = await listBrainSessions();
        console.log(`[AgentLink] → brainchat_sessions (${sessions.length} sessions)`);
        send({ type: 'brainchat_sessions', sessions });
    }
    catch (err) {
        console.error('[AgentLink] listBrainSessions failed:', err);
        send({ type: 'brainchat_error', message: String(err) });
    }
}
async function handleBrainChatLoad(msg) {
    try {
        const entries = await loadBrainChatEntries(msg.sessionId);
        send({ type: 'brainchat_entries', sessionId: msg.sessionId, entries });
    }
    catch (err) {
        console.error(`[AgentLink] loadBrainChatEntries failed for ${msg.sessionId}:`, err);
        send({ type: 'brainchat_error', message: String(err) });
    }
}
async function handleBrainChatSend(msg) {
    try {
        await sendBrainChatMessage(msg.sessionId, msg.text);
        send({ type: 'brainchat_sent', sessionId: msg.sessionId });
    }
    catch (err) {
        console.error(`[AgentLink] sendBrainChatMessage failed for ${msg.sessionId}:`, err);
        send({ type: 'brainchat_error', message: String(err) });
    }
}
async function handleBrainChatPoll(msg) {
    try {
        const [entries, status] = await Promise.all([
            loadBrainChatEntries(msg.sessionId),
            getBrainSessionStatus(msg.sessionId),
        ]);
        send({ type: 'brainchat_entries_poll', sessionId: msg.sessionId, entries, status });
    }
    catch (err) {
        send({ type: 'brainchat_error', message: String(err) });
    }
}
async function handleBrainChatDeleteSession(msg) {
    try {
        await deleteBrainSession(msg.sessionId);
        send({ type: 'brainchat_session_deleted', sessionId: msg.sessionId });
    }
    catch (err) {
        send({ type: 'brainchat_error', message: String(err) });
    }
}
async function handleListSessions(dir, options = {}) {
    try {
        // Use the provided dir so the response is tagged with the directory
        // that was actually listed, not whatever state.workDir has mutated to by
        // the time the async work finishes (guards against rapid switching races).
        const requestedWorkDir = dir;
        const startedAt = performance.now();
        const page = options.legacy
            ? { ...await listSessionsPageAsync(requestedWorkDir, { limit: Number.POSITIVE_INFINITY }), hasMore: false }
            : await listSessionsPageAsync(requestedWorkDir, {
                limit: options.limit ?? DEFAULT_SESSION_LIST_LIMIT,
                cursor: options.cursor,
            });
        if (options.legacy && page.sessions.length > LEGACY_SESSION_LIST_CAP) {
            page.sessions = page.sessions.slice(0, LEGACY_SESSION_LIST_CAP);
        }
        const enriched = page.sessions.map(s => ({
            ...s,
            ...loadSessionMetadata(s.sessionId),
        }));
        console.log(`[AgentLink] handleListSessions ${(performance.now() - startedAt).toFixed(3)}ms`);
        const cs = getSessionCacheStats();
        console.log(`[AgentLink] → sessions_list (${enriched.length} sessions for ${requestedWorkDir}) hasMore=${page.hasMore} cache size=${cs.size} hits=${cs.hits} misses=${cs.misses} stale=${cs.staleMisses} ttlSkips=${cs.ttlSkips} evictions=${cs.evictions}`);
        send({
            type: 'sessions_list',
            sessions: enriched,
            workDir: requestedWorkDir,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
            indexState: 'ready',
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.requestId ? { requestId: options.requestId } : {}),
            ...(options.providerId ? { providerId: options.providerId } : {}),
        });
    }
    catch (err) {
        console.error(`[AgentLink] listSessions failed:`, err);
        send({
            type: 'sessions_list',
            sessions: [],
            workDir: dir,
            hasMore: false,
            indexState: 'ready',
            error: err.message,
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.requestId ? { requestId: options.requestId } : {}),
            ...(options.providerId ? { providerId: options.providerId } : {}),
        });
    }
}
function handleListCopilotSessionsFn(dir, options = {}) {
    try {
        const page = options.legacy
            ? { ...listCopilotSessionsPage(dir, { limit: Number.POSITIVE_INFINITY }), hasMore: false }
            : listCopilotSessionsPage(dir, {
                limit: options.limit ?? DEFAULT_SESSION_LIST_LIMIT,
                cursor: options.cursor,
            });
        if (options.legacy && page.sessions.length > LEGACY_SESSION_LIST_CAP) {
            page.sessions = page.sessions.slice(0, LEGACY_SESSION_LIST_CAP);
        }
        console.log(`[AgentLink] → sessions_list (${page.sessions.length} copilot sessions for ${dir}) hasMore=${page.hasMore}`);
        send({
            type: 'sessions_list',
            sessions: page.sessions,
            workDir: dir,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
            indexState: 'ready',
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.requestId ? { requestId: options.requestId } : {}),
            ...(options.providerId ? { providerId: options.providerId } : {}),
        });
    }
    catch (err) {
        console.error(`[AgentLink] listCopilotSessions failed:`, err);
        send({
            type: 'sessions_list',
            sessions: [],
            workDir: dir,
            hasMore: false,
            indexState: 'ready',
            error: err.message,
            ...(options.mode ? { mode: options.mode } : {}),
            ...(options.requestId ? { requestId: options.requestId } : {}),
            ...(options.providerId ? { providerId: options.providerId } : {}),
        });
    }
}
function sendSessionExportResult(requestId, sessionId, result) {
    const totalChunks = Math.max(1, Math.ceil(result.content.length / SESSION_EXPORT_CHUNK_SIZE));
    console.log(`[AgentLink] → session_exported (${result.format}, ${Buffer.byteLength(result.content, 'utf8')} bytes, ${totalChunks} chunks)`);
    if (totalChunks === 1) {
        send({
            type: 'session_exported',
            requestId,
            sessionId,
            ...result,
        });
        return;
    }
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
        const start = chunkIndex * SESSION_EXPORT_CHUNK_SIZE;
        send({
            type: 'session_export_chunk',
            requestId,
            sessionId,
            format: result.format,
            filename: result.filename,
            contentType: result.contentType,
            chunkIndex,
            totalChunks,
            content: result.content.slice(start, start + SESSION_EXPORT_CHUNK_SIZE),
        });
    }
}
function readClaudeSessionHistoryWithFallback(sessionId, explicitWorkDir) {
    let resolvedWorkDir = explicitWorkDir ?? state.workDir;
    let history = readSessionMessages(resolvedWorkDir, sessionId);
    if (history.length === 0 && explicitWorkDir && explicitWorkDir !== state.workDir) {
        history = readSessionMessages(state.workDir, sessionId);
        if (history.length > 0)
            resolvedWorkDir = state.workDir;
    }
    if (history.length === 0) {
        const sessionMeta = loadSessionMetadata(sessionId);
        if (sessionMeta.recapId || sessionMeta.briefingDate || sessionMeta.devopsEntityType || sessionMeta.projectName || sessionMeta.icmId) {
            history = readSessionMessages(BRAIN_DATA_DIR, sessionId);
            if (history.length > 0)
                resolvedWorkDir = BRAIN_DATA_DIR;
        }
    }
    if (history.length === 0) {
        history = readSessionMessages(os.homedir(), sessionId);
        if (history.length > 0)
            resolvedWorkDir = os.homedir();
    }
    return { history, workDir: resolvedWorkDir };
}
function handleListBrainSessions() {
    try {
        const sessions = listSessions(BRAIN_DATA_DIR);
        const metaMap = loadAllSessionMetadata();
        const enriched = sessions
            .map(s => ({ ...s, ...metaMap.get(s.sessionId), workDir: BRAIN_DATA_DIR }))
            .filter(s => s.recapId || s.briefingDate || s.devopsEntityType || s.projectName || s.icmId);
        console.log(`[AgentLink] → brain_sessions_list (${enriched.length} brain sessions)`);
        send({ type: 'brain_sessions_list', sessions: enriched });
    }
    catch (err) {
        console.error('[AgentLink] handleListBrainSessions failed:', err);
        send({ type: 'brain_sessions_list', sessions: [] });
    }
}
async function handleListRecentSessions(msg) {
    try {
        const page = await listAllRecentSessionsPage({ limit: msg.limit, cursor: msg.cursor, perProjectLimit: Number.POSITIVE_INFINITY });
        console.log(`[AgentLink] → recent_sessions_list (${page.sessions.length} sessions across all workDirs) hasMore=${page.hasMore}`);
        send({
            type: 'recent_sessions_list',
            sessions: page.sessions,
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
            indexState: page.indexState,
            ...(msg.mode ? { mode: msg.mode } : {}),
            ...(msg.requestId ? { requestId: msg.requestId } : {}),
            ...(msg.providerId ? { providerId: msg.providerId } : {}),
        });
    }
    catch (err) {
        console.error('[AgentLink] listAllRecentSessions failed:', err);
        send({
            type: 'recent_sessions_list',
            sessions: [],
            hasMore: false,
            indexState: 'ready',
            error: err.message,
            ...(msg.mode ? { mode: msg.mode } : {}),
            ...(msg.requestId ? { requestId: msg.requestId } : {}),
            ...(msg.providerId ? { providerId: msg.providerId } : {}),
        });
    }
}
// ── Session content search ───────────────────────────────────────────────
// Single in-flight search at a time. Newer searches abort older ones; explicit
// cancel_search messages also abort. The web client filters stale results by
// echoing the searchId.
const searchControllers = new Map();
function handleSearchSessions(msg) {
    const { searchId, query, limit, resolvedWorkDir } = msg;
    const dir = resolvedWorkDir || state.workDir;
    if (!searchId)
        return;
    // Abort any prior in-flight search (only one at a time).
    for (const [id, ctrl] of searchControllers) {
        ctrl.abort();
        searchControllers.delete(id);
    }
    const controller = new AbortController();
    searchControllers.set(searchId, controller);
    // searchSessions is sync but we yield to the event loop so a fast follow-up
    // cancel_search has a chance to abort before we walk the file system.
    setImmediate(() => {
        if (controller.signal.aborted) {
            searchControllers.delete(searchId);
            return;
        }
        try {
            const result = searchSessions(dir, query, { limit, signal: controller.signal });
            if (controller.signal.aborted)
                return;
            console.log(`[AgentLink] → session_search_results (q="${query}" hits=${result.results.reduce((s, r) => s + r.hits.length, 0)} scanned=${result.scannedFiles} matched=${result.matchedFiles} ${result.durationMs}ms)`);
            send({
                type: 'session_search_results',
                searchId,
                ...result,
            });
        }
        catch (err) {
            console.error('[AgentLink] searchSessions failed:', err);
            send({
                type: 'session_search_error',
                searchId,
                message: String(err),
            });
        }
        finally {
            searchControllers.delete(searchId);
        }
    });
}
function handleCancelSearch(msg) {
    const ctrl = searchControllers.get(msg.searchId);
    if (ctrl) {
        ctrl.abort();
        searchControllers.delete(msg.searchId);
    }
}
function handleDeleteSession(sessionId, dir) {
    // Evict any idle conversation holding this session; block if busy
    if (evictByClaudeSessionId(sessionId)) {
        send({ type: 'error', message: 'Cannot delete a session while it is processing.' });
        return;
    }
    // Try specified dir first; if not found, check if it's a recap/briefing/devops/project session in BrainData
    let deleted = deleteSession(dir, sessionId);
    if (!deleted) {
        const meta = loadSessionMetadata(sessionId);
        if (meta.recapId || meta.briefingDate || meta.devopsEntityType || meta.projectName || meta.icmId) {
            deleted = deleteSession(BRAIN_DATA_DIR, sessionId);
        }
    }
    if (deleted) {
        deleteSessionMetadata(sessionId);
        send({ type: 'session_deleted', sessionId });
    }
    else {
        send({ type: 'error', message: 'Session not found or could not be deleted.' });
    }
}
function handleRenameSession(sessionId, newTitle, dir) {
    // Try specified dir first; if not found, check if it's a recap/briefing/devops/project session in BrainData
    let renamed = renameSession(dir, sessionId, newTitle);
    if (!renamed) {
        const meta = loadSessionMetadata(sessionId);
        if (meta.recapId || meta.briefingDate || meta.devopsEntityType || meta.projectName || meta.icmId) {
            renamed = renameSession(BRAIN_DATA_DIR, sessionId, newTitle);
        }
    }
    if (renamed) {
        send({ type: 'session_renamed', sessionId, newTitle });
    }
    else {
        // Session file may not exist on disk yet — Claude CLI creates the JSONL at system/init time,
        // which can be 2-3s after turn_completed. Poll every 500ms, up to 10 attempts (5s total).
        const RETRY_INTERVAL = 500;
        const MAX_RETRIES = 10;
        let attempt = 0;
        const retryTimer = setInterval(() => {
            attempt++;
            const retried = renameSession(dir, sessionId, newTitle)
                || renameSession(BRAIN_DATA_DIR, sessionId, newTitle);
            if (retried) {
                clearInterval(retryTimer);
                send({ type: 'session_renamed', sessionId, newTitle });
            }
            else if (attempt >= MAX_RETRIES) {
                clearInterval(retryTimer);
                console.warn(`[AgentLink] rename_session: session ${sessionId.slice(0, 8)} not found after ${MAX_RETRIES} retries`);
                send({ type: 'error', message: 'Session not found or could not be renamed.' });
            }
        }, RETRY_INTERVAL);
    }
}
// ── Action Items handlers ─────────────────────────────────────────────
async function handleGetActionItems(msg) {
    try {
        const result = await runActionItemsCli(['list', '--recap-id', msg.recapId, '--json']);
        const items = Array.isArray(result) ? result : [];
        console.log(`[AgentLink] → action_items_list (${msg.recapId})`);
        send({ type: 'action_items_list', recapId: msg.recapId, items });
    }
    catch (err) {
        console.error('[AgentLink] getActionItems failed:', err);
        send({ type: 'action_items_list', recapId: msg.recapId, items: [], error: String(err) });
    }
}
async function handleGetActionItemPlan(msg) {
    try {
        const result = await runActionItemsCli(['get', msg.actionItemId, '--json']);
        const plan = typeof result?.plan === 'string' ? result.plan : null;
        const history = Array.isArray(result?.history) ? result.history : [];
        console.log(`[AgentLink] → action_item_plan (${msg.actionItemId})`);
        send({ type: 'action_item_plan', actionItemId: msg.actionItemId, plan, history });
    }
    catch (err) {
        console.error(`[AgentLink] getActionItemPlan failed for ${msg.actionItemId}:`, err);
        send({ type: 'action_item_plan', actionItemId: msg.actionItemId, plan: null, error: String(err) });
    }
}
async function handleDismissActionItem(msg) {
    try {
        await runActionItemsCli(['close', msg.actionItemId, '--actor', 'portal', '--json']);
        console.log(`[AgentLink] → action_item_dismissed (${msg.actionItemId})`);
        send({ type: 'action_item_dismissed', actionItemId: msg.actionItemId });
    }
    catch (err) {
        console.error(`[AgentLink] dismissActionItem failed for ${msg.actionItemId}:`, err);
        send({ type: 'action_item_dismissed', actionItemId: msg.actionItemId, error: String(err) });
    }
}
// ── Actions Feed handlers ──────────────────────────────────────────────
async function handleListActions() {
    try {
        const actions = await listActions();
        const recaps = await listRecaps(BRAIN_DATA_DIR);
        const meetingNameByRecapId = new Map(recaps.map(r => [r.recap_id, r.meeting_name]));
        // Attach work_dir so the frontend can pass it back on resume_conversation.
        // For now, use homedir (action-item sessions are spawned under $HOME);
        // later this will read the actual value from the action YAML.
        const homeDir = os.homedir();
        const actionsWithWorkDir = actions.map(a => ({
            ...a,
            meeting_name: a.meeting_name ?? (a.recap_id ? meetingNameByRecapId.get(a.recap_id) : undefined),
            work_dir: a.work_dir ?? a.session_cwd ?? homeDir,
        }));
        console.log(`[AgentLink] → actions_list (${actionsWithWorkDir.length} items)`);
        send({ type: 'actions_list', actions: actionsWithWorkDir });
    }
    catch (err) {
        console.error('[AgentLink] listActions failed:', err);
        send({ type: 'actions_list', actions: [], error: String(err) });
    }
}
async function handleGetActionDetail(msg) {
    try {
        const detail = await getActionDetail(msg.actionItemId);
        console.log(`[AgentLink] → action_detail (${msg.actionItemId})`);
        send({ type: 'action_detail', actionItemId: msg.actionItemId, detail });
    }
    catch (err) {
        console.error(`[AgentLink] getActionDetail failed for ${msg.actionItemId}:`, err);
        send({ type: 'action_detail', actionItemId: msg.actionItemId, detail: null, error: String(err) });
    }
}
async function handleCompleteActionItem(msg) {
    try {
        await runActionItemsCli(['set-status', msg.actionItemId, 'completed', '--actor', 'portal', '--json']);
        console.log(`[AgentLink] → action_item_completed (${msg.actionItemId})`);
        send({ type: 'action_item_completed', actionItemId: msg.actionItemId });
    }
    catch (err) {
        console.error(`[AgentLink] completeActionItem failed for ${msg.actionItemId}:`, err);
        send({ type: 'action_item_completed', actionItemId: msg.actionItemId, error: String(err) });
    }
}
/**
 * Called when a recap chat session starts to check if it's linked to an action item.
 * If so, calls CLI `start` to transition the action item to 'running' status.
 */
export function checkPendingActionItem(conversationId, claudeSessionId) {
    const actionItemId = pendingActionItems.get(conversationId);
    if (!actionItemId)
        return;
    pendingActionItems.delete(conversationId);
    console.log(`[AgentLink] Starting action item ${actionItemId} with session ${claudeSessionId}`);
    runActionItemsCli(['start', actionItemId, '--session-id', claudeSessionId, '--json'])
        .then(() => {
        send({ type: 'action_item_started', actionItemId, sessionId: claudeSessionId, status: 'running' });
    })
        .catch((err) => {
        console.error('[AgentLink] start action item failed:', err);
        send({ type: 'action_item_started', actionItemId, sessionId: claudeSessionId, error: String(err) });
    });
}
//# sourceMappingURL=connection.js.map