import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MAX_CONTENT_BYTES, ToolError } from './tool-protocol.js';

export const taskIDPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const isActiveTask = state => state.status === 'starting' || state.status === 'running';
const chunkSize = 64 * 1024;

function pathKey(value) {
    return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function taskStorage(url) {
    const root = join(homedir(), '.config', 'personal-mac-mcp', 'tasks', pathKey(String(url)));
    const sockets = join('/tmp', `personal-mac-mcp-${process.getuid?.() ?? 0}-${pathKey(root)}`);
    return { root, sockets, directory: id => join(root, id), socket: id => join(sockets, id + '.sock') };
}

export function ensurePrivateDirectory(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
        throw new ToolError('PROCESS_STORE_ERROR');
    }
}

export function writeTaskRecord(directory, name, value) {
    const staging = join(directory, `.${randomUUID()}.tmp`);
    try {
        writeFileSync(staging, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' });
        renameSync(staging, join(directory, name));
    } catch {
        try { unlinkSync(staging); } catch { /* The temporary file may not have been created. */ }
        throw new ToolError('PROCESS_STORE_ERROR');
    }
}

async function readTaskRecord(directory, name) {
    try {
        return JSON.parse(await readFile(join(directory, name), 'utf8'));
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new ToolError('PROCESS_STORE_ERROR');
    }
}

export async function loadTask(store, id) {
    if (!taskIDPattern.test(id)) throw new ToolError('INVALID_ARGUMENTS');
    const state = await readTaskRecord(store.directory(id), 'state.json');
    if (state && state.task_id !== id) throw new ToolError('PROCESS_STORE_ERROR');
    return state;
}

export async function listTasks(store) {
    let entries;
    try {
        entries = await readdir(store.root, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw new ToolError('PROCESS_STORE_ERROR');
    }
    const states = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !taskIDPattern.test(entry.name)) continue;
        const state = await loadTask(store, entry.name);
        if (state) states.push(state);
    }
    return states.sort((left, right) => right.started_at.localeCompare(left.started_at));
}

export function saveTaskState(directory, state) {
    writeTaskRecord(directory, 'state.json', state);
}

export function taskEnded(state, status, exitCode, endedAt = new Date()) {
    return { ...state, status, exit_code: exitCode, ended_at: endedAt.toISOString(),
        runtimeMs: Math.max(0, endedAt.getTime() - Date.parse(state.started_at)), waiting_for_input: false };
}

export async function taskReadCursor(directory) {
    const cursor = await readTaskRecord(directory, 'cursor.json');
    return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
}

function checkReading(signal) {
    if (signal?.aborted) throw new ToolError('CALL_EXPIRED');
}

async function readRange(file, position, length, signal) {
    checkReading(signal);
    const bytes = Buffer.allocUnsafe(length);
    let size = 0;
    while (size < length) {
        const { bytesRead } = await file.read(bytes, size, length - size, position + size);
        if (!bytesRead) break;
        size += bytesRead;
    }
    return bytes.subarray(0, size);
}

async function lineOffset(file, size, offset, signal) {
    const backwards = offset < 0;
    let lines = Math.abs(offset);
    let position = backwards ? size : 0;
    while (backwards ? position > 0 : position < size) {
        const from = backwards ? Math.max(0, position - chunkSize) : position;
        const count = Math.min(chunkSize, (backwards ? position : size) - from);
        const bytes = await readRange(file, from, count, signal);
        for (let step = 0; step < bytes.length; step++) {
            const index = backwards ? bytes.length - step - 1 : step;
            const next = from + index + 1;
            if (bytes[index] === 10 && (!backwards || next !== size) && --lines === 0) return next;
        }
        if (bytes.length === 0) break;
        position = backwards ? from : position + bytes.length;
    }
    return backwards ? 0 : size;
}

export async function readTaskOutput(directory, state, args, signal, advance = false) {
    const { offset = 0, cursor, length = 1000 } = args;
    const size = state.output_bytes;
    const incremental = cursor === undefined && offset === 0;
    let start = Math.min(size, cursor ?? (incremental ? await taskReadCursor(directory) : 0));
    let output = '';
    let shownLines = 0;
    let truncated = false;
    if (size > 0) {
        const file = await open(join(directory, 'output.log'), 'r');
        try {
            if (offset !== 0) start = await lineOffset(file, size, offset, signal);
            if (offset < 0 && size - start > MAX_CONTENT_BYTES) {
                start = size - MAX_CONTENT_BYTES;
                truncated = true;
            }
            const bytes = await readRange(file, start, Math.min(MAX_CONTENT_BYTES + 4, size - start), signal);
            const continuation = index => (bytes[index] & 0xc0) === 0x80;
            let first = 0;
            while (first < bytes.length && continuation(first)) first++;
            let end = Math.min(first + MAX_CONTENT_BYTES, bytes.length);
            let count = 0;
            for (let index = first; index < end; index++) {
                if (bytes[index] === 10 && ++count === length) {
                    end = index + 1;
                    break;
                }
            }
            while (end > first && continuation(end)) end--;
            start += first;
            output = bytes.toString('utf8', first, end);
            shownLines = count + Number(end > first && bytes[end - 1] !== 10);
        } finally {
            await file.close();
        }
    }
    const next = start + Buffer.byteLength(output);
    if (incremental && advance && next > 0) writeTaskRecord(directory, 'cursor.json', next);
    return { output, cursor: start, next_cursor: next, has_more: next < size, truncated,
        shownLines, totalLines: Math.max(state.total_lines, shownLines) };
}
