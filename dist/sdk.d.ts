/**
 * Warm the executable path cache.  Call once at process startup:
 * - In foreground (interactive) mode the full user PATH is available, so
 *   `resolveViaWhich` will find tools in non-standard locations.
 * - In daemon mode the foreground process passes resolved paths via
 *   `AGENTLINK_CACHED_CLAUDE_PATH` / `AGENTLINK_CACHED_BRAIN_PATH` env
 *   vars; this function seeds the cache from those.
 */
export declare function warmExecPaths(): void;
/**
 * Return env vars that should be spread into the daemon child's spawn env
 * so the cached paths cross the process boundary.
 */
export declare function getCachedPathEnvVars(): Record<string, string>;
export declare function isWindows(): boolean;
export declare function getDefaultClaudeCodePath(): string;
export declare function getCleanEnv(): NodeJS.ProcessEnv;
export interface ResolvedCommand {
    command: string;
    prefixArgs: string[];
    spawnOpts: Record<string, unknown>;
}
/**
 * Resolve the claude executable into spawn-ready components.
 * On Windows npm installs, parses the .cmd wrapper to call node directly,
 * avoiding cmd.exe flash and PowerShell execution policy issues.
 */
export declare function resolveClaudeCommand(): ResolvedCommand;
/**
 * Resolve the brain executable into spawn-ready components.
 * Brain is installed at ~/.brain/bin/brain(.cmd) — daemon processes may not
 * have it on PATH, so we check well-known locations first.
 */
export declare function resolveBrainCommand(): ResolvedCommand;
/**
 * Pipe an AsyncIterable of messages into a child stdin as JSON lines.
 */
export declare function streamToStdin(stream: AsyncIterable<unknown>, stdin: NodeJS.WritableStream, abort?: AbortSignal): Promise<void>;
