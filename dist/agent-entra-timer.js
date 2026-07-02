/**
 * Entra (Azure AD) token refresh timers extracted from connection.ts.
 *
 * Two timers:
 *  - retryTimer: when a server `entra_auth_failed` rejection happens, poll
 *    every 5 minutes for a fresh cached token to recover automatically.
 *  - refreshTimer: proactive refresh, scheduled to fire 5 minutes before
 *    the current id_token's `exp` claim.
 *
 * Both timers are owned by this module — caller passes a getter for the
 * current token state plus a `send` callback to push refreshed tokens
 * back to the relay.
 */
import { refreshEntraToken, getTokenExp } from './entra.js';
const ENTRA_RETRY_INTERVAL = 5 * 60 * 1000; // 5 minutes
/** Refresh proactively this many seconds before exp. */
const PROACTIVE_REFRESH_BEFORE_EXP_S = 5 * 60;
let retryTimer = null;
let refreshTimer = null;
let deps = null;
export function initEntraTimers(d) {
    deps = d;
}
export function startEntraRetryTimer() {
    if (!deps)
        throw new Error('initEntraTimers() must be called first');
    if (retryTimer)
        return; // Already running
    retryTimer = setInterval(async () => {
        try {
            const { loadCache } = await import('./entra.js');
            loadCache();
            const token = await refreshEntraToken(false);
            deps.setToken(token);
            deps.send({ type: 'entra_auth', token: token.idToken });
            console.log('[AgentLink] Entra token refreshed successfully via retry');
            stopEntraRetryTimer();
        }
        catch {
            console.log('[AgentLink] Entra retry: still no valid token. Run "agentlink-client entra-login".');
        }
    }, ENTRA_RETRY_INTERVAL);
}
export function stopEntraRetryTimer() {
    if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
    }
}
export function scheduleEntraRefresh() {
    if (!deps)
        throw new Error('initEntraTimers() must be called first');
    cancelEntraRefresh();
    const token = deps.getToken();
    if (!token)
        return;
    const exp = getTokenExp(token.idToken);
    if (!exp)
        return;
    // Refresh PROACTIVE_REFRESH_BEFORE_EXP_S seconds before expiry
    const refreshIn = (exp - PROACTIVE_REFRESH_BEFORE_EXP_S) * 1000 - Date.now();
    if (refreshIn <= 0)
        return; // Already past refresh window
    refreshTimer = setTimeout(async () => {
        try {
            const newToken = await refreshEntraToken(false);
            deps.setToken(newToken);
            console.log('[AgentLink] Entra token proactively refreshed');
            scheduleEntraRefresh(); // Schedule next refresh
        }
        catch (err) {
            console.warn('[AgentLink] Proactive Entra refresh failed:', err.message);
        }
    }, refreshIn);
}
export function cancelEntraRefresh() {
    if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
    }
}
/** Stop both timers — call on disconnect/shutdown. */
export function stopAllEntraTimers() {
    stopEntraRetryTimer();
    cancelEntraRefresh();
}
// Test-only: compute the proactive refresh delay for a given token without
// scheduling. Returns null if no exp / already past window.
export function computeRefreshDelay(token, now = Date.now()) {
    if (!token)
        return null;
    const exp = getTokenExp(token.idToken);
    if (!exp)
        return null;
    const delay = (exp - PROACTIVE_REFRESH_BEFORE_EXP_S) * 1000 - now;
    return delay > 0 ? delay : null;
}
//# sourceMappingURL=agent-entra-timer.js.map