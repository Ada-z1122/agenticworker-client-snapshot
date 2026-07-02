import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn, execFileSync } from 'child_process';
import yaml from 'js-yaml';
const RECAP_INDEX_PATH = 'reports/meeting-recap/recap_index.yaml';
export async function listRecaps(brainHome) {
    const indexPath = path.join(brainHome, RECAP_INDEX_PATH);
    try {
        const content = fs.readFileSync(indexPath, 'utf-8');
        const parsed = yaml.load(content);
        if (!parsed)
            return [];
        // Support both bare array and { recaps: [...] } wrapper
        const entries = Array.isArray(parsed) ? parsed : parsed.recaps;
        if (!Array.isArray(entries))
            return [];
        return entries;
    }
    catch (err) {
        const code = err.code;
        if (code === 'ENOENT') {
            console.log(`[AgentLink] recap_index.yaml not found at ${indexPath}`);
            return [];
        }
        throw err;
    }
}
export async function getRecapDetail(brainHome, sidecarPath, recapPath) {
    if (sidecarPath) {
        const fullPath = path.isAbsolute(sidecarPath) ? sidecarPath : path.join(brainHome, sidecarPath);
        const content = fs.readFileSync(fullPath, 'utf-8');
        return JSON.parse(content);
    }
    // Fallback: read the markdown recap file
    if (recapPath) {
        const fullPath = path.isAbsolute(recapPath) ? recapPath : path.join(brainHome, recapPath);
        const content = fs.readFileSync(fullPath, 'utf-8');
        return { markdownContent: content };
    }
    throw new Error('Both sidecarPath and recapPath are null');
}
// ── Action Items CLI ──────────────────────────────────────────────────
const ACTION_ITEMS_CLI = path.join(process.env.BRAIN_CORE_DIR || path.join(os.homedir(), '.brain', 'BrainCore'), '.claude', 'skills', 'action-plan', 'scripts', 'action_items_cli.py');
function findPython() {
    if (process.env.PYTHON_PATH)
        return process.env.PYTHON_PATH;
    for (const cmd of ['python', 'python3', 'py']) {
        try {
            execFileSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
            return cmd;
        }
        catch { /* not found */ }
    }
    const winPath = path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe');
    if (fs.existsSync(winPath))
        return winPath;
    return 'python';
}
let _pythonCmd = null;
function getPython() {
    if (!_pythonCmd)
        _pythonCmd = findPython();
    return _pythonCmd;
}
export async function runActionItemsCli(args) {
    return new Promise((resolve, reject) => {
        const proc = spawn(getPython(), [ACTION_ITEMS_CLI, ...args], {
            env: { ...process.env },
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => { stdout += d; });
        proc.stderr.on('data', (d) => { stderr += d; });
        proc.on('error', (err) => { reject(err); });
        proc.on('close', (code) => {
            if (code !== 0) {
                reject(new Error(stderr || `CLI exited ${code}`));
                return;
            }
            try {
                resolve(JSON.parse(stdout));
            }
            catch {
                resolve(stdout);
            }
        });
    });
}
//# sourceMappingURL=recap.js.map