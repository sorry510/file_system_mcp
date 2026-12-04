import { opendirSync } from 'node:fs';
import { extname } from 'node:path';
import {
    MAX_BATCH_BYTES, MAX_CONTENT_BYTES, MAX_IMAGE_BYTES, MAX_LIST_ENTRIES, MAX_PAGED_FILE_BYTES, MAX_READ_LINES,
    ToolError, identityOf, pathParts
} from './tool-protocol.js';
import { checkWorkspace, decodeText, enterDirectory, enterWorkspace, fileErrorCode, inspect, readBytes } from './workspace-fs.js';
import { searchWorkspace } from './workspace-search.js';
import { changeWorkspace, writeTools } from './workspace-write.js';

const imageTypes = new Map([
    ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png']
]);

function readFile(file, { path, offset, length }) {
    const mimeType = imageTypes.get(extname(file).toLowerCase());
    if (mimeType) {
        return { path, mime_type: mimeType, image: readBytes(file, MAX_IMAGE_BYTES).toString('base64') };
    }

    const paged = offset !== undefined || length !== undefined;
    let content = decodeText(readBytes(file, paged ? MAX_PAGED_FILE_BYTES : MAX_CONTENT_BYTES));
    if (paged) {
        const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
        const start = offset ?? 0;
        content = (start < 0
            ? lines.slice(-Math.min(-start, MAX_READ_LINES))
            : lines.slice(start, start + (length ?? MAX_READ_LINES))).join('');
        if (Buffer.byteLength(content) > MAX_CONTENT_BYTES) throw new ToolError('FILE_TOO_LARGE');
    }
    return { path, content };
}

function fileInfo(name, path) {
    const stat = inspect(name);
    return {
        path,
        type: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other',
        size: Number(stat.size),
        created_at: stat.birthtime.toISOString(),
        modified_at: stat.mtime.toISOString(),
        permissions: (stat.mode & 0o777n).toString(8).padStart(3, '0')
    };
}

function listDirectory(workspace, path, maxDepth) {
    const entries = [];
    let skipped = false;
    let scanned = 0;
    let bytes = 0;

    function visit(path, depth) {
        const parent = identityOf(inspect('.'));
        const prefix = path === '.' ? '' : `${path}/`;
        const directory = opendirSync('.');
        try {
            for (;;) {
                const item = directory.readSync();
                if (!item) return true;
                if (scanned++ === MAX_LIST_ENTRIES) return false;

                const entryPath = prefix + item.name;
                try {
                    pathParts(entryPath, false);
                } catch {
                    skipped = true;
                    continue;
                }
                let type = 'other';
                if (item.isFile()) type = 'file';
                if (item.isDirectory()) type = 'directory';
                if (item.isSymbolicLink()) type = 'symlink';
                const entry = { path: entryPath, type };
                bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
                if (bytes > 16 * 1024) return false;
                entries.push(entry);
                if (type === 'directory' && depth > 1) {
                    enterDirectory(item.name);
                    checkWorkspace(workspace);
                    const completed = visit(entryPath, depth - 1);
                    enterDirectory('..');
                    if (identityOf(inspect('.')) !== parent) throw new ToolError('PATH_CHANGED');
                    checkWorkspace(workspace);
                    if (!completed) return false;
                }
            }
        } finally {
            directory.closeSync();
        }
    }

    const completed = visit(path, maxDepth);
    return { path, entries, truncated: !completed || skipped };
}

function readBatch(workspace, paths) {
    let size = 0;
    const files = paths.map(path => {
        try {
            const parts = pathParts(path, false);
            const file = parts.pop();
            enterWorkspace(workspace, parts);
            const result = readFile(file, { path });
            checkWorkspace(workspace);
            const bytes = Buffer.byteLength(JSON.stringify(result)) + 1;
            if (size + bytes > MAX_BATCH_BYTES) throw new ToolError('BATCH_LIMIT');
            size += bytes;
            return result;
        } catch (error) {
            return { path, error: fileErrorCode(error) };
        }
    });
    return { files };
}

function run(workspace, tool, args) {
    if (identityOf(inspect('.')) !== workspace.identity) throw new ToolError('PATH_CHANGED');
    checkWorkspace(workspace);
    if (writeTools.has(tool)) return changeWorkspace(workspace, tool, args);
    if (tool === 'start_search') {
        return searchWorkspace(workspace, args, hit => process.send({ hit }), () => process.send({ ready: true }));
    }
    if (tool === 'read_multiple_files') return readBatch(workspace, args.paths);

    const { path } = args;
    const listing = tool === 'list_files' || tool === 'list_directory';
    const parts = pathParts(path, tool !== 'read_file');
    const file = listing ? null : parts.pop() ?? '.';
    enterWorkspace(workspace, parts);
    let result;
    if (listing) {
        const depth = tool === 'list_directory' ? args.depth ?? 2 : 1;
        result = listDirectory(workspace, path, depth);
    } else if (tool === 'get_file_info') {
        result = fileInfo(file, path);
    } else {
        result = readFile(file, args);
    }
    checkWorkspace(workspace);
    return result;
}

process.once('message', ({ workspace, tool, args }) => {
    let reply;
    try {
        reply = { result: run(workspace, tool, args) };
    } catch (error) {
        reply = { error: fileErrorCode(error) };
    }
    process.send(reply, () => process.disconnect());
});
