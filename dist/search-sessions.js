/**
 * Global content search across session JSONL files for a single workDir.
 *
 * Two-stage:
 *   1. Pre-filter — read each *.jsonl as raw text and substring-check the query.
 *      This skips the expensive parse for files that obviously don't match.
 *   2. Extract — for matching files, parse via readSessionMessages() to get
 *      clean role/text/timestamp records, then generate snippets with the
 *      match wrapped in **bold** markers for the UI to render as <mark>.
 *
 * No external dependencies (no ripgrep) — keeps cross-platform behavior simple
 * and avoids shipping a binary. At the measured scale (200+ sessions / ~200MB)
 * pure Node fs is fast enough; substring scan over UTF-8 is dominated by I/O.
 */
import { homedir } from 'os';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { pathToProjectFolder, } from './history-message-transform.js';
import { listSessions, readSessionMessages } from './history.js';
const DEFAULT_TOTAL_LIMIT = 200;
const PER_SESSION_LIMIT = 10;
const SNIPPET_RADIUS = 60; // chars on each side of the match
function getClaudeProjectsDir() {
    return join(homedir(), '.claude', 'projects');
}
/** Wrap matches of `query` (case-insensitive) in **bold** markers. */
function highlight(text, query) {
    if (!query)
        return text;
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    const out = [];
    let i = 0;
    while (i < text.length) {
        const idx = lower.indexOf(q, i);
        if (idx === -1) {
            out.push(text.slice(i));
            break;
        }
        out.push(text.slice(i, idx));
        out.push('**');
        out.push(text.slice(idx, idx + q.length));
        out.push('**');
        i = idx + q.length;
    }
    return out.join('');
}
/** Extract a snippet around the first match, with markers and ellipses. */
function makeSnippet(text, query) {
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    const idx = lower.indexOf(q);
    if (idx === -1)
        return null;
    const start = Math.max(0, idx - SNIPPET_RADIUS);
    const end = Math.min(text.length, idx + q.length + SNIPPET_RADIUS);
    let slice = text.slice(start, end);
    // Snap to whitespace boundary for readability
    if (start > 0) {
        const space = slice.indexOf(' ');
        if (space > 0 && space < 20)
            slice = slice.slice(space + 1);
    }
    if (end < text.length) {
        const space = slice.lastIndexOf(' ');
        if (space > slice.length - 20 && space > 0)
            slice = slice.slice(0, space);
    }
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    // Collapse newlines / tabs in snippet for compact rendering
    const compact = slice.replace(/\s+/g, ' ').trim();
    return prefix + highlight(compact, query) + suffix;
}
/**
 * Count case-insensitive non-overlapping occurrences of `query` in `text`.
 */
function countOccurrences(text, query) {
    if (!query)
        return 0;
    const lower = text.toLowerCase();
    const q = query.toLowerCase();
    let count = 0;
    let i = 0;
    while (i < lower.length) {
        const idx = lower.indexOf(q, i);
        if (idx === -1)
            break;
        count++;
        i = idx + q.length;
    }
    return count;
}
/**
 * Quick raw-text substring check on the JSONL file. Used as a pre-filter to
 * skip the expensive readSessionMessages parse for non-matching files.
 *
 * False positives (match inside JSON metadata like uuid/tool_use_id but not
 * in any visible text) are fine — they get filtered out in the extract phase.
 */
function fileContainsQuery(filePath, queryLower) {
    try {
        const buf = readFileSync(filePath);
        return buf.toString('utf-8').toLowerCase().includes(queryLower);
    }
    catch {
        return false;
    }
}
/**
 * Search every session under `workDir` for `query`.
 *
 * - Case-insensitive substring match (no regex).
 * - Capped at `limit` total hits across all sessions; per-session capped at 10.
 * - `signal` (optional) can be aborted between files for cancellation.
 */
export function searchSessions(workDir, query, opts = {}) {
    const start = Date.now();
    const totalLimit = opts.limit && opts.limit > 0 ? opts.limit : DEFAULT_TOTAL_LIMIT;
    const trimmed = query.trim();
    const empty = {
        query: trimmed,
        results: [],
        truncated: false,
        scannedFiles: 0,
        matchedFiles: 0,
        durationMs: 0,
    };
    if (!trimmed)
        return { ...empty, durationMs: Date.now() - start };
    const projectsDir = getClaudeProjectsDir();
    const projectFolder = pathToProjectFolder(workDir);
    const projectPath = join(projectsDir, projectFolder);
    if (!existsSync(projectPath))
        return { ...empty, durationMs: Date.now() - start };
    let files;
    try {
        files = readdirSync(projectPath).filter(f => f.endsWith('.jsonl'));
    }
    catch {
        return { ...empty, durationMs: Date.now() - start };
    }
    // Sort newest-first by mtime so the most relevant sessions get hit budget first.
    const fileEntries = [];
    for (const file of files) {
        const filePath = join(projectPath, file);
        try {
            const st = statSync(filePath);
            fileEntries.push({
                path: filePath,
                sessionId: file.replace(/\.jsonl$/, ''),
                mtime: st.mtime.getTime(),
            });
        }
        catch { /* skip */ }
    }
    fileEntries.sort((a, b) => b.mtime - a.mtime);
    // Build a sessionId → title lookup once (uses the cached listSessions parse).
    const titleBySessionId = new Map();
    try {
        for (const s of listSessions(workDir))
            titleBySessionId.set(s.sessionId, s.title);
    }
    catch { /* ignore */ }
    const queryLower = trimmed.toLowerCase();
    const results = [];
    let totalHits = 0;
    let truncated = false;
    let scanned = 0;
    let matched = 0;
    for (const entry of fileEntries) {
        if (opts.signal?.aborted) {
            truncated = true;
            break;
        }
        scanned++;
        if (!fileContainsQuery(entry.path, queryLower))
            continue;
        matched++;
        let messages = [];
        try {
            messages = readSessionMessages(workDir, entry.sessionId);
        }
        catch { /* skip unreadable */
            continue;
        }
        const hits = [];
        let sessionTotal = 0;
        for (let idx = 0; idx < messages.length; idx++) {
            const m = messages[idx];
            // For tool entries, search both name + input; for user/assistant search content.
            const text = m.role === 'tool'
                ? `${m.toolName ?? ''} ${m.toolInput ?? ''}`
                : (m.content ?? '');
            if (!text)
                continue;
            const occ = countOccurrences(text, trimmed);
            if (occ === 0)
                continue;
            sessionTotal += occ;
            if (hits.length < PER_SESSION_LIMIT && totalHits < totalLimit) {
                const snippet = makeSnippet(text, trimmed);
                if (snippet) {
                    hits.push({
                        role: m.role,
                        ts: m.timestamp,
                        messageIdx: idx,
                        snippet,
                    });
                    totalHits++;
                }
            }
            if (totalHits >= totalLimit) {
                truncated = true;
                break;
            }
        }
        if (hits.length > 0) {
            results.push({
                sessionId: entry.sessionId,
                title: titleBySessionId.get(entry.sessionId) ?? entry.sessionId.slice(0, 8),
                lastModified: entry.mtime,
                hits,
                totalHits: sessionTotal,
            });
        }
        if (totalHits >= totalLimit) {
            truncated = true;
            break;
        }
    }
    // Sort sessions: those with most hits first (then newest)
    results.sort((a, b) => {
        if (b.totalHits !== a.totalHits)
            return b.totalHits - a.totalHits;
        return b.lastModified - a.lastModified;
    });
    return {
        query: trimmed,
        results,
        truncated,
        scannedFiles: scanned,
        matchedFiles: matched,
        durationMs: Date.now() - start,
    };
}
//# sourceMappingURL=search-sessions.js.map