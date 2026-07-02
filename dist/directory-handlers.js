// ── Filesystem handlers for directory listing, file reading, workdir changes ──
import os from 'os';
import { existsSync } from 'fs';
import { readFile, readdir, stat, writeFile, mkdir, rm } from 'fs/promises';
import { resolve, isAbsolute, basename, extname } from 'path';
import { loadRuntimeState, saveRuntimeState, saveConfig } from './config.js';
import { readFileForPreview, TEXT_EXTENSIONS, TEXT_FILENAMES } from './file-readers.js';
/**
 * Expand a leading `~` to the user's home directory.
 * Returns the input unchanged if it does not start with `~`.
 */
function expandTilde(p) {
    if (!p)
        return p;
    if (p === '~')
        return os.homedir();
    if (p.startsWith('~/') || p.startsWith('~\\')) {
        return resolve(os.homedir(), p.slice(2));
    }
    return p;
}
export async function handleListDirectory(msg, workDir, send) {
    const dirPath = expandTilde(msg.dirPath || '');
    const source = msg.source;
    try {
        // Empty path: list drives (Windows) or root (Unix)
        if (!dirPath) {
            if (os.platform() === 'win32') {
                const drives = [];
                for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
                    const drivePath = letter + ':\\';
                    if (existsSync(drivePath)) {
                        drives.push({ name: letter + ':', type: 'directory' });
                    }
                }
                send({ type: 'directory_listing', dirPath: '', entries: drives, source });
                return;
            }
            // Unix: list root
            const entries = await listDirectoryEntries('/');
            send({ type: 'directory_listing', dirPath: '/', entries, source });
            return;
        }
        const resolved = isAbsolute(dirPath) ? resolve(dirPath) : resolve(workDir, dirPath);
        const entries = await listDirectoryEntries(resolved);
        send({ type: 'directory_listing', dirPath: resolved, entries, source });
    }
    catch (err) {
        const error = err;
        send({ type: 'directory_listing', dirPath, entries: [], error: error.message, source });
    }
}
export async function listDirectoryEntries(dirPath) {
    const items = await readdir(dirPath, { withFileTypes: true });
    const entries = [];
    for (const item of items) {
        entries.push({
            name: item.name,
            type: item.isDirectory() ? 'directory' : 'file',
        });
    }
    entries.sort((a, b) => {
        if (a.type !== b.type)
            return a.type === 'directory' ? -1 : 1;
        return a.name.localeCompare(b.name);
    });
    return entries;
}
export async function handleReadFile(msg, workDir, send) {
    const filePath = expandTilde(msg.filePath);
    try {
        const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(workDir, filePath);
        const stats = await stat(resolved);
        const result = await readFileForPreview(resolved, stats.size);
        send({
            type: 'file_content',
            filePath: resolved,
            fileName: result.fileName,
            content: result.content,
            encoding: result.encoding,
            mimeType: result.mimeType,
            truncated: result.truncated,
            totalSize: stats.size,
        });
    }
    catch (err) {
        send({
            type: 'file_content',
            filePath,
            fileName: basename(filePath),
            content: null,
            encoding: 'utf8',
            mimeType: 'application/octet-stream',
            truncated: false,
            totalSize: 0,
            error: err.message,
        });
    }
}
export function handleChangeWorkDir(msg, state, send) {
    let newDir = expandTilde(msg.workDir);
    // Reject non-absolute paths (e.g. '/new' on Windows resolves to drive-relative C:\new)
    if (!isAbsolute(newDir)) {
        send({ type: 'error', message: `Invalid directory path: ${newDir}` });
        return;
    }
    if (!existsSync(newDir)) {
        send({ type: 'error', message: `Directory does not exist: ${newDir}` });
        return;
    }
    // Only update agent-side workDir — existing conversations keep running in their own workDir
    state.workDir = newDir;
    console.log(`[AgentLink] Working directory changed to: ${newDir}`);
    // Persist to agent.json so service/upgrade restarts inherit the current workDir
    const prev = loadRuntimeState();
    if (prev) {
        saveRuntimeState({ ...prev, dir: newDir });
    }
    // Persist to config.json so manual restarts / upgrades inherit the current workDir
    saveConfig({ dir: newDir });
    // Notify web client (server intercepts to update its state)
    send({ type: 'workdir_changed', workDir: newDir });
}
const MAX_FILE_EDIT_SIZE = 500 * 1024; // 500 KB
export async function handleUpdateFile(msg, workDir, send) {
    const { content } = msg;
    const filePath = expandTilde(msg.filePath);
    try {
        const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(workDir, filePath);
        // File must already exist (no creating new files)
        await stat(resolved);
        // Must be a known text file type
        const ext = extname(resolved).toLowerCase();
        const fileName = basename(resolved);
        if (!TEXT_EXTENSIONS.has(ext) && !TEXT_FILENAMES.has(fileName) && ext !== '') {
            send({ type: 'file_updated', filePath, success: false,
                error: 'Only text files can be edited' });
            return;
        }
        // Content size limit
        const contentBytes = Buffer.byteLength(content, 'utf8');
        if (contentBytes > MAX_FILE_EDIT_SIZE) {
            send({ type: 'file_updated', filePath, success: false,
                error: 'Content exceeds 500 KB limit' });
            return;
        }
        await writeFile(resolved, content, 'utf8');
        send({ type: 'file_updated', filePath: resolved, success: true });
    }
    catch (err) {
        send({ type: 'file_updated', filePath, success: false,
            error: err.message });
    }
}
function isValidName(name) {
    if (!name || name.includes('/') || name.includes('\\') || name.includes('..') || name.includes('\0')) {
        return false;
    }
    return true;
}
export async function handleCreateFile(msg, workDir, send) {
    const { fileName } = msg;
    const dirPath = expandTilde(msg.dirPath);
    try {
        if (!isValidName(fileName)) {
            send({ type: 'file_created', success: false, error: 'Invalid file name' });
            return;
        }
        const resolvedDir = isAbsolute(dirPath) ? resolve(dirPath) : resolve(workDir, dirPath);
        // Parent directory must exist
        try {
            const dirStat = await stat(resolvedDir);
            if (!dirStat.isDirectory()) {
                send({ type: 'file_created', success: false, error: 'Parent path is not a directory' });
                return;
            }
        }
        catch {
            send({ type: 'file_created', success: false, error: 'Parent directory does not exist' });
            return;
        }
        const targetPath = resolve(resolvedDir, fileName);
        // Must not already exist
        if (existsSync(targetPath)) {
            send({ type: 'file_created', success: false, error: 'File already exists' });
            return;
        }
        await writeFile(targetPath, '', 'utf8');
        send({ type: 'file_created', success: true, filePath: targetPath });
    }
    catch (err) {
        send({ type: 'file_created', success: false, error: err.message });
    }
}
export async function handleCreateDirectory(msg, workDir, send) {
    const { dirName } = msg;
    const dirPath = expandTilde(msg.dirPath);
    try {
        if (!isValidName(dirName)) {
            send({ type: 'directory_created', success: false, error: 'Invalid folder name' });
            return;
        }
        const resolvedDir = isAbsolute(dirPath) ? resolve(dirPath) : resolve(workDir, dirPath);
        // Parent directory must exist
        try {
            const dirStat = await stat(resolvedDir);
            if (!dirStat.isDirectory()) {
                send({ type: 'directory_created', success: false, error: 'Parent path is not a directory' });
                return;
            }
        }
        catch {
            send({ type: 'directory_created', success: false, error: 'Parent directory does not exist' });
            return;
        }
        const targetPath = resolve(resolvedDir, dirName);
        // Must not already exist
        if (existsSync(targetPath)) {
            send({ type: 'directory_created', success: false, error: 'Folder already exists' });
            return;
        }
        await mkdir(targetPath);
        send({ type: 'directory_created', success: true, dirPath: targetPath });
    }
    catch (err) {
        send({ type: 'directory_created', success: false, error: err.message });
    }
}
export async function handleUploadFile(msg, workDir, send) {
    const { fileName, content, overwrite } = msg;
    const targetDir = expandTilde(msg.targetDir || '');
    const MAX_UPLOAD_SIZE = 50 * 1024 * 1024; // 50 MB
    try {
        if (!isValidName(fileName)) {
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: 'Invalid file name' });
            return;
        }
        // Enforce size limit before decoding base64
        const estimatedSize = Math.ceil((content.length * 3) / 4);
        if (estimatedSize > MAX_UPLOAD_SIZE) {
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: `File too large (max ${MAX_UPLOAD_SIZE / (1024 * 1024)} MB)` });
            return;
        }
        const resolvedDir = isAbsolute(targetDir) ? resolve(targetDir) : resolve(workDir, targetDir);
        // Target directory must exist and be a directory
        try {
            const dirStat = await stat(resolvedDir);
            if (!dirStat.isDirectory()) {
                send({ type: 'file_uploaded', success: false, fileName, targetDir: resolvedDir, error: 'Target path is not a directory' });
                return;
            }
        }
        catch {
            send({ type: 'file_uploaded', success: false, fileName, targetDir: resolvedDir, error: 'Target directory does not exist' });
            return;
        }
        const targetPath = resolve(resolvedDir, fileName);
        // Decode base64 and write
        const buffer = Buffer.from(content, 'base64');
        if (!overwrite) {
            try {
                await writeFile(targetPath, buffer, { flag: 'wx' });
            }
            catch (wxErr) {
                if (wxErr.code === 'EEXIST') {
                    send({ type: 'file_uploaded', success: false, fileName, conflict: true, targetDir: resolvedDir });
                    return;
                }
                throw wxErr;
            }
        }
        else {
            await writeFile(targetPath, buffer);
        }
        send({ type: 'file_uploaded', success: true, filePath: targetPath, targetDir: resolvedDir });
    }
    catch (err) {
        send({ type: 'file_uploaded', success: false, fileName, targetDir, error: err.message });
    }
}
export async function handleDeleteFile(msg, workDir, send) {
    const filePath = expandTilde(msg.filePath);
    try {
        const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(workDir, filePath);
        // Must exist
        try {
            await stat(resolved);
        }
        catch {
            send({ type: 'file_deleted', filePath, success: false, error: 'File or folder does not exist' });
            return;
        }
        await rm(resolved, { recursive: true });
        send({ type: 'file_deleted', filePath: resolved, success: true });
    }
    catch (err) {
        send({ type: 'file_deleted', filePath, success: false, error: err.message });
    }
}
const pendingChunks = new Map();
const CHUNK_TIMEOUT_MS = 60_000; // 60s
function chunkKey(targetDir, fileName) {
    return `${targetDir}\0${fileName}`;
}
export async function handleUploadFileChunk(msg, workDir, send) {
    const { fileName, chunkIndex, totalChunks, content, size, overwrite } = msg;
    const targetDir = expandTilde(msg.targetDir || '');
    const key = chunkKey(targetDir, fileName);
    const MAX_UPLOAD_SIZE = 50 * 1024 * 1024;
    try {
        if (!isValidName(fileName)) {
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: 'Invalid file name' });
            return;
        }
        // Validate chunkIndex bounds
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(totalChunks) || totalChunks <= 0 || chunkIndex >= totalChunks) {
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: 'Invalid chunk index' });
            return;
        }
        // Initialize state on first chunk
        if (!pendingChunks.has(key)) {
            const timer = setTimeout(() => {
                pendingChunks.delete(key);
                send({ type: 'file_uploaded', success: false, fileName, targetDir, error: 'Upload timed out' });
            }, CHUNK_TIMEOUT_MS);
            pendingChunks.set(key, {
                chunks: new Array(totalChunks),
                receivedIndexes: new Array(totalChunks).fill(false),
                received: 0,
                totalChunks,
                accumulatedBase64Len: 0,
                fileName,
                targetDir,
                size,
                overwrite: !!overwrite,
                timer,
            });
        }
        const state = pendingChunks.get(key);
        // Validate totalChunks consistency
        if (state.totalChunks !== totalChunks) {
            clearTimeout(state.timer);
            pendingChunks.delete(key);
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: 'Inconsistent totalChunks' });
            return;
        }
        // Skip duplicate chunks
        if (state.receivedIndexes[chunkIndex]) {
            send({ type: 'upload_chunk_ack', fileName, chunkIndex });
            return;
        }
        state.chunks[chunkIndex] = content;
        state.receivedIndexes[chunkIndex] = true;
        state.received++;
        state.accumulatedBase64Len += content.length;
        // Update overwrite flag (conflict resolution may set it on last chunk)
        if (overwrite)
            state.overwrite = true;
        // Validate accumulated size from actual data (security: don't trust client-provided `size`)
        const estimatedBytes = Math.ceil((state.accumulatedBase64Len * 3) / 4);
        if (estimatedBytes > MAX_UPLOAD_SIZE) {
            clearTimeout(state.timer);
            pendingChunks.delete(key);
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: `File too large (max ${MAX_UPLOAD_SIZE / (1024 * 1024)} MB)` });
            return;
        }
        // Reset timeout on each chunk (progress is being made)
        clearTimeout(state.timer);
        state.timer = setTimeout(() => {
            pendingChunks.delete(key);
            send({ type: 'file_uploaded', success: false, fileName, targetDir, error: 'Upload timed out' });
        }, CHUNK_TIMEOUT_MS);
        send({ type: 'upload_chunk_ack', fileName, chunkIndex });
        // All chunks received — assemble and write
        if (state.received === state.totalChunks) {
            clearTimeout(state.timer);
            pendingChunks.delete(key);
            const fullBase64 = state.chunks.join('');
            const buffer = Buffer.from(fullBase64, 'base64');
            const resolvedDir = isAbsolute(targetDir) ? resolve(targetDir) : resolve(workDir, targetDir);
            try {
                const dirStat = await stat(resolvedDir);
                if (!dirStat.isDirectory()) {
                    send({ type: 'file_uploaded', success: false, fileName, targetDir: resolvedDir, error: 'Target path is not a directory' });
                    return;
                }
            }
            catch {
                send({ type: 'file_uploaded', success: false, fileName, targetDir: resolvedDir, error: 'Target directory does not exist' });
                return;
            }
            const targetPath = resolve(resolvedDir, fileName);
            if (!state.overwrite) {
                try {
                    await writeFile(targetPath, buffer, { flag: 'wx' });
                }
                catch (wxErr) {
                    if (wxErr.code === 'EEXIST') {
                        send({ type: 'file_uploaded', success: false, fileName, conflict: true, targetDir: resolvedDir });
                        return;
                    }
                    throw wxErr;
                }
            }
            else {
                await writeFile(targetPath, buffer);
            }
            send({ type: 'file_uploaded', success: true, filePath: targetPath, targetDir: resolvedDir });
        }
    }
    catch (err) {
        const existing = pendingChunks.get(key);
        if (existing)
            clearTimeout(existing.timer);
        pendingChunks.delete(key);
        send({ type: 'file_uploaded', success: false, fileName, targetDir, error: err.message });
    }
}
// ── File download (full content, no preview truncation) ──
const DOWNLOAD_CHUNK_SIZE = 1024 * 1024; // 1 MB of base64 per chunk
const MAX_DOWNLOAD_SIZE = 50 * 1024 * 1024; // 50 MB
const DOWNLOAD_TIMEOUT_MS = 60_000;
const pendingDownloads = new Map();
export function handleDownloadChunkAck(msg) {
    const state = pendingDownloads.get(msg.filePath);
    if (!state)
        return;
    clearTimeout(state.timer);
    const i = state.nextChunk;
    if (i >= state.totalChunks) {
        pendingDownloads.delete(msg.filePath);
        return;
    }
    state.nextChunk = i + 1;
    state.timer = setTimeout(() => { pendingDownloads.delete(msg.filePath); }, DOWNLOAD_TIMEOUT_MS);
    const chunk = state.base64.slice(i * DOWNLOAD_CHUNK_SIZE, (i + 1) * DOWNLOAD_CHUNK_SIZE);
    state.send({
        type: 'download_file_chunk',
        filePath: msg.filePath,
        fileName: state.fileName,
        chunkIndex: i,
        totalChunks: state.totalChunks,
        content: chunk,
        totalSize: state.totalSize,
    });
}
export async function handleDownloadFile(msg, workDir, send) {
    const filePath = expandTilde(msg.filePath);
    try {
        const resolved = isAbsolute(filePath) ? resolve(filePath) : resolve(workDir, filePath);
        const stats = await stat(resolved);
        if (stats.isDirectory()) {
            send({ type: 'download_file_content', filePath, error: 'Cannot download a directory' });
            return;
        }
        if (stats.size > MAX_DOWNLOAD_SIZE) {
            send({ type: 'download_file_content', filePath, error: `File too large (max ${MAX_DOWNLOAD_SIZE / (1024 * 1024)} MB)` });
            return;
        }
        const buffer = await readFile(resolved);
        const base64 = buffer.toString('base64');
        const fileName = basename(resolved);
        // Small file: send in one message
        if (base64.length <= DOWNLOAD_CHUNK_SIZE) {
            send({
                type: 'download_file_content',
                filePath: resolved,
                fileName,
                content: base64,
                totalSize: stats.size,
            });
            return;
        }
        // Large file: flow-controlled chunked download (one chunk at a time, wait for ack)
        const totalChunks = Math.ceil(base64.length / DOWNLOAD_CHUNK_SIZE);
        const timer = setTimeout(() => { pendingDownloads.delete(resolved); }, DOWNLOAD_TIMEOUT_MS);
        pendingDownloads.set(resolved, { base64, fileName, totalChunks, nextChunk: 1, totalSize: stats.size, timer, send });
        // Send first chunk
        send({
            type: 'download_file_chunk',
            filePath: resolved,
            fileName,
            chunkIndex: 0,
            totalChunks,
            content: base64.slice(0, DOWNLOAD_CHUNK_SIZE),
            totalSize: stats.size,
        });
    }
    catch (err) {
        send({
            type: 'download_file_content',
            filePath,
            error: err.message,
        });
    }
}
//# sourceMappingURL=directory-handlers.js.map