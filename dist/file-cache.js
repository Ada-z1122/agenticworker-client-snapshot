/**
 * Generic in-memory file cache keyed by absolute path.
 *
 * Use case: "read a small file → parse → repeat the same read often".
 *
 * Invariants:
 *  - Cache validity = (mtimeMs, size) match the on-disk stat result.
 *  - On miss/stale, the caller-provided `compute(absPath, stats)` is invoked
 *    and the result is stored along with the new (mtimeMs, size).
 *  - LRU bounded by `maxEntries` (default 5000).
 *  - Optional `ttlMs`: within the TTL window after last check, skip stat
 *    and trust the cached value. Useful for files that rarely change and
 *    where stat is expensive (e.g. OneDrive paths).
 *
 * Not in scope (yet):
 *  - Disk persistence across process restarts
 *  - fs.watch / inotify-based invalidation
 *  - Async compute (this version is sync to match listSessions' sync API)
 *
 * See docs/2026-04-30-list-sessions-optimization.md
 */
import { statSync } from 'fs';
import { resolve as resolvePath } from 'path';
export class FileCache {
    name;
    compute;
    maxEntries;
    ttlMs;
    debug;
    entries = new Map();
    _stats = {
        hits: 0,
        misses: 0,
        staleMisses: 0,
        computeErrors: 0,
        invalidations: 0,
        evictions: 0,
        ttlSkips: 0,
    };
    constructor(opts) {
        this.name = opts.name;
        this.compute = opts.compute;
        this.maxEntries = opts.maxEntries ?? 5000;
        this.ttlMs = opts.ttlMs ?? 0;
        this.debug = opts.debug ?? false;
    }
    /**
     * Get cached value for `path`. Returns null if the file does not exist or
     * compute fails (compute exceptions are caught and logged). Note: if `T`
     * itself includes `null` (e.g. `FileCache<X | null>`), a cached `null`
     * value is also returned as-is, which is indistinguishable from the
     * miss/error sentinel — callers that need to disambiguate should use a
     * non-nullable `T` (wrap the payload in an object).
     */
    get(path) {
        const absPath = resolvePath(path);
        const cached = this.entries.get(absPath);
        // TTL fast path: trust cache without stat
        if (cached && this.ttlMs > 0 && (Date.now() - cached.lastCheckedAt) < this.ttlMs) {
            cached.lastAccessedAt = Date.now();
            this._stats.ttlSkips++;
            this._stats.hits++;
            return cached.value;
        }
        // Stat the file
        let stats;
        try {
            stats = statSync(absPath);
        }
        catch {
            // File gone (or not readable) — drop any cached entry.
            if (cached) {
                this.entries.delete(absPath);
            }
            return null;
        }
        // Hit: mtime + size match
        if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
            cached.lastCheckedAt = Date.now();
            cached.lastAccessedAt = Date.now();
            this._stats.hits++;
            return cached.value;
        }
        // Miss or stale → recompute
        if (cached) {
            this._stats.staleMisses++;
            if (this.debug) {
                console.log(`[FileCache:${this.name}] stale ${absPath} (mtime ${cached.mtimeMs}→${stats.mtimeMs}, size ${cached.size}→${stats.size})`);
            }
        }
        else {
            this._stats.misses++;
            if (this.debug) {
                console.log(`[FileCache:${this.name}] miss ${absPath}`);
            }
        }
        let value;
        try {
            value = this.compute(absPath, stats);
        }
        catch (err) {
            this._stats.computeErrors++;
            console.error(`[FileCache:${this.name}] compute failed for ${absPath}:`, err);
            return null;
        }
        this.set(absPath, value, stats);
        return value;
    }
    /**
     * Write-through: insert or update an entry without recomputing.
     * If `stats` is omitted, stat is performed inline.
     */
    set(path, value, stats) {
        const absPath = resolvePath(path);
        let s = stats;
        if (!s) {
            try {
                s = statSync(absPath);
            }
            catch {
                return;
            }
        }
        this.entries.set(absPath, {
            mtimeMs: s.mtimeMs,
            size: s.size,
            value,
            lastCheckedAt: Date.now(),
            lastAccessedAt: Date.now(),
        });
        this.enforceLruBound();
    }
    /** Drop a single entry. Next get will recompute. */
    invalidate(path) {
        const absPath = resolvePath(path);
        if (this.entries.delete(absPath)) {
            this._stats.invalidations++;
            if (this.debug) {
                console.log(`[FileCache:${this.name}] invalidate ${absPath}`);
            }
        }
    }
    invalidateAll() {
        const n = this.entries.size;
        this.entries.clear();
        this._stats.invalidations += n;
        if (this.debug) {
            console.log(`[FileCache:${this.name}] invalidateAll (${n} entries)`);
        }
    }
    /**
     * Drop entries whose absolute path is not in `existingPaths`. Use after
     * directory listings to garbage-collect deleted files.
     */
    prune(existingPaths) {
        const normalized = new Set();
        for (const p of existingPaths)
            normalized.add(resolvePath(p));
        let pruned = 0;
        for (const key of this.entries.keys()) {
            if (!normalized.has(key)) {
                this.entries.delete(key);
                pruned++;
            }
        }
        if (pruned > 0) {
            this._stats.evictions += pruned;
            if (this.debug) {
                console.log(`[FileCache:${this.name}] prune dropped ${pruned} entries`);
            }
        }
        return pruned;
    }
    /** Current number of cached entries. */
    size() {
        return this.entries.size;
    }
    /** Read-only stats snapshot. */
    stats() {
        return { ...this._stats, size: this.entries.size };
    }
    /** Reset stats counters (entries unchanged). For tests. */
    resetStats() {
        this._stats.hits = 0;
        this._stats.misses = 0;
        this._stats.staleMisses = 0;
        this._stats.computeErrors = 0;
        this._stats.invalidations = 0;
        this._stats.evictions = 0;
        this._stats.ttlSkips = 0;
    }
    enforceLruBound() {
        if (this.entries.size <= this.maxEntries)
            return;
        // Evict oldest by lastAccessedAt
        const sorted = Array.from(this.entries.entries()).sort((a, b) => a[1].lastAccessedAt - b[1].lastAccessedAt);
        const toRemove = this.entries.size - this.maxEntries;
        for (let i = 0; i < toRemove; i++) {
            this.entries.delete(sorted[i][0]);
            this._stats.evictions++;
        }
        if (this.debug) {
            console.log(`[FileCache:${this.name}] LRU evicted ${toRemove} entries`);
        }
    }
}
//# sourceMappingURL=file-cache.js.map