import * as pty from 'node-pty';
import { readdirSync, chmodSync, existsSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
const BUFFER_SIZE = 100_000; // ~100KB ring buffer for reconnection
// Fix node-pty spawn-helper permissions on macOS/Linux.
// npm may strip execute permission from prebuild binaries during install,
// causing "posix_spawnp failed" when spawning a PTY.
let spawnHelperFixed = false;
function fixSpawnHelperPermissions() {
    if (spawnHelperFixed || process.platform === 'win32')
        return;
    spawnHelperFixed = true;
    try {
        // ESM has no require.resolve — use createRequire to locate node-pty
        const __filename = fileURLToPath(import.meta.url);
        const esmRequire = createRequire(__filename);
        const ptyDir = dirname(esmRequire.resolve('node-pty/package.json'));
        const prebuildsDir = join(ptyDir, 'prebuilds');
        if (!existsSync(prebuildsDir))
            return;
        for (const dir of readdirSync(prebuildsDir)) {
            const helper = join(prebuildsDir, dir, 'spawn-helper');
            if (existsSync(helper)) {
                const mode = statSync(helper).mode;
                if (!(mode & 0o111)) {
                    chmodSync(helper, mode | 0o755);
                }
            }
        }
    }
    catch {
        // Non-fatal: if this fails, the original error will surface on spawn
    }
}
export function createTerminalManager(send) {
    let ptyProcess = null;
    let outputBuffer = '';
    // Output coalescing: batch PTY chunks into fewer WS messages
    let outputPending = '';
    let outputFlushTimer = null;
    function open(cols, rows, workDir) {
        // Close existing session if any
        if (ptyProcess) {
            close();
        }
        // Always clear buffer on new open (previous PTY may have exited naturally)
        outputBuffer = '';
        const shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
        try {
            fixSpawnHelperPermissions();
            ptyProcess = pty.spawn(shell, [], {
                name: 'xterm-256color',
                cols: cols || 80,
                rows: rows || 24,
                cwd: workDir,
                env: { ...process.env, AGENTLINK_PID: String(process.pid) },
            });
            ptyProcess.onData((data) => {
                outputBuffer += data;
                if (outputBuffer.length > BUFFER_SIZE) {
                    outputBuffer = outputBuffer.slice(-BUFFER_SIZE);
                }
                // Coalesce output: batch small chunks into one WS message per 8ms window
                outputPending += data;
                if (!outputFlushTimer) {
                    outputFlushTimer = setTimeout(() => {
                        send({ type: 'terminal_output', data: outputPending });
                        outputPending = '';
                        outputFlushTimer = null;
                    }, 8);
                }
            });
            ptyProcess.onExit(({ exitCode }) => {
                console.log(`[Terminal] PTY exited with code ${exitCode}`);
                ptyProcess = null;
                send({ type: 'terminal_closed', exitCode });
            });
            send({ type: 'terminal_opened', shell });
        }
        catch (err) {
            send({ type: 'error', message: `Failed to open terminal: ${err.message}` });
        }
    }
    function write(data) {
        ptyProcess?.write(data);
    }
    function resize(cols, rows) {
        ptyProcess?.resize(cols, rows);
    }
    function close() {
        if (outputFlushTimer) {
            clearTimeout(outputFlushTimer);
            if (outputPending)
                send({ type: 'terminal_output', data: outputPending });
            outputFlushTimer = null;
            outputPending = '';
        }
        if (ptyProcess) {
            ptyProcess.kill();
            ptyProcess = null;
        }
        outputBuffer = '';
    }
    function reconnect(cols, rows) {
        if (ptyProcess) {
            ptyProcess.resize(cols, rows);
            send({ type: 'terminal_sync', data: outputBuffer, alive: true });
        }
        else {
            send({ type: 'terminal_sync', data: '', alive: false });
        }
    }
    function cleanup() {
        close();
    }
    return { open, write, resize, close, reconnect, cleanup };
}
//# sourceMappingURL=terminal.js.map