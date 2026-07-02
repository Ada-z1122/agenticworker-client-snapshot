/**
 * Utility helpers for spawning the Claude Code CLI.
 * Locates the executable, builds a clean environment, and
 * handles Windows .cmd wrapper parsing.
 */
import { platform, homedir } from 'os';
import { join, dirname } from 'path';
import { existsSync, readFileSync } from 'fs';
import { execSync, execFileSync } from 'child_process';
// ── Warm path cache ─────────────────────────────────────────────────────
// Resolved at startup (interactive, full PATH) and passed to the daemon
// child via AGENTLINK_CACHED_* env vars so executables are found even when
// the daemon's stripped-down PATH doesn't include user install directories.
let cachedClaudePath = null;
let cachedBrainPath = null;
/**
 * Resolve a CLI tool via `where` (Windows) / `which` (Unix) using the
 * current process PATH.  Returns null on failure — never throws.
 */
function resolveViaWhich(name) {
    try {
        const bin = isWindows() ? 'where' : 'which';
        const output = execFileSync(bin, [name], {
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 5000,
            windowsHide: true,
        }).toString().trim();
        const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
        if (isWindows() && lines.length > 1) {
            return lines.find(l => /\.(cmd|exe)$/i.test(l)) || lines[0] || null;
        }
        return lines[0] || null;
    }
    catch {
        // `where` (cmd.exe) may not see paths added by PowerShell profile.
        // Fall back to PowerShell Get-Command which honours its own $env:PATH.
        if (isWindows()) {
            try {
                const psOutput = execFileSync('powershell.exe', [
                    '-NoProfile', '-Command',
                    `(Get-Command ${name} -ErrorAction SilentlyContinue).Source`,
                ], {
                    stdio: ['pipe', 'pipe', 'pipe'],
                    timeout: 8000,
                    windowsHide: true,
                }).toString().trim();
                if (psOutput && existsSync(psOutput))
                    return psOutput;
            }
            catch { /* fallthrough */ }
        }
        return null;
    }
}
/**
 * Warm the executable path cache.  Call once at process startup:
 * - In foreground (interactive) mode the full user PATH is available, so
 *   `resolveViaWhich` will find tools in non-standard locations.
 * - In daemon mode the foreground process passes resolved paths via
 *   `AGENTLINK_CACHED_CLAUDE_PATH` / `AGENTLINK_CACHED_BRAIN_PATH` env
 *   vars; this function seeds the cache from those.
 */
export function warmExecPaths() {
    cachedClaudePath = process.env.AGENTLINK_CACHED_CLAUDE_PATH || null;
    cachedBrainPath = process.env.AGENTLINK_CACHED_BRAIN_PATH || null;
    if (!cachedClaudePath)
        cachedClaudePath = resolveViaWhich('claude');
    if (!cachedBrainPath)
        cachedBrainPath = resolveViaWhich('brain');
}
/**
 * Return env vars that should be spread into the daemon child's spawn env
 * so the cached paths cross the process boundary.
 */
export function getCachedPathEnvVars() {
    const vars = {};
    if (cachedClaudePath)
        vars.AGENTLINK_CACHED_CLAUDE_PATH = cachedClaudePath;
    if (cachedBrainPath)
        vars.AGENTLINK_CACHED_BRAIN_PATH = cachedBrainPath;
    return vars;
}
export function isWindows() {
    return platform() === 'win32';
}
function getEnhancedPath() {
    if (isWindows()) {
        const systemPaths = [
            'C:\\Windows\\system32',
            'C:\\Windows',
            'C:\\Windows\\System32\\Wbem',
        ];
        const currentPath = process.env.PATH || process.env.Path || '';
        const parts = currentPath.split(';').filter(Boolean);
        for (const sp of systemPaths) {
            if (!parts.some(p => p.toLowerCase() === sp.toLowerCase())) {
                parts.push(sp);
            }
        }
        return parts.join(';');
    }
    const unixPaths = [
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        join(homedir(), '.local', 'bin'),
        join(homedir(), '.npm-global', 'bin'),
    ];
    if (platform() === 'darwin')
        unixPaths.push('/opt/homebrew/bin');
    unixPaths.push(join(process.execPath, '..'));
    const currentPath = process.env.PATH || '';
    const parts = currentPath.split(':').filter(Boolean);
    for (const sp of unixPaths) {
        if (!parts.includes(sp))
            parts.push(sp);
    }
    return parts.join(':');
}
export function getDefaultClaudeCodePath() {
    if (process.env.CLAUDE_PATH)
        return process.env.CLAUDE_PATH;
    if (cachedClaudePath && existsSync(cachedClaudePath))
        return cachedClaudePath;
    if (!isWindows()) {
        const candidates = [
            '/usr/local/bin/claude',
            join(homedir(), '.local', 'bin', 'claude'),
            join(homedir(), '.npm-global', 'bin', 'claude'),
            join(process.execPath, '..', 'claude'),
        ];
        if (platform() === 'darwin')
            candidates.push('/opt/homebrew/bin/claude');
        for (const c of candidates) {
            if (existsSync(c))
                return c;
        }
    }
    try {
        const enhancedPath = getEnhancedPath();
        const cmd = isWindows() ? 'where claude' : 'which claude';
        const output = execSync(cmd, {
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 5000,
            env: { ...process.env, PATH: enhancedPath },
            windowsHide: true,
        }).toString().trim();
        const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
        if (isWindows() && lines.length > 1) {
            const preferred = lines.find(l => /\.(cmd|exe)$/i.test(l));
            if (preferred)
                return preferred;
        }
        if (lines[0])
            return lines[0];
    }
    catch { /* fallthrough */ }
    return 'claude';
}
export function getCleanEnv() {
    const env = { ...process.env };
    // Remove CLAUDECODE to allow spawning Claude CLI from within a Claude Code session
    delete env.CLAUDECODE;
    if (isWindows()) {
        if (!env.COMSPEC)
            env.COMSPEC = 'C:\\Windows\\system32\\cmd.exe';
        if (!env.SystemRoot)
            env.SystemRoot = 'C:\\Windows';
    }
    env.PATH = getEnhancedPath();
    return env;
}
/**
 * Resolve the claude executable into spawn-ready components.
 * On Windows npm installs, parses the .cmd wrapper to call node directly,
 * avoiding cmd.exe flash and PowerShell execution policy issues.
 */
export function resolveClaudeCommand() {
    const execPath = getDefaultClaudeCodePath();
    console.log(`[SDK] resolveClaudeCommand: execPath=${execPath}`);
    if (isWindows() && execPath.toLowerCase().endsWith('.cmd')) {
        try {
            const cmdContent = readFileSync(execPath, 'utf-8');
            // Try to extract the target from the .cmd wrapper.
            // npm-generated .cmd files reference a .js entry point via %dp0%\path.js
            const jsMatch = cmdContent.match(/%dp0%\\(.+?\.js)"/i) ||
                cmdContent.match(/%dp0%\\(.+?\.js)/i);
            if (jsMatch) {
                const cliJsPath = join(dirname(execPath), jsMatch[1]);
                if (existsSync(cliJsPath)) {
                    console.log(`[SDK] resolveClaudeCommand: .cmd -> .js: ${cliJsPath}`);
                    return { command: process.execPath, prefixArgs: [cliJsPath], spawnOpts: {} };
                }
                console.log(`[SDK] resolveClaudeCommand: .js target not found: ${cliJsPath}`);
            }
            // Newer installs may have .cmd wrapping a native .exe instead of .js.
            // Spawn the .exe directly so stdin piping works (the .ps1 fallback does
            // NOT forward stdin when $MyInvocation.ExpectingInput is $false).
            const exeMatch = cmdContent.match(/%dp0%\\(.+?\.exe)"/i) ||
                cmdContent.match(/%dp0%\\(.+?\.exe)/i);
            if (exeMatch) {
                const cliExePath = join(dirname(execPath), exeMatch[1]);
                if (existsSync(cliExePath)) {
                    console.log(`[SDK] resolveClaudeCommand: .cmd -> .exe: ${cliExePath}`);
                    return { command: cliExePath, prefixArgs: [], spawnOpts: {} };
                }
                console.log(`[SDK] resolveClaudeCommand: .exe target not found: ${cliExePath}`);
            }
            console.log(`[SDK] resolveClaudeCommand: no .js or .exe target found in .cmd`);
        }
        catch (err) {
            console.error(`[SDK] resolveClaudeCommand: failed to read .cmd: ${err.message}`);
        }
        const ps1Path = execPath.slice(0, -4) + '.ps1';
        if (existsSync(ps1Path)) {
            console.log(`[SDK] resolveClaudeCommand: falling back to .ps1: ${ps1Path} (stdin may not work)`);
            return {
                command: 'powershell.exe',
                prefixArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path],
                spawnOpts: {},
            };
        }
    }
    // windowsHide: true is set in claude.ts spawn() call, which prevents console
    // flash for the process and its children. Do NOT set detached: true here —
    // detached creates a new process group with its own console, and grandchild
    // processes (Claude's tool calls) inherit that console visibility, causing
    // repeated console window flashes on every operation.
    console.log(`[SDK] resolveClaudeCommand: using direct: ${execPath}`);
    return { command: execPath, prefixArgs: [], spawnOpts: {} };
}
/**
 * Resolve the brain executable into spawn-ready components.
 * Brain is installed at ~/.brain/bin/brain(.cmd) — daemon processes may not
 * have it on PATH, so we check well-known locations first.
 */
export function resolveBrainCommand() {
    if (process.env.BRAIN_PATH) {
        console.log(`[SDK] resolveBrainCommand: using BRAIN_PATH env var: ${process.env.BRAIN_PATH}`);
        return { command: process.env.BRAIN_PATH, prefixArgs: [], spawnOpts: { shell: true } };
    }
    // Warm cache — resolved at startup when PATH was complete
    if (cachedBrainPath && existsSync(cachedBrainPath)) {
        console.log(`[SDK] resolveBrainCommand: using cached path: ${cachedBrainPath}`);
        return { command: cachedBrainPath, prefixArgs: [], spawnOpts: { shell: true } };
    }
    // Well-known install location
    const brainHome = join(homedir(), '.brain', 'bin');
    const brainName = isWindows() ? 'brain.cmd' : 'brain';
    const brainPath = join(brainHome, brainName);
    if (existsSync(brainPath)) {
        console.log(`[SDK] resolveBrainCommand: found at well-known path: ${brainPath}`);
        return { command: brainPath, prefixArgs: [], spawnOpts: { shell: true } };
    }
    console.log(`[SDK] resolveBrainCommand: not found at ${brainPath}, trying where/which`);
    // Fallback: try to find via where/which with enhanced PATH
    try {
        const enhancedPath = getEnhancedPath();
        const cmd = isWindows() ? 'where brain' : 'which brain';
        const output = execSync(cmd, {
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 5000,
            env: { ...process.env, PATH: enhancedPath },
            windowsHide: true,
        }).toString().trim();
        const lines = output.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines[0]) {
            console.log(`[SDK] resolveBrainCommand: found via ${cmd}: ${lines[0]}`);
            return { command: lines[0], prefixArgs: [], spawnOpts: { shell: true } };
        }
    }
    catch { /* fallthrough */ }
    // Last resort: bare command, hope PATH has it
    console.error(`[SDK] resolveBrainCommand: brain not found in any known location, falling back to bare 'brain' command`);
    return { command: 'brain', prefixArgs: [], spawnOpts: { shell: true } };
}
/**
 * Pipe an AsyncIterable of messages into a child stdin as JSON lines.
 */
export async function streamToStdin(stream, stdin, abort) {
    for await (const message of stream) {
        if (abort?.aborted)
            break;
        try {
            stdin.write(JSON.stringify(message) + '\n');
        }
        catch {
            break; // stdin destroyed
        }
    }
    try {
        stdin.end();
    }
    catch { /* already closed */ }
}
//# sourceMappingURL=sdk.js.map