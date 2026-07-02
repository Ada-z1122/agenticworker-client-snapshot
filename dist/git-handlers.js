// ── Git handlers for repository status, diff viewing, and write operations ──
import { execFile } from 'child_process';
import { resolve, isAbsolute, normalize, sep, basename } from 'path';
import { unlink, stat, rm } from 'fs/promises';
// Resolve the requested git directory from a message's optional worktreePath.
// The async repo-root resolver validates requested worktrees against Git's own
// worktree list before using them for any filesystem operation.
export function resolveGitDir(msg, workDir) {
    if (!msg.worktreePath || typeof msg.worktreePath !== 'string')
        return workDir;
    return normalize(msg.worktreePath);
}
// Parse `git worktree list --porcelain` output
export function parseWorktreeListPorcelain(output, workDir, options = {}) {
    if (!output.trim())
        return [];
    const worktrees = [];
    const currentWorkDir = normalize(workDir);
    // Split into blocks separated by blank lines
    const blocks = output.split(/\r?\n\r?\n+/);
    for (const block of blocks) {
        const lines = block.trim().split(/\r?\n/);
        let path = null;
        let branch = null;
        for (const line of lines) {
            if (line.startsWith('worktree ')) {
                path = line.slice('worktree '.length).trim();
            }
            else if (line.startsWith('branch ')) {
                // e.g. "branch refs/heads/feature-auth"
                const ref = line.slice('branch '.length).trim();
                branch = ref.replace(/^refs\/heads\//, '');
            }
        }
        if (!path)
            continue;
        const normalizedPath = normalize(path);
        if (!options.includeCurrent && normalizedPath === currentWorkDir)
            continue;
        worktrees.push({
            path: normalizedPath,
            branch,
            name: basename(normalizedPath),
        });
    }
    return worktrees;
}
// Helper: execute a git command and return stdout
function gitExec(args, cwd, timeoutMs = 10000) {
    return new Promise((res, rej) => {
        execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 5 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
            if (err)
                rej(err);
            else
                res(stdout.trim());
        });
    });
}
// Resolve the git repository root directory for a given working directory.
// This ensures all git operations use repo-relative paths consistently,
// even when the agent's workDir is a subdirectory of the repo.
async function getRepoRoot(cwd) {
    const root = await gitExec(['rev-parse', '--show-toplevel'], cwd);
    return normalize(root);
}
async function resolveKnownWorktreeDir(msg, workDir) {
    if (!msg.worktreePath || typeof msg.worktreePath !== 'string')
        return workDir;
    const requested = normalize(msg.worktreePath);
    try {
        const output = await gitExec(['worktree', 'list', '--porcelain'], workDir);
        const knownWorktrees = parseWorktreeListPorcelain(output, workDir, { includeCurrent: true });
        if (knownWorktrees.some((wt) => wt.path === requested))
            return requested;
    }
    catch {
        // Fall back to the main workDir if Git cannot confirm the requested worktree.
    }
    return workDir;
}
// Resolve effective git directory to repo root. Falls back to effectiveDir on error.
export async function resolveToRepoRoot(msg, workDir) {
    const effectiveDir = await resolveKnownWorktreeDir(msg, workDir);
    try {
        return await getRepoRoot(effectiveDir);
    }
    catch {
        return effectiveDir;
    }
}
// Validate that a file path is relative and within workDir (security)
function validatePath(filePath, workDir) {
    if (!filePath || isAbsolute(filePath) || filePath.includes('..'))
        return null;
    const resolved = resolve(workDir, filePath);
    const normalizedWorkDir = normalize(workDir) + sep;
    const normalizedResolved = normalize(resolved);
    if (!normalizedResolved.startsWith(normalizedWorkDir) && normalizedResolved !== normalize(workDir))
        return null;
    return resolved;
}
// Parse git status --porcelain=v2 output into staged, modified, untracked arrays
function parsePorcelainV2(output) {
    const staged = [];
    const modified = [];
    const untracked = [];
    if (!output)
        return { staged, modified, untracked };
    for (const line of output.split('\n')) {
        if (line.startsWith('1 ')) {
            // Ordinary changed entry: 1 XY sub mH mI mW hH hI path
            const parts = line.split(' ');
            const xy = parts[1];
            const path = parts.slice(8).join(' ');
            const x = xy[0]; // staged status
            const y = xy[1]; // unstaged status
            if (x !== '.') {
                staged.push({ path, status: x });
            }
            if (y !== '.') {
                modified.push({ path, status: y });
            }
        }
        else if (line.startsWith('2 ')) {
            // Renamed/copied entry: 2 XY sub mH mI mW hH hI X_score path\toldPath
            const parts = line.split(' ');
            const xy = parts[1];
            const xScore = parts[8]; // e.g. R100 or C050
            const pathPart = parts.slice(9).join(' ');
            const [path, oldPath] = pathPart.split('\t');
            const x = xy[0];
            const y = xy[1];
            // Determine rename vs copy from the score prefix
            const rcStatus = xScore.startsWith('C') ? 'C' : 'R';
            if (x !== '.') {
                staged.push({ path, status: rcStatus, oldPath });
            }
            if (y !== '.') {
                modified.push({ path, status: y });
            }
        }
        else if (line.startsWith('? ')) {
            // Untracked file
            const path = line.slice(2);
            untracked.push({ path, status: '?' });
        }
    }
    return { staged, modified, untracked };
}
export async function handleGitWorktreeList(_msg, workDir, send) {
    try {
        const output = await gitExec(['worktree', 'list', '--porcelain'], workDir);
        const repoRoot = await getRepoRoot(workDir);
        const worktrees = parseWorktreeListPorcelain(output, repoRoot);
        send({ type: 'git_worktree_list_result', worktrees });
    }
    catch {
        send({ type: 'git_worktree_list_result', worktrees: [] });
    }
}
export async function handleGitStatus(_msg, workDir, send) {
    const repoRoot = await resolveToRepoRoot(_msg, workDir);
    // Check if we're in a git repo
    try {
        await gitExec(['rev-parse', '--is-inside-work-tree'], repoRoot);
    }
    catch {
        send({
            type: 'git_status_result',
            isRepo: false,
            branch: null,
            detachedHead: null,
            upstream: null,
            ahead: 0,
            behind: 0,
            staged: [],
            modified: [],
            untracked: [],
        });
        return;
    }
    try {
        const results = await Promise.allSettled([
            gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
            gitExec(['rev-parse', '--short', 'HEAD'], repoRoot),
            gitExec(['rev-parse', '--abbrev-ref', '@{upstream}'], repoRoot),
            gitExec(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], repoRoot),
            gitExec(['status', '--porcelain=v2'], repoRoot),
        ]);
        // Branch name — "HEAD" means detached
        const branchResult = results[0];
        const branchName = branchResult.status === 'fulfilled' ? branchResult.value : null;
        // Short hash for detached HEAD display
        const shortHashResult = results[1];
        const shortHash = shortHashResult.status === 'fulfilled' ? shortHashResult.value : null;
        const isDetached = branchName === 'HEAD';
        const branch = isDetached ? null : branchName;
        const detachedHead = isDetached ? shortHash : null;
        // Upstream — may fail if no tracking branch is configured
        const upstreamResult = results[2];
        const upstream = upstreamResult.status === 'fulfilled' ? upstreamResult.value : null;
        // Ahead/behind — may fail if no upstream
        let ahead = 0;
        let behind = 0;
        const countResult = results[3];
        if (countResult.status === 'fulfilled') {
            const parts = countResult.value.split('\t');
            ahead = parseInt(parts[0], 10) || 0;
            behind = parseInt(parts[1], 10) || 0;
        }
        // Parse porcelain v2 status output
        const statusResult = results[4];
        const statusOutput = statusResult.status === 'fulfilled' ? statusResult.value : '';
        const { staged, modified, untracked } = parsePorcelainV2(statusOutput);
        send({
            type: 'git_status_result',
            isRepo: true,
            branch,
            detachedHead,
            upstream,
            ahead,
            behind,
            staged,
            modified,
            untracked,
        });
    }
    catch (err) {
        send({
            type: 'git_status_result',
            isRepo: true,
            branch: null,
            detachedHead: null,
            upstream: null,
            ahead: 0,
            behind: 0,
            staged: [],
            modified: [],
            untracked: [],
            error: err.message,
        });
    }
}
export async function handleGitDiff(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const filePath = msg.filePath;
    const staged = msg.staged || false;
    const untracked = msg.untracked || false;
    // Validate path is relative and within effectiveDir
    if (!validatePath(filePath, effectiveDir)) {
        send({
            type: 'git_diff_result',
            filePath,
            staged,
            diff: '',
            binary: false,
            error: 'Invalid file path: must be relative and within the working directory.',
        });
        return;
    }
    try {
        let args;
        if (staged) {
            args = ['diff', '--cached', '--', filePath];
        }
        else if (untracked) {
            args = ['diff', '--no-index', '/dev/null', filePath];
        }
        else {
            args = ['diff', '--', filePath];
        }
        let stdout;
        try {
            stdout = await gitExec(args, effectiveDir);
        }
        catch (err) {
            const execErr = err;
            // git diff --no-index exits with code 1 when differences are found (expected)
            if (untracked && execErr.code === 1 && typeof execErr.stdout === 'string' && execErr.stdout.length > 0) {
                stdout = execErr.stdout.trim();
            }
            else {
                throw err;
            }
        }
        const binary = stdout.includes('Binary files');
        send({
            type: 'git_diff_result',
            filePath,
            staged,
            diff: stdout,
            binary,
        });
    }
    catch (err) {
        send({
            type: 'git_diff_result',
            filePath,
            staged,
            diff: '',
            binary: false,
            error: err.message,
        });
    }
}
// ── Write operations ──
export async function handleGitStage(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const files = msg.files;
    if (!Array.isArray(files) || files.length === 0) {
        send({ type: 'git_stage_result', success: false, error: 'No files specified.' });
        return;
    }
    for (const f of files) {
        if (!validatePath(f, effectiveDir)) {
            send({ type: 'git_stage_result', success: false, error: `Invalid file path: ${f}` });
            return;
        }
    }
    try {
        await gitExec(['add', '--', ...files], effectiveDir);
        send({ type: 'git_stage_result', success: true });
    }
    catch (err) {
        send({ type: 'git_stage_result', success: false, error: err.message });
    }
}
export async function handleGitUnstage(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const files = msg.files;
    if (!Array.isArray(files) || files.length === 0) {
        send({ type: 'git_unstage_result', success: false, error: 'No files specified.' });
        return;
    }
    for (const f of files) {
        if (!validatePath(f, effectiveDir)) {
            send({ type: 'git_unstage_result', success: false, error: `Invalid file path: ${f}` });
            return;
        }
    }
    try {
        await gitExec(['restore', '--staged', '--', ...files], effectiveDir);
        send({ type: 'git_unstage_result', success: true });
    }
    catch (err) {
        send({ type: 'git_unstage_result', success: false, error: err.message });
    }
}
export async function handleGitDiscard(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const files = msg.files;
    if (!Array.isArray(files) || files.length === 0) {
        send({ type: 'git_discard_result', success: false, error: 'No files specified.' });
        return;
    }
    for (const f of files) {
        if (!validatePath(f, effectiveDir)) {
            send({ type: 'git_discard_result', success: false, error: `Invalid file path: ${f}` });
            return;
        }
    }
    try {
        await gitExec(['checkout', '--', ...files], effectiveDir);
        send({ type: 'git_discard_result', success: true });
    }
    catch (err) {
        send({ type: 'git_discard_result', success: false, error: err.message });
    }
}
export async function handleGitCommit(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const commitMessage = msg.message;
    if (!commitMessage || typeof commitMessage !== 'string' || !commitMessage.trim()) {
        send({ type: 'git_commit_result', success: false, error: 'Commit message is required.' });
        return;
    }
    try {
        const stdout = await gitExec(['commit', '-m', commitMessage.trim()], effectiveDir, 30000);
        send({ type: 'git_commit_result', success: true, output: stdout });
    }
    catch (err) {
        send({ type: 'git_commit_result', success: false, error: err.message });
    }
}
// ── Stash operations ──
export async function handleGitStash(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const action = msg.action;
    try {
        switch (action) {
            case 'list': {
                const stdout = await gitExec(['stash', 'list', '--format=%gd|||%gs'], effectiveDir);
                const stashes = stdout.trim()
                    ? stdout.trim().split('\n').map(line => {
                        const [stashRef, ...rest] = line.split('|||');
                        const match = /^stash@\{(\d+)\}$/.exec(stashRef);
                        return { index: match ? parseInt(match[1], 10) : 0, message: rest.join('|||') };
                    })
                    : [];
                send({ type: 'git_stash_result', action, success: true, stashes });
                return;
            }
            case 'push': {
                const args = ['stash', 'push'];
                if (msg.message && typeof msg.message === 'string') {
                    args.push('-m', msg.message);
                }
                if (Array.isArray(msg.files) && msg.files.length > 0) {
                    args.push('--');
                    for (const f of msg.files) {
                        if (typeof f === 'string')
                            args.push(f);
                    }
                }
                const stdout = await gitExec(args, effectiveDir, 30000);
                send({ type: 'git_stash_result', action, success: true, output: stdout });
                return;
            }
            case 'pop': {
                const args = ['stash', 'pop'];
                if (msg.index != null)
                    args.push(`stash@{${msg.index}}`);
                const stdout = await gitExec(args, effectiveDir, 30000);
                send({ type: 'git_stash_result', action, success: true, output: stdout });
                return;
            }
            case 'apply': {
                const args = ['stash', 'apply'];
                if (msg.index != null)
                    args.push(`stash@{${msg.index}}`);
                const stdout = await gitExec(args, effectiveDir, 30000);
                send({ type: 'git_stash_result', action, success: true, output: stdout });
                return;
            }
            case 'drop': {
                const args = ['stash', 'drop'];
                if (msg.index != null)
                    args.push(`stash@{${msg.index}}`);
                const stdout = await gitExec(args, effectiveDir, 30000);
                send({ type: 'git_stash_result', action, success: true, output: stdout });
                return;
            }
            default:
                send({ type: 'git_stash_result', action, success: false, error: `Unknown stash action: ${action}` });
        }
    }
    catch (err) {
        send({ type: 'git_stash_result', action, success: false, error: err.message });
    }
}
export async function handleGitDeleteFile(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const files = msg.files;
    if (!Array.isArray(files) || files.length === 0) {
        send({ type: 'git_delete_file_result', success: false, error: 'No files specified.' });
        return;
    }
    for (const f of files) {
        if (!validatePath(f, effectiveDir)) {
            send({ type: 'git_delete_file_result', success: false, error: `Invalid file path: ${f}` });
            return;
        }
    }
    try {
        // Verify all files are untracked before deleting
        const untrackedOutput = await gitExec(['ls-files', '--others', '--exclude-standard', '--', ...files], effectiveDir);
        const untrackedFiles = untrackedOutput.split('\n').map(l => l.trim()).filter(Boolean);
        const untrackedSet = new Set(untrackedFiles);
        for (const f of files) {
            // For directories, git ls-files returns files underneath (e.g. "dir/file.txt"),
            // not the directory name itself. Check if any untracked file has this prefix.
            const isUntrackedDir = !untrackedSet.has(f) && untrackedFiles.some(u => u.startsWith(f + '/'));
            if (!untrackedSet.has(f) && !isUntrackedDir) {
                send({ type: 'git_delete_file_result', success: false, error: `File is tracked or staged: ${f}` });
                return;
            }
        }
        for (const f of files) {
            const fullPath = resolve(effectiveDir, f);
            const s = await stat(fullPath);
            if (s.isDirectory()) {
                await rm(fullPath, { recursive: true, force: true });
            }
            else {
                await unlink(fullPath);
            }
        }
        send({ type: 'git_delete_file_result', success: true });
    }
    catch (err) {
        send({ type: 'git_delete_file_result', success: false, error: err.message });
    }
}
// ── Pull / Push operations ──
export async function handleGitPull(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    const args = ['pull'];
    if (msg.rebase)
        args.push('--rebase');
    try {
        const stdout = await gitExec(args, effectiveDir, 60000);
        send({ type: 'git_pull_result', success: true, output: stdout });
    }
    catch (err) {
        send({ type: 'git_pull_result', success: false, error: err.message });
    }
}
export async function handleGitPush(msg, workDir, send) {
    const effectiveDir = await resolveToRepoRoot(msg, workDir);
    try {
        let args;
        if (msg.setUpstream) {
            // Get current branch name for --set-upstream
            const branch = await gitExec(['rev-parse', '--abbrev-ref', 'HEAD'], effectiveDir);
            args = ['push', '--set-upstream', 'origin', branch.trim()];
        }
        else {
            args = ['push'];
        }
        if (msg.force)
            args.push('--force-with-lease');
        const stdout = await gitExec(args, effectiveDir, 60000);
        send({ type: 'git_push_result', success: true, output: stdout });
    }
    catch (err) {
        send({ type: 'git_push_result', success: false, error: err.message });
    }
}
//# sourceMappingURL=git-handlers.js.map