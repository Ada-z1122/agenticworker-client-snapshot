const BRAIN_SERVER = 'http://localhost:8001';
/** Cache TTL — serve cached results instantly within this window */
const CACHE_TTL_MS = 3 * 60 * 1000; // 3 minutes
// ── In-memory cache ──
let cachedEntries = [];
let cacheTimestamp = 0;
let backgroundRefreshInProgress = false;
/** Fetch IcM list from Brain's REST cache endpoint */
async function fetchFromBrain() {
    const res = await fetch(`${BRAIN_SERVER}/api/icm/incidents`);
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = text;
        try {
            detail = JSON.parse(text).detail || text;
        }
        catch { /* not JSON */ }
        throw new Error(detail || `Brain /api/icm/incidents returned ${res.status}`);
    }
    const data = await res.json();
    const incidents = data.incidents || [];
    console.log(`[AgentLink] Fetched ${incidents.length} IcM entries from Brain cache`);
    return incidents;
}
/** Trigger a background refresh via Brain's POST /api/icm/refresh */
function triggerBackgroundRefresh() {
    if (backgroundRefreshInProgress)
        return;
    backgroundRefreshInProgress = true;
    console.log('[AgentLink] IcM background refresh started');
    fetch(`${BRAIN_SERVER}/api/icm/refresh`, { method: 'POST' })
        .then(res => {
        if (!res.ok) {
            console.error(`[AgentLink] IcM background refresh failed: HTTP ${res.status}`);
            return null;
        }
        return res.json();
    })
        .then((data) => {
        if (!data)
            return; // non-2xx — keep previous cache intact
        const entries = data.incidents || [];
        cachedEntries = entries;
        cacheTimestamp = Date.now();
        console.log(`[AgentLink] IcM background refresh complete: ${entries.length} entries cached`);
    })
        .catch(err => {
        console.error('[AgentLink] IcM background refresh failed:', err);
    })
        .finally(() => {
        backgroundRefreshInProgress = false;
    });
}
/**
 * List IcM incidents with stale-while-revalidate caching.
 * - If cache is fresh (< CACHE_TTL_MS), return cached results instantly (no background refresh needed).
 * - If cache is stale but non-empty, return cached results instantly AND trigger a background refresh.
 * - If cache is empty, fetch synchronously.
 */
export async function listIcms(_query, force) {
    if (force) {
        console.log('[AgentLink] IcM forced refresh — bypassing TTL');
        const entries = await fetchFromBrain();
        cachedEntries = entries;
        cacheTimestamp = Date.now();
        return entries;
    }
    const cacheAge = Date.now() - cacheTimestamp;
    // Cache fresh — return instantly, no refresh needed
    if (cachedEntries.length > 0 && cacheAge < CACHE_TTL_MS) {
        console.log(`[AgentLink] IcM cache hit (${cachedEntries.length} entries, age ${Math.round(cacheAge / 1000)}s)`);
        return cachedEntries;
    }
    // Cache stale but non-empty — serve immediately, refresh in background
    if (cachedEntries.length > 0) {
        console.log(`[AgentLink] IcM cache stale (age ${Math.round(cacheAge / 1000)}s), serving cached and refreshing in background`);
        triggerBackgroundRefresh();
        return cachedEntries;
    }
    // Cache empty — fetch synchronously
    console.log('[AgentLink] IcM cache empty, fetching from Brain...');
    const entries = await fetchFromBrain();
    cachedEntries = entries;
    cacheTimestamp = Date.now();
    return entries;
}
//# sourceMappingURL=playground-icm.js.map