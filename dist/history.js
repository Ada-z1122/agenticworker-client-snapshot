/**
 * Read Claude Code session history from ~/.claude/projects/<folder>/<sessionId>.jsonl
 *
 * Claude stores sessions as JSONL files organized by project directory.
 * Path-to-folder mapping: `/foo/bar` → `-foo-bar`, `C:\foo\bar` → `C--foo-bar`
 */
import { homedir } from 'os';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, appendFileSync } from 'fs';
import { join } from 'path';
import { pathToProjectFolder, isHiddenCommand, extractCommandOutput, extractCommandName, extractCommandArgs, cleanUserText, processUserMessage, } from './history-message-transform.js';
import { FileCache } from './file-cache.js';
export { pathToProjectFolder };
function getClaudeProjectsDir() {
    return join(homedir(), '.claude', 'projects');
}
/**
 * Parse one session JSONL file fully and return its sidebar metadata.
 * Returns null if the file has no extractable identity (empty / system-only).
 *
 * Pulled out so it can be wrapped by FileCache. Reads the entire file because
 * `custom-title` / `summary` are appended later in the file (a user can rename
 * a session multiple times — we need the LAST custom-title), and the
 * `lastModified` timestamp is the last user/assistant message timestamp,
 * which is also at the tail. Reading "the first N lines" would be wrong.
 */
function getMessageText(content) {
    if (typeof content === 'string')
        return content;
    if (!Array.isArray(content))
        return '';
    return content
        .filter((block) => !!block && typeof block === 'object' && block.type === 'text')
        .map(block => block.text || '')
        .join('');
}
function getSessionPromptText(text) {
    if (!text.trim() || extractCommandOutput(text))
        return '';
    const displayText = cleanUserText(text).trim();
    if (displayText)
        return displayText.substring(0, 100);
    // Fallback: for slash command messages (hidden by cleanUserText because
    // they start with <command-name>), reconstruct "/<cmd> <args>" from the
    // XML tags. This gives e.g. "/goal analyze project" instead of just "/goal".
    try {
        const commandName = extractCommandName(text);
        if (commandName?.startsWith('/')) {
            const args = extractCommandArgs(text);
            const full = args ? `${commandName} ${args}` : commandName;
            return full.substring(0, 100);
        }
    }
    catch {
        // Defensive: never crash the session list for a title parse failure.
        // Fall through to return ''.
    }
    return '';
}
function parseSessionJsonl(filePath, stats) {
    const sessionId = filePath.replace(/\\/g, '/').split('/').pop().replace('.jsonl', '');
    let firstPrompt = '';
    let customTitle = '';
    let summary = '';
    let lastMessageTs = 0;
    let projectPath = '';
    let gitBranch = '';
    const content = readFileSync(filePath, 'utf-8');
    const lines = content.split('\n').filter(l => l.trim());
    for (const line of lines) {
        try {
            const data = JSON.parse(line);
            if (data.type === 'user' && data.message?.content) {
                if (!projectPath && data.cwd)
                    projectPath = data.cwd;
                if (!gitBranch && data.gitBranch)
                    gitBranch = data.gitBranch;
                if (!firstPrompt) {
                    firstPrompt = getSessionPromptText(getMessageText(data.message.content));
                }
            }
            // Track latest real-message timestamp for sidebar sorting.
            // We deliberately ignore meta-only entries like `last-prompt`,
            // `custom-title`, `summary` — Claude CLI rewrites these to old
            // sessions on resume/scan, which would otherwise bump file mtime
            // and incorrectly promote stale sessions to the top of the list.
            if ((data.type === 'user' || data.type === 'assistant') && data.timestamp) {
                const ts = Date.parse(data.timestamp);
                if (!isNaN(ts) && ts > lastMessageTs) {
                    lastMessageTs = ts;
                }
            }
            if (data.type === 'custom-title' && data.customTitle) {
                customTitle = data.customTitle;
            }
            if (data.type === 'summary' && data.summary) {
                summary = data.summary;
            }
        }
        catch { /* skip malformed lines */ }
    }
    if (!firstPrompt && !customTitle && !summary)
        return null;
    const title = customTitle || summary || firstPrompt || sessionId.slice(0, 8);
    return {
        sessionId,
        title,
        ...(customTitle ? { customTitle } : {}),
        preview: firstPrompt || title,
        firstPrompt: firstPrompt || title,
        // Prefer last real user/assistant timestamp; fall back to file mtime
        // for legacy sessions (or empty files) where no timestamp was captured.
        lastModified: lastMessageTs || stats.mtime.getTime(),
        ...(projectPath ? { projectPath } : {}),
        ...(gitBranch ? { gitBranch } : {}),
    };
}
/**
 * Cache for parsed session JSONL metadata.
 *
 * Validity = (mtimeMs, size). We want every call to stat (cheap) to detect
 * appended/rewritten lines; the expensive readFileSync + JSON.parse only runs
 * when the file actually changed.
 *
 * - `ttlMs: 0`: jsonl files are written by Claude CLI continuously; we must
 *   stat every call to catch new turns / appended custom-title entries.
 * - `set`/`invalidate` is called from renameSession / deleteSession so our
 *   own writes don't have to wait for the next stat to be reflected.
 */
const sessionJsonlCache = new FileCache({
    name: 'session-jsonl',
    compute: parseSessionJsonl,
    maxEntries: 10000,
    ttlMs: 0,
    debug: false,
});
export const DEFAULT_SESSION_LIST_LIMIT = 150;
export const LEGACY_SESSION_LIST_CAP = 5000;
const DEFAULT_GLOBAL_RECENT_PER_PROJECT_LIMIT = 50;
const GLOBAL_SCAN_YIELD_EVERY = 50;
const WORKDIR_SCAN_YIELD_EVERY = 50;
let historyScanYieldHook = null;
/** Test-only hook for proving long scans yield and in-flight scans coalesce. */
export function _setHistoryScanYieldHookForTests(hook) {
    historyScanYieldHook = hook;
}
async function yieldHistoryScan() {
    if (historyScanYieldHook) {
        await historyScanYieldHook();
    }
    await new Promise(resolve => setImmediate(resolve));
}
function normalizeCursorPath(value) {
    const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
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
function encodeSessionCursor(scope, sortKey, workDir) {
    return Buffer.from(JSON.stringify({
        v: 1,
        provider: 'claude',
        scope,
        ...(scope === 'workdir' && workDir ? { workDir: normalizeCursorPath(workDir) } : {}),
        lastModified: sortKey.lastModified,
        sessionId: sortKey.sessionId,
        tieBreaker: sortKey.tieBreaker,
    }), 'utf-8').toString('base64url');
}
function decodeSessionCursor(cursor, scope, workDir) {
    let parsed;
    try {
        parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'));
    }
    catch {
        throw new Error('Invalid session list cursor');
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid session list cursor');
    }
    const value = parsed;
    if (value.v !== 1
        || value.provider !== 'claude'
        || value.scope !== scope
        || typeof value.lastModified !== 'number'
        || !Number.isFinite(value.lastModified)
        || typeof value.sessionId !== 'string'
        || typeof value.tieBreaker !== 'string') {
        throw new Error('Invalid session list cursor');
    }
    if (scope === 'workdir' && value.workDir !== normalizeCursorPath(workDir || '')) {
        throw new Error('Session list cursor does not match requested workDir');
    }
    return { lastModified: value.lastModified, sessionId: value.sessionId, tieBreaker: value.tieBreaker };
}
function normalizeSessionListLimit(limit) {
    if (limit == null)
        return DEFAULT_SESSION_LIST_LIMIT;
    if (limit === Number.POSITIVE_INFINITY)
        return Number.POSITIVE_INFINITY;
    if (!Number.isFinite(limit) || limit <= 0)
        return DEFAULT_SESSION_LIST_LIMIT;
    return Math.min(Math.floor(limit), 500);
}
function cloneSessionListPage(page) {
    return {
        sessions: page.sessions.map(session => ({ ...session })),
        hasMore: page.hasMore,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
}
function workdirSessionPageKey(workDir, options) {
    const limit = normalizeSessionListLimit(options.limit);
    return JSON.stringify({
        workDir: normalizeCursorPath(workDir),
        limit: limit === Number.POSITIVE_INFINITY ? 'Infinity' : limit,
        cursor: options.cursor || '',
    });
}
const inFlightWorkdirSessionPages = new Map();
/** Test-only hook to reset cache state between specs. */
export function _resetSessionCache() {
    sessionJsonlCache.invalidateAll();
    sessionJsonlCache.resetStats();
}
/** Diagnostic snapshot. Used by handleListSessions for periodic logging. */
export function getSessionCacheStats() {
    return sessionJsonlCache.stats();
}
/**
 * List sessions for a given working directory by scanning JSONL files.
 * Returns sessions sorted by lastModified descending.
 *
 * Per-file parse results are cached in `sessionJsonlCache` keyed by absolute
 * path; only files whose (mtime, size) changed get re-parsed. The directory
 * listing itself is always done fresh (cheap readdir + per-file stat).
 */
export function listSessions(workDir) {
    return listSessionsPage(workDir, { limit: Number.POSITIVE_INFINITY }).sessions;
}
export function listSessionsPage(workDir, options = {}) {
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const projectPath = join(projectsDir, projectFolder);
    if (!existsSync(projectPath)) {
        return { sessions: [], hasMore: false };
    }
    let files;
    try {
        files = readdirSync(projectPath);
    }
    catch {
        return { sessions: [], hasMore: false };
    }
    const limit = normalizeSessionListLimit(options.limit);
    const fileStats = [];
    for (const file of files) {
        if (!file.endsWith('.jsonl'))
            continue;
        try {
            const filePath = join(projectPath, file);
            const stats = statSync(filePath);
            fileStats.push({ filePath, fileName: file, mtimeMs: stats.mtime.getTime() });
        }
        catch {
            continue;
        }
    }
    const entries = [];
    for (const file of fileStats) {
        const info = sessionJsonlCache.get(file.filePath);
        if (info) {
            const { firstPrompt: _firstPrompt, projectPath: _projectPath, gitBranch: _gitBranch, ...session } = info;
            entries.push({
                session,
                sortKey: {
                    lastModified: session.lastModified,
                    sessionId: session.sessionId,
                    tieBreaker: normalizeCursorPath(file.filePath),
                },
            });
        }
    }
    // Note: deleted files leave stale cache entries that never get returned
    // (they're not in `files`). LRU eviction caps memory; renameSession /
    // deleteSession invalidate explicitly. No cross-call prune needed.
    entries.sort((a, b) => compareCursorSortKeys(a.sortKey, b.sortKey));
    let startIndex = 0;
    if (options.cursor) {
        const cursor = decodeSessionCursor(options.cursor, 'workdir', workDir);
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
        sessions: pageEntries.map(entry => entry.session),
        hasMore,
        ...(hasMore && pageEntries.length > 0 ? { nextCursor: encodeSessionCursor('workdir', pageEntries[pageEntries.length - 1].sortKey, workDir) } : {}),
    };
}
async function computeListSessionsPageAsync(workDir, options = {}) {
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const projectPath = join(projectsDir, projectFolder);
    if (!existsSync(projectPath)) {
        return { sessions: [], hasMore: false };
    }
    let files;
    try {
        files = readdirSync(projectPath);
    }
    catch {
        return { sessions: [], hasMore: false };
    }
    const limit = normalizeSessionListLimit(options.limit);
    const fileStats = [];
    let scannedSinceYield = 0;
    for (const file of files) {
        if (!file.endsWith('.jsonl'))
            continue;
        try {
            const filePath = join(projectPath, file);
            const stats = statSync(filePath);
            fileStats.push({ filePath, fileName: file, mtimeMs: stats.mtime.getTime() });
        }
        catch {
            continue;
        }
        scannedSinceYield++;
        if (scannedSinceYield >= WORKDIR_SCAN_YIELD_EVERY) {
            scannedSinceYield = 0;
            await yieldHistoryScan();
        }
    }
    const entries = [];
    scannedSinceYield = 0;
    for (const file of fileStats) {
        const info = sessionJsonlCache.get(file.filePath);
        if (info) {
            const { firstPrompt: _firstPrompt, projectPath: _projectPath, gitBranch: _gitBranch, ...session } = info;
            entries.push({
                session,
                sortKey: {
                    lastModified: session.lastModified,
                    sessionId: session.sessionId,
                    tieBreaker: normalizeCursorPath(file.filePath),
                },
            });
        }
        scannedSinceYield++;
        if (scannedSinceYield >= WORKDIR_SCAN_YIELD_EVERY) {
            scannedSinceYield = 0;
            await yieldHistoryScan();
        }
    }
    entries.sort((a, b) => compareCursorSortKeys(a.sortKey, b.sortKey));
    let startIndex = 0;
    if (options.cursor) {
        const cursor = decodeSessionCursor(options.cursor, 'workdir', workDir);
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
        sessions: pageEntries.map(entry => entry.session),
        hasMore,
        ...(hasMore && pageEntries.length > 0 ? { nextCursor: encodeSessionCursor('workdir', pageEntries[pageEntries.length - 1].sortKey, workDir) } : {}),
    };
}
export async function listSessionsPageAsync(workDir, options = {}) {
    const key = workdirSessionPageKey(workDir, options);
    let pagePromise = inFlightWorkdirSessionPages.get(key);
    if (!pagePromise) {
        pagePromise = computeListSessionsPageAsync(workDir, options);
        inFlightWorkdirSessionPages.set(key, pagePromise);
        pagePromise.then(() => {
            if (inFlightWorkdirSessionPages.get(key) === pagePromise) {
                inFlightWorkdirSessionPages.delete(key);
            }
        }, () => {
            if (inFlightWorkdirSessionPages.get(key) === pagePromise) {
                inFlightWorkdirSessionPages.delete(key);
            }
        });
    }
    return cloneSessionListPage(await pagePromise);
}
/**
 * Read the message history from a session's JSONL file.
 * Returns user messages and assistant text/tool_use blocks as a flat list.
 */
export function readSessionMessages(workDir, sessionId) {
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const filePath = join(projectsDir, projectFolder, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) {
        return [];
    }
    const result = [];
    try {
        const content = readFileSync(filePath, 'utf-8');
        const lines = content.split('\n').filter(l => l.trim());
        for (const line of lines) {
            try {
                const data = JSON.parse(line);
                const ts = data.timestamp || undefined;
                if (data.type === 'user' && data.message?.content) {
                    const text = typeof data.message.content === 'string'
                        ? data.message.content
                        : data.message.content
                            .filter((b) => b.type === 'text')
                            .map((b) => b.text || '')
                            .join('');
                    if (!text.trim())
                        continue;
                    const processed = processUserMessage(text, ts);
                    result.push(...processed.prefixEntries);
                    if (processed.userEntry)
                        result.push(processed.userEntry);
                }
                if (data.type === 'assistant' && data.message?.content && Array.isArray(data.message.content)) {
                    // Merge all text blocks within this assistant message into one entry
                    const textParts = [];
                    const toolBlocks = [];
                    for (const block of data.message.content) {
                        if (block.type === 'text' && block.text) {
                            textParts.push(block.text);
                        }
                        else if (block.type === 'tool_use') {
                            toolBlocks.push(block);
                        }
                    }
                    if (textParts.length > 0) {
                        result.push({ role: 'assistant', content: textParts.join('\n\n'), timestamp: ts });
                    }
                    for (const tool of toolBlocks) {
                        result.push({
                            role: 'tool',
                            content: '',
                            toolName: tool.name,
                            toolInput: JSON.stringify(tool.input || {}),
                            toolId: tool.id,
                            timestamp: ts,
                        });
                    }
                }
            }
            catch { /* skip malformed lines */ }
        }
    }
    catch { /* skip unreadable files */ }
    return result;
}
/**
 * Delete a session's JSONL file.
 * Returns true if the file was deleted, false if it didn't exist.
 */
export function deleteSession(workDir, sessionId) {
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const filePath = join(projectsDir, projectFolder, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) {
        return false;
    }
    try {
        unlinkSync(filePath);
        sessionJsonlCache.invalidate(filePath);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Read lightweight conversation context from a session's JSONL file.
 * Extracts only user/assistant text from the last compact point (summary) onward,
 * stripping all tool_use/tool_result blocks. Used by BTW side questions to provide
 * conversation context without the full session history overhead.
 *
 * Returns null if the JSONL file doesn't exist or has no extractable content.
 */
export const CONTEXT_MAX_CHARS = 100_000;
export function readConversationContext(workDir, sessionId) {
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const filePath = join(projectsDir, projectFolder, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) {
        return null;
    }
    try {
        const content = readFileSync(filePath, 'utf-8');
        const lines = content.split('\n').filter(l => l.trim());
        const entries = [];
        let lastSummaryIndex = -1;
        for (const line of lines) {
            try {
                const data = JSON.parse(line);
                // Summary entry (compact point)
                if (data.type === 'summary' && data.summary) {
                    lastSummaryIndex = entries.length;
                    entries.push({ type: 'summary', text: data.summary });
                    continue;
                }
                // User messages — text only, skip hidden commands
                if (data.type === 'user' && data.message?.content) {
                    const text = typeof data.message.content === 'string'
                        ? data.message.content
                        : data.message.content
                            .filter((b) => b.type === 'text')
                            .map((b) => b.text || '')
                            .join('');
                    if (!text.trim())
                        continue;
                    if (isHiddenCommand(text))
                        continue;
                    const cleaned = cleanUserText(text);
                    if (cleaned) {
                        entries.push({ type: 'user', text: cleaned });
                    }
                    continue;
                }
                // Assistant messages — text blocks only, skip tool_use
                if (data.type === 'assistant' && data.message?.content && Array.isArray(data.message.content)) {
                    const textParts = [];
                    for (const block of data.message.content) {
                        if (block.type === 'text' && block.text) {
                            textParts.push(block.text);
                        }
                        // Skip tool_use blocks entirely
                    }
                    if (textParts.length > 0) {
                        entries.push({ type: 'assistant', text: textParts.join('\n\n') });
                    }
                    continue;
                }
                // Skip everything else: tool_result, system, custom-title, etc.
            }
            catch { /* skip malformed lines */ }
        }
        // Start from the last summary (compact point), or from the beginning
        const startIndex = lastSummaryIndex >= 0 ? lastSummaryIndex : 0;
        const relevantEntries = entries.slice(startIndex);
        if (relevantEntries.length === 0) {
            return null;
        }
        // Format as readable dialogue
        const parts = [];
        for (const entry of relevantEntries) {
            switch (entry.type) {
                case 'summary':
                    parts.push(`[Summary]\n${entry.text}`);
                    break;
                case 'user':
                    parts.push(`[User]\n${entry.text}`);
                    break;
                case 'assistant':
                    parts.push(`[Assistant]\n${entry.text}`);
                    break;
            }
        }
        let formatted = parts.join('\n\n');
        // Truncate from the beginning if too large (keep most recent messages)
        if (formatted.length > CONTEXT_MAX_CHARS) {
            formatted = formatted.slice(-CONTEXT_MAX_CHARS);
            // Find the first complete section marker to avoid partial text
            const firstSectionIdx = formatted.indexOf('\n[');
            if (firstSectionIdx > 0) {
                formatted = formatted.slice(firstSectionIdx + 1); // skip the leading newline
            }
        }
        return formatted;
    }
    catch {
        return null;
    }
}
/**
 * Rename a session by appending a custom-title entry to its JSONL file.
 * This matches what Claude CLI's /rename command does.
 */
export function renameSession(workDir, sessionId, newTitle) {
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const filePath = join(projectsDir, projectFolder, `${sessionId}.jsonl`);
    if (!existsSync(filePath)) {
        return false;
    }
    try {
        const entry = JSON.stringify({ type: 'custom-title', customTitle: newTitle });
        appendFileSync(filePath, '\n' + entry + '\n', 'utf-8');
        // File mtime+size changed; force reparse on next listSessions.
        sessionJsonlCache.invalidate(filePath);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * List the most recent sessions across ALL working directories.
 * Scans all project folders under ~/.claude/projects/ and returns sessions
 * sorted by lastModified descending.
 *
 * @param limit - Maximum number of sessions to return (default 20)
 * @param perProjectLimit - Optional max files to scan per project folder
 */
export async function listAllRecentSessions(limit = 20, perProjectLimit = DEFAULT_GLOBAL_RECENT_PER_PROJECT_LIMIT) {
    return (await listAllRecentSessionsPage({ limit, perProjectLimit })).sessions;
}
export async function listAllRecentSessionsPage(options = {}) {
    const projectsDir = getClaudeProjectsDir();
    if (!existsSync(projectsDir)) {
        return { sessions: [], hasMore: false, indexState: 'ready' };
    }
    let projectFolders;
    try {
        projectFolders = readdirSync(projectsDir).filter(name => {
            try {
                return statSync(join(projectsDir, name)).isDirectory();
            }
            catch {
                return false;
            }
        });
    }
    catch {
        return { sessions: [], hasMore: false, indexState: 'ready' };
    }
    const entries = [];
    const perProjectLimit = options.perProjectLimit ?? DEFAULT_GLOBAL_RECENT_PER_PROJECT_LIMIT;
    let scannedSinceYield = 0;
    for (const folder of projectFolders) {
        const folderPath = join(projectsDir, folder);
        let files;
        try {
            files = readdirSync(folderPath).filter(f => f.endsWith('.jsonl'));
        }
        catch {
            continue;
        }
        const fileStats = [];
        for (const file of files) {
            try {
                const filePath = join(folderPath, file);
                const stats = statSync(filePath);
                fileStats.push({ filePath, fileName: file, mtimeMs: stats.mtime.getTime() });
            }
            catch {
                continue;
            }
        }
        fileStats.sort((a, b) => b.mtimeMs - a.mtimeMs || a.fileName.localeCompare(b.fileName));
        const scopedFiles = Number.isFinite(perProjectLimit)
            ? fileStats.slice(0, perProjectLimit)
            : fileStats;
        for (const file of scopedFiles) {
            const sessionId = file.fileName.replace('.jsonl', '');
            const meta = sessionJsonlCache.get(file.filePath);
            scannedSinceYield++;
            if (scannedSinceYield >= GLOBAL_SCAN_YIELD_EVERY) {
                scannedSinceYield = 0;
                await yieldHistoryScan();
            }
            // Skip files with no extractable identity (no user message, no title, no summary)
            if (!meta)
                continue;
            const session = {
                sessionId,
                projectPath: meta.projectPath || '',
                projectFolder: folder,
                stableIdentity: normalizeCursorPath(file.filePath),
                title: meta.title,
                firstPrompt: meta.firstPrompt,
                lastModified: meta.lastModified,
            };
            if (meta.gitBranch)
                session.gitBranch = meta.gitBranch;
            entries.push({
                session,
                sortKey: {
                    lastModified: session.lastModified,
                    sessionId,
                    tieBreaker: normalizeCursorPath(file.filePath),
                },
            });
        }
        await yieldHistoryScan();
    }
    const limit = normalizeSessionListLimit(options.limit);
    entries.sort((a, b) => compareCursorSortKeys(a.sortKey, b.sortKey));
    let startIndex = 0;
    if (options.cursor) {
        const cursor = decodeSessionCursor(options.cursor, 'global');
        startIndex = entries.findIndex(entry => compareCursorSortKeys(entry.sortKey, cursor) > 0);
        if (startIndex < 0)
            return { sessions: [], hasMore: false, indexState: 'ready' };
    }
    const pageEntries = limit === Number.POSITIVE_INFINITY
        ? entries.slice(startIndex, startIndex + LEGACY_SESSION_LIST_CAP)
        : entries.slice(startIndex, startIndex + limit);
    const nextIndex = startIndex + pageEntries.length;
    const hasMore = nextIndex < entries.length;
    return {
        sessions: pageEntries.map(entry => entry.session),
        hasMore,
        ...(hasMore && pageEntries.length > 0 ? { nextCursor: encodeSessionCursor('global', pageEntries[pageEntries.length - 1].sortKey) } : {}),
        indexState: 'ready',
    };
}
//# sourceMappingURL=history.js.map