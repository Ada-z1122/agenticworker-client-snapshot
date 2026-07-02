#!/usr/bin/env node
import { Command } from 'commander';
import { resolveConfig, loadConfig, saveConfig, getConfigPath, loadRuntimeState, saveRuntimeState, clearRuntimeState, clearRuntimePid, getLogDir, getLogDate, cleanOldLogs, killProcess, isProcessAlive, writePidFile, } from './config.js';
import { serviceInstall, serviceUninstall, isServiceInstalled } from './service.js';
import { acquireEntraToken } from './entra.js';
import { assertKnownBackendType, BackendNotImplementedError } from './backends/index.js';
import { warmExecPaths, getCachedPathEnvVars } from './sdk.js';
import { spawn, execSync } from 'child_process';
import { openSync, existsSync, readFileSync, statSync, createReadStream, readdirSync, readSync, closeSync } from 'fs';
import { watchFile, unwatchFile } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const qrcode = require('qrcode-terminal');
/** Highlight a URL with bold + underline ANSI codes if stdout supports color. */
function highlightUrl(url) {
    if (!process.stdout.isTTY)
        return url;
    return `\x1b[1;4;36m${url}\x1b[0m`;
}
/**
 * Print a suggestion to install the auto-start service. Uses a distinct color
 * (bold cyan) so it stands out from the rest of the start/upgrade output.
 */
function printServiceInstallTip() {
    const isService = process.env.AGENTLINK_SERVICE === '1';
    if (isService)
        return;
    const tip = '  Tip: run "agentlink-client service install" to auto-start on boot';
    if (process.stdout.isTTY) {
        console.log(`\x1b[1;36m${tip}\x1b[0m`);
    }
    else {
        console.log(tip);
    }
}
/** Compare two semver strings (major.minor.patch). Returns true if `latest` > `current`. */
function isNewerVersion(current, latest) {
    const [curMajor, curMinor, curPatch] = current.split('.').map(Number);
    const [latMajor, latMinor, latPatch] = latest.split('.').map(Number);
    if (latMajor !== curMajor)
        return latMajor > curMajor;
    if (latMinor !== curMinor)
        return latMinor > curMinor;
    return latPatch > curPatch;
}
const program = new Command();
program
    .name('agentlink-client')
    .description('Local agent that proxies a working directory to a cloud web interface')
    .version(pkg.version);
program
    .command('start')
    .description('Start the local agent and connect to cloud relay')
    .option('-d, --dir <path>', 'Working directory')
    .option('-s, --server <url>', 'Relay server URL')
    .option('-n, --name <name>', 'Agent name')
    .option('-D, --daemon', 'Run agent in the background as a daemon')
    .option('-p, --password <password>', 'Session password (clients must authenticate)')
    .option('--ephemeral', 'Skip writing runtime state (for running alongside a daemon)')
    .option('--pid-file <path>', 'Write PID and session URL to a file (for test harness)')
    .option('--entra', 'Entra ID login')
    .option('--msentra', 'Internal Entra ID login')
    .option('--entra-client-id <id>', 'Override Entra client ID')
    .option('--entra-tenant-id <id>', 'Override Entra tenant ID')
    .option('--agent <type>', 'Coding agent backend (claude). Stage 1 only supports claude.')
    .action(async (options, cmd) => {
    // Warm-resolve CLI executable paths while interactive PATH is complete.
    // Cached paths are passed to daemon child via env vars (getCachedPathEnvVars).
    warmExecPaths();
    // Validate --agent early when explicitly provided; defer codex / unknown
    // checks until after resolveConfig so a config-file value is also caught.
    const agentSource = cmd.getOptionValueSource?.('agent') ?? '';
    const agentFromCli = agentSource === 'cli' && !!options.agent;
    if (agentFromCli) {
        try {
            assertKnownBackendType(options.agent);
        }
        catch (e) {
            console.error(e.message);
            process.exit(1);
        }
    }
    // Only persist config values the user explicitly passed on the CLI.
    // Don't touch existing config.json values when flags are omitted —
    // otherwise upgrade/service restarts would lose password.
    const configUpdates = {};
    if (options.password) {
        configUpdates.password = options.password;
    }
    if (options.entra) {
        configUpdates.entra = true;
    }
    if (options.msentra) {
        options.entra = true;
        options.msInternal = true;
        configUpdates.msentra = true;
        configUpdates.entra = true;
        configUpdates.msInternal = true;
    }
    if (options.entraClientId) {
        configUpdates.entraClientId = options.entraClientId;
    }
    if (options.entraTenantId) {
        configUpdates.entraTenantId = options.entraTenantId;
    }
    // Persist --agent only when explicitly provided on the CLI (commander's
    // option source distinguishes 'cli' from 'default').
    if (agentFromCli) {
        configUpdates.agent = options.agent;
    }
    if (Object.keys(configUpdates).length > 0 && !options.ephemeral) {
        saveConfig(configUpdates);
    }
    const config = resolveConfig(options, !!options.ephemeral);
    // Validate the resolved agent value (covers both CLI and config-file paths).
    try {
        assertKnownBackendType(config.agent ?? 'claude');
    }
    catch (e) {
        console.error(e.message);
        process.exit(1);
    }
    if (config.agent === 'codex') {
        console.error(new BackendNotImplementedError('codex').message);
        process.exit(1);
    }
    // Acquire Entra token in foreground (before any daemon spawn) so
    // interactive browser flow can happen before detaching.
    let entraIdToken;
    if (config.entra) {
        try {
            const token = await acquireEntraToken(true);
            entraIdToken = token.idToken;
        }
        catch (err) {
            console.error(`[Entra] ${err.message}`);
            process.exit(1);
        }
    }
    if (options.daemon) {
        const isEphemeral = !!options.ephemeral;
        // Check if agent is already running (skip for ephemeral — no shared state)
        if (!isEphemeral) {
            const existing = loadRuntimeState();
            if (existing?.pid) {
                let alive = false;
                try {
                    process.kill(existing.pid, 0);
                    alive = true;
                }
                catch { }
                if (alive) {
                    console.log(`Agent is already running (PID ${existing.pid}).`);
                    console.log(`  URL: ${highlightUrl(existing.sessionUrl)}`);
                    console.log('Use "agentlink-client stop" to stop it first.');
                    process.exit(1);
                }
                // Stale state — leave it so the new process can restore sessionId
            }
        }
        else if (options.pidFile) {
            // Ephemeral mode: no shared runtime state, but if a pid-file is
            // specified we can use it to find and kill the previous instance.
            try {
                const pidFilePath = resolve(options.pidFile);
                if (existsSync(pidFilePath)) {
                    const prev = JSON.parse(readFileSync(pidFilePath, 'utf-8'));
                    if (prev.pid) {
                        let alive = false;
                        try {
                            process.kill(prev.pid, 0);
                            alive = true;
                        }
                        catch { }
                        if (alive) {
                            console.log(`Stopping previous ephemeral agent (PID ${prev.pid})...`);
                            killProcess(prev.pid);
                        }
                    }
                }
            }
            catch { /* best-effort */ }
        }
        // Spawn detached child process running daemon.js
        const __filename = fileURLToPath(import.meta.url);
        const daemonScript = resolve(dirname(__filename), 'daemon.js');
        const logDir = getLogDir();
        const dateTag = getLogDate();
        const logFile = join(logDir, `agent-${dateTag}.log`);
        const errFile = join(logDir, `agent-${dateTag}.err`);
        // Clean up log files older than 7 days
        cleanOldLogs(7);
        // Record log size BEFORE spawning so we only read post-spawn content
        const startOffset = existsSync(logFile) ? statSync(logFile).size : 0;
        // Guard: if the working directory doesn't exist, fall back to home dir
        // to prevent ENOENT crash when spawning the daemon.
        if (!existsSync(config.dir)) {
            const fallback = process.env.HOME || process.env.USERPROFILE || process.cwd();
            console.warn(`Working directory does not exist: ${config.dir}`);
            console.warn(`Falling back to: ${fallback}`);
            config.dir = fallback;
        }
        const out = openSync(logFile, 'a');
        const err = openSync(errFile, 'a');
        // Pass ephemeral flag through config JSON so daemon.ts sets AGENTLINK_NO_STATE
        const daemonConfig = isEphemeral ? { ...config, ephemeral: true } : config;
        const spawnEnv = isEphemeral
            ? { ...process.env, AGENTLINK_NO_STATE: '1' }
            : { ...process.env };
        // Pass Entra ID token to daemon via env var (avoids putting JWT in command line args)
        if (entraIdToken) {
            spawnEnv.AGENTLINK_ENTRA_TOKEN = entraIdToken;
        }
        // Pass warm-cached executable paths so daemon finds claude/brain even with stripped PATH
        Object.assign(spawnEnv, getCachedPathEnvVars());
        const child = spawn(process.execPath, ['--max-old-space-size=4096', daemonScript, JSON.stringify(daemonConfig)], {
            detached: true,
            stdio: ['ignore', out, err],
            cwd: config.dir,
            env: spawnEnv,
            windowsHide: true,
        });
        child.unref();
        if (isEphemeral) {
            // Ephemeral daemon: poll log file for "Session URL:" line.
            // startOffset was captured before spawn to avoid race conditions.
            const maxWait = 10000;
            const interval = 300;
            let waited = 0;
            let sessionUrl = null;
            while (waited < maxWait) {
                await new Promise(r => setTimeout(r, interval));
                waited += interval;
                try {
                    const size = statSync(logFile).size;
                    if (size <= startOffset)
                        continue;
                    const fd = openSync(logFile, 'r');
                    try {
                        const buf = Buffer.alloc(size - startOffset);
                        readSync(fd, buf, 0, buf.length, startOffset);
                        const newContent = buf.toString('utf-8');
                        const match = newContent.match(/Session URL:\s+(\S+)/);
                        if (match) {
                            // Strip ANSI escape codes from the URL
                            sessionUrl = match[1].replace(/\x1b\[[0-9;]*m/g, '');
                            break;
                        }
                    }
                    finally {
                        closeSync(fd);
                    }
                }
                catch { }
            }
            if (sessionUrl) {
                console.log(`  URL: ${highlightUrl(sessionUrl)}`);
                qrcode.generate(sessionUrl, { small: true }, (code) => {
                    process.stdout.write(code + '\n');
                });
                if (!isServiceInstalled())
                    printServiceInstallTip();
                if (options.pidFile) {
                    writePidFile(resolve(options.pidFile), { pid: child.pid, sessionUrl, password: config.password });
                }
            }
            else {
                console.error('Agent may have failed to start. Check logs:');
                console.error(`  ${errFile}`);
                // Still write pid-file with PID so caller can clean up
                if (options.pidFile) {
                    writePidFile(resolve(options.pidFile), { pid: child.pid, password: config.password });
                }
                process.exit(1);
            }
        }
        else {
            // Non-ephemeral daemon: poll runtime state file (original logic)
            // Capture the pre-spawn startedAt so we don't read a stale agent.json
            // (e.g. one that `upgrade` rewrote with the previous version's URL to
            // preserve sessionId for the new daemon to restore).
            const preSpawnStartedAt = loadRuntimeState()?.startedAt;
            const maxWait = 5000;
            const interval = 300;
            let waited = 0;
            let state = null;
            while (waited < maxWait) {
                await new Promise(r => setTimeout(r, interval));
                waited += interval;
                state = loadRuntimeState();
                if (state && state.pid && state.pid !== process.pid && state.startedAt !== preSpawnStartedAt)
                    break;
            }
            if (state && state.pid && state.pid !== process.pid) {
                console.log(`  URL: ${highlightUrl(state.sessionUrl)}`);
                qrcode.generate(state.sessionUrl, { small: true }, (code) => {
                    process.stdout.write(code + '\n');
                });
                if (!isServiceInstalled())
                    printServiceInstallTip();
                if (options.pidFile) {
                    writePidFile(resolve(options.pidFile), { pid: state.pid, sessionUrl: state.sessionUrl, password: config.password });
                }
            }
            else {
                console.error('Agent may have failed to start. Check logs:');
                console.error(`  ${errFile}`);
                process.exit(1);
            }
        }
        return;
    }
    // Foreground mode (default)
    // Kill any existing daemon so we don't orphan a running agent process
    // that stays connected to the server with its old session URL.
    if (!options.ephemeral) {
        const existing = loadRuntimeState();
        if (existing?.pid) {
            let alive = false;
            try {
                process.kill(existing.pid, 0);
                alive = true;
            }
            catch { }
            if (alive) {
                console.log(`Stopping existing agent (PID ${existing.pid})...`);
                const stopped = killProcess(existing.pid);
                if (stopped) {
                    clearRuntimeState();
                }
                else {
                    console.warn(`Warning: could not stop existing agent (PID ${existing.pid}).`);
                }
            }
        }
    }
    if (options.ephemeral)
        process.env.AGENTLINK_NO_STATE = '1';
    // Set Entra token on the connection module before start()
    if (entraIdToken) {
        const { setEntraToken } = await import('./connection.js');
        const { parseIdTokenClaims } = await import('./entra.js');
        const claims = parseIdTokenClaims(entraIdToken);
        setEntraToken({ idToken: entraIdToken, email: claims.email, oid: claims.oid });
    }
    const { start } = await import('./index.js');
    await start(config, false, options.pidFile ? resolve(options.pidFile) : undefined);
});
program
    .command('entra-login')
    .description('Authenticate with Microsoft Entra ID (opens browser)')
    .action(async () => {
    try {
        const token = await acquireEntraToken(true);
        console.log(`\nToken cached. Expires at next Entra refresh cycle.`);
        console.log(`Authenticated as: ${token.email}`);
    }
    catch (err) {
        console.error(`[Entra] ${err.message}`);
        process.exit(1);
    }
});
program
    .command('stop')
    .description('Stop the running agent')
    .option('--reset', 'Also clear saved session (next start will get a new URL)')
    .action(async (options) => {
    const state = loadRuntimeState();
    if (!state) {
        console.log('Agent is not running (no runtime state found).');
        return;
    }
    const clearFn = options.reset ? clearRuntimeState : clearRuntimePid;
    if (!state.pid || !isProcessAlive(state.pid)) {
        console.log('Agent is not running (process already exited).');
        clearFn();
        return;
    }
    console.log(`Stopping agent (PID ${state.pid})...`);
    if (!killProcess(state.pid)) {
        console.error('Failed to stop agent.');
        process.exit(1);
    }
    // Wait for the process to exit
    const maxWait = 5000;
    const interval = 200;
    let waited = 0;
    while (waited < maxWait) {
        await new Promise(r => setTimeout(r, interval));
        waited += interval;
        if (!isProcessAlive(state.pid)) {
            clearFn();
            console.log('Agent stopped.');
            return;
        }
    }
    clearFn();
    console.log('Agent stopped.');
});
program
    .command('status')
    .description('Show current agent status')
    .action(async () => {
    // Agent status
    const agentState = loadRuntimeState();
    if (!agentState) {
        console.log('Agent:  not running');
    }
    else if (!agentState.pid || !isProcessAlive(agentState.pid)) {
        console.log('Agent:  not running (stale state)');
        clearRuntimePid();
    }
    else {
        const config = loadConfig();
        console.log('Agent:  running');
        console.log(`  Version:    ${pkg.version}`);
        console.log(`  PID:        ${agentState.pid}`);
        console.log(`  Name:       ${agentState.name}`);
        console.log(`  Directory:  ${agentState.dir}`);
        console.log(`  Server:     ${agentState.server}`);
        console.log(`  Session:    ${agentState.sessionId}`);
        console.log(`  URL:        ${highlightUrl(agentState.sessionUrl)}`);
        console.log(`  Started:    ${agentState.startedAt}`);
        const startTime = new Date(agentState.startedAt).getTime();
        if (!isNaN(startTime)) {
            const elapsed = Date.now() - startTime;
            const days = Math.floor(elapsed / 86400000);
            const hours = Math.floor((elapsed % 86400000) / 3600000);
            const mins = Math.floor((elapsed % 3600000) / 60000);
            const parts = [];
            if (days > 0)
                parts.push(`${days}d`);
            if (hours > 0)
                parts.push(`${hours}h`);
            parts.push(`${mins}m`);
            console.log(`  Uptime:     ${parts.join(' ')}`);
        }
        console.log(`  Password:   ${config.password ? '****' : '(not set)'}`);
        qrcode.generate(agentState.sessionUrl, { small: true }, (code) => {
            process.stdout.write(code + '\n');
        });
    }
});
const configCmd = program
    .command('config')
    .description('View or update configuration');
configCmd
    .command('list')
    .description('Show all configuration')
    .action(() => {
    const config = loadConfig();
    const path = getConfigPath();
    console.log(`Config file: ${path}\n`);
    if (Object.keys(config).length === 0) {
        console.log('(no configuration set, using defaults)');
    }
    else {
        for (const [key, value] of Object.entries(config)) {
            console.log(`  ${key} = ${value}`);
        }
    }
});
configCmd
    .command('set <key> <value>')
    .description('Set a configuration value (server, dir, name)')
    .action((key, value) => {
    const validKeys = ['server', 'dir', 'name', 'password', 'entra', 'entraClientId', 'entraTenantId', 'agent'];
    if (!validKeys.includes(key)) {
        console.error(`Invalid key "${key}". Valid keys: ${validKeys.join(', ')}`);
        process.exit(1);
    }
    if (key === 'agent') {
        try {
            assertKnownBackendType(value);
        }
        catch (e) {
            console.error(e.message);
            process.exit(1);
        }
        // Same Stage 1 guard as `start` / `service install`: codex is a known
        // backend type but not yet implemented, so don't let it be persisted.
        if (value === 'codex') {
            console.error(new BackendNotImplementedError('codex').message);
            process.exit(1);
        }
    }
    // Coerce boolean keys so they're stored as true/false, not "true"/"false"
    const boolKeys = ['entra'];
    let parsed = value;
    if (boolKeys.includes(key)) {
        parsed = value === 'true' || value === '1';
    }
    saveConfig({ [key]: parsed });
    console.log(`Set ${key} = ${value}`);
});
configCmd
    .command('get <key>')
    .description('Get a configuration value')
    .action((key) => {
    const config = loadConfig();
    const value = config[key];
    if (value !== undefined) {
        console.log(value);
    }
    else {
        console.log(`(not set)`);
    }
});
// Default: show config list if no subcommand
configCmd.action(() => {
    configCmd.commands.find(c => c.name() === 'list')?.parse([], { from: 'user' });
});
// ── Service management ──
const serviceCmd = program
    .command('service')
    .description('Manage auto-start service');
serviceCmd
    .command('install')
    .description('Register agent as an auto-start service and start it now')
    .option('-d, --dir <path>', 'Working directory')
    .option('-s, --server <url>', 'Relay server URL')
    .option('-n, --name <name>', 'Agent name')
    .action((options) => {
    const config = resolveConfig(options);
    // Mirror `start` validation so we don't install a service that will
    // immediately fail because of a bad / unsupported backend in config.
    try {
        assertKnownBackendType(config.agent ?? 'claude');
    }
    catch (e) {
        console.error(e.message);
        process.exit(1);
    }
    if (config.agent === 'codex') {
        console.error(new BackendNotImplementedError('codex').message);
        process.exit(1);
    }
    serviceInstall(config);
});
serviceCmd
    .command('uninstall')
    .description('Remove auto-start service and stop the agent')
    .action(() => {
    serviceUninstall();
});
serviceCmd.action(() => {
    serviceCmd.help();
});
// ── Log ──
program
    .command('log')
    .description('Show daemon log output')
    .option('-f, --follow', 'Follow log output in real-time (like tail -f)')
    .option('-n, --lines <count>', 'Number of lines to show', '100')
    .option('--err', 'Show only stderr log')
    .action((options) => {
    const logDir = getLogDir();
    const lines = parseInt(options.lines, 10) || 100;
    // Find the most recent dated log file, falling back to legacy name
    function findLatestLog(ext) {
        const prefix = 'agent-';
        const suffix = `.${ext}`;
        try {
            const dated = readdirSync(logDir)
                .filter(f => f.startsWith(prefix) && f.endsWith(suffix))
                .sort()
                .reverse();
            if (dated.length > 0)
                return join(logDir, dated[0]);
        }
        catch { }
        // Fallback to legacy non-dated file
        return join(logDir, `agent.${ext}`);
    }
    const logFile = findLatestLog('log');
    const errFile = findLatestLog('err');
    function tailLines(filePath, n) {
        if (!existsSync(filePath))
            return '';
        const content = readFileSync(filePath, 'utf-8');
        const allLines = content.split('\n');
        // Remove trailing empty line from final newline
        if (allLines.length > 0 && allLines[allLines.length - 1] === '')
            allLines.pop();
        return allLines.slice(-n).join('\n');
    }
    if (!options.err) {
        const out = tailLines(logFile, lines);
        if (out)
            process.stdout.write(out + '\n');
    }
    const errOut = tailLines(errFile, lines);
    if (errOut) {
        if (!options.err)
            process.stderr.write('\n--- stderr ---\n');
        process.stderr.write(errOut + '\n');
    }
    if (!options.follow) {
        if (!options.err && !existsSync(logFile) && !existsSync(errFile)) {
            console.log('No log files found. Is the agent running in daemon mode?');
        }
        return;
    }
    // Follow mode: watch files for changes and print new content
    const watchers = [];
    function followFile(filePath, output) {
        if (!existsSync(filePath))
            return;
        let pos = statSync(filePath).size;
        watchers.push(filePath);
        watchFile(filePath, { interval: 300 }, (curr) => {
            if (curr.size > pos) {
                const stream = createReadStream(filePath, { start: pos, end: curr.size - 1, encoding: 'utf-8' });
                stream.pipe(output, { end: false });
                pos = curr.size;
            }
            else if (curr.size < pos) {
                // File was truncated (log rotation)
                pos = 0;
            }
        });
    }
    if (!options.err)
        followFile(logFile, process.stdout);
    followFile(errFile, process.stderr);
    // Keep process alive, clean up on exit
    process.on('SIGINT', () => {
        for (const f of watchers)
            unwatchFile(f);
        process.exit(0);
    });
});
// ── Upgrade ──
program
    .command('upgrade')
    .description('Upgrade to the latest version from npm')
    .option('--dogfood', 'Install from beta tag instead of latest (for internal testing)')
    .action(async (options) => {
    if (process.env.AGENTLINK_PID) {
        console.error('ERROR: Cannot upgrade from within the AgentLink web terminal.');
        console.error('The upgrade process needs to stop and restart the agent, but this');
        console.error('terminal is a child process of the agent — killing it kills this shell too.');
        console.error('');
        console.error('Please run this command from a separate terminal (e.g. Windows Terminal, SSH).');
        process.exit(1);
    }
    const currentVersion = pkg.version;
    const tag = options.dogfood ? 'beta' : 'latest';
    console.log(`Current version: ${currentVersion}${options.dogfood ? ' (dogfood mode — using beta tag)' : ''}`);
    // Check target version on npm
    let targetVersion;
    try {
        targetVersion = execSync(`npm view @agent-link/agent version --tag ${tag}`, { encoding: 'utf-8' }).trim();
    }
    catch {
        console.error(`Failed to check ${tag} version. Make sure npm is available.`);
        process.exit(1);
    }
    if (targetVersion === currentVersion) {
        console.log(`Already up to date (v${currentVersion}).`);
        return;
    }
    if (!isNewerVersion(currentVersion, targetVersion)) {
        console.log(`Already on a newer version (v${currentVersion} > v${targetVersion}). Skipping.`);
        return;
    }
    console.log(`New version available: ${targetVersion}${options.dogfood ? ' (beta)' : ''}`);
    // Check if daemon is running before upgrade
    const wasRunning = loadRuntimeState();
    const daemonAlive = wasRunning?.pid && isProcessAlive(wasRunning.pid);
    // On Windows, the running agent holds a lock on node-pty's conpty.node,
    // which causes npm cleanup warnings (EPERM) during install. Stop the
    // daemon BEFORE installing so the file lock is released.
    let savedState = null;
    let savedConfig = null;
    if (daemonAlive) {
        // Save runtime state BEFORE killing — on macOS/Linux the old process
        // receives SIGTERM, runs its shutdown handler, and deletes agent.json.
        // We rewrite it after the process exits so the new daemon can restore
        // the sessionId and preserve the session URL across upgrades.
        savedState = { ...wasRunning };
        // Save config now while the old version is still current
        savedConfig = loadConfig();
        console.log(`Stopping agent (PID ${wasRunning.pid})...`);
        killProcess(wasRunning.pid);
        for (let i = 0; i < 25; i++) {
            await new Promise(r => setTimeout(r, 200));
            if (!isProcessAlive(wasRunning.pid))
                break;
        }
        console.log('Agent stopped.');
        // Rewrite agent.json so the new process can restore sessionId
        saveRuntimeState(savedState);
    }
    // Install new version (daemon already stopped, no file locks)
    console.log(`Installing @agent-link/agent@${targetVersion}...`);
    try {
        execSync(`npm install -g @agent-link/agent@${targetVersion}`, { stdio: 'inherit' });
    }
    catch {
        console.error('Failed to install. You may need to run with elevated permissions.');
        // If we stopped the daemon, try to restart the old version with same args
        if (savedState && savedConfig) {
            console.error('Attempting to restart previous version...');
            const fallbackDir = existsSync(savedState.dir)
                ? savedState.dir
                : (process.env.HOME || process.env.USERPROFILE || process.cwd());
            const fallbackArgs = ['start', '--daemon', '--dir', fallbackDir];
            if (savedConfig.password)
                fallbackArgs.push('--password', savedConfig.password);
            if (savedConfig.msentra)
                fallbackArgs.push('--msentra');
            else if (savedConfig.entra)
                fallbackArgs.push('--entra');
            try {
                execSync(['agentlink-client', ...fallbackArgs].map(a => `"${a}"`).join(' '), { stdio: 'inherit', windowsHide: true });
            }
            catch { /* best effort */ }
        }
        process.exit(1);
    }
    console.log(`Upgraded: v${currentVersion} → v${targetVersion}`);
    // Restart daemon if it was running
    if (savedState) {
        console.log('Restarting agent...');
        // Guard: if saved working directory no longer exists, fall back
        const restartDir = existsSync(savedState.dir)
            ? savedState.dir
            : (process.env.HOME || process.env.USERPROFILE || process.cwd());
        if (restartDir !== savedState.dir) {
            console.warn(`Saved working directory does not exist: ${savedState.dir}`);
            console.warn(`Falling back to: ${restartDir}`);
        }
        const restartArgs = ['start', '--daemon', '--dir', restartDir];
        if (savedConfig.password)
            restartArgs.push('--password', savedConfig.password);
        if (savedConfig.msentra)
            restartArgs.push('--msentra');
        else if (savedConfig.entra)
            restartArgs.push('--entra');
        try {
            execSync(['agentlink-client', ...restartArgs].map(a => `"${a}"`).join(' '), { stdio: 'inherit', windowsHide: true });
        }
        catch {
            console.error('Failed to restart agent. Start manually with: agentlink-client start --daemon');
        }
        // After restart, compare new session URL fragment to the old one.
        // If the encryption key changed (or was newly added), warn loudly —
        // any old QR code / saved link the user has will no longer connect.
        try {
            const oldFragment = (savedState.sessionUrl.match(/#.*$/) || [''])[0];
            const newState = loadRuntimeState();
            const newFragment = newState?.sessionUrl ? (newState.sessionUrl.match(/#.*$/) || [''])[0] : '';
            if (newFragment && newFragment !== oldFragment) {
                const yellow = process.stdout.isTTY ? '\x1b[1;33m' : '';
                const reset = process.stdout.isTTY ? '\x1b[0m' : '';
                console.log('');
                console.log(`${yellow}┌─────────────────────────────────────────────────────────────────┐${reset}`);
                console.log(`${yellow}│  ⚠  Your session URL changed (E2E encryption key in fragment).  │${reset}`);
                console.log(`${yellow}│     Old links / QR codes will no longer connect.                │${reset}`);
                console.log(`${yellow}│     Use the new URL above to reconnect from your devices.       │${reset}`);
                console.log(`${yellow}└─────────────────────────────────────────────────────────────────┘${reset}`);
                console.log('');
            }
        }
        catch { /* best-effort warning */ }
    }
    if (!isServiceInstalled())
        printServiceInstallTip();
});
program.parse();
//# sourceMappingURL=cli.js.map