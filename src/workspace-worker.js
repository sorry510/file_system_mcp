import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative } from 'node:path';
import {
    MAX_CONTENT_BYTES, MAX_IMAGE_BYTES, MAX_LIST_ENTRIES, MAX_PAGED_FILE_BYTES, MAX_READ_LINES,
    ToolError, identityOf, pathParts
} from './tool-protocol.js';

const imageTypes = new Map([
    ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png']
]);

function inspect(name) {
    const stat = lstatSync(name, { bigint: true });
    if (stat.isSymbolicLink()) throw new ToolError('PATH_SYMLINK');
    return stat;
}

function checkWorkspace(root, rootIdentity) {
    const current = relative(root, realpathSync.native('.'));
    if (current === '..' || current.startsWith('../') || isAbsolute(current) ||
        identityOf(inspect(root)) !== rootIdentity) {
        throw new ToolError('PATH_CHANGED');
    }
}

function enterDirectory(name) {
    const before = inspect(name);
    if (!before.isDirectory()) throw new ToolError('NOT_DIRECTORY');
    process.chdir(name);
    if (identityOf(inspect('.')) !== identityOf(before)) {
        throw new ToolError('PATH_CHANGED');
    }
}

function readBytes(name, limit) {
    const before = inspect(name);
    if (!before.isFile()) throw new ToolError('NOT_REGULAR_FILE');
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile()) throw new ToolError('NOT_REGULAR_FILE');
        if (identityOf(opened) !== identityOf(before)) throw new ToolError('PATH_CHANGED');
        if (opened.size > BigInt(limit)) throw new ToolError('FILE_TOO_LARGE');

        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < buffer.length) {
            const amount = readSync(fd, buffer, length, buffer.length - length, null);
            if (amount === 0) break;
            length += amount;
        }
        if (length > limit) throw new ToolError('FILE_TOO_LARGE');
        if (identityOf(inspect(name)) !== identityOf(opened)) throw new ToolError('PATH_CHANGED');
        return buffer.subarray(0, length);
    } finally {
        closeSync(fd);
    }
}

function readFile(file, { path, offset, length }) {
    const mimeType = imageTypes.get(extname(file).toLowerCase());
    if (mimeType) {
        return { path, mime_type: mimeType, image: readBytes(file, MAX_IMAGE_BYTES).toString('base64') };
    }

    const paged = offset !== undefined || length !== undefined;
    const buffer = readBytes(file, paged ? MAX_PAGED_FILE_BYTES : MAX_CONTENT_BYTES);
    let content;
    try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
        if (content.includes('\0')) throw new Error();
    } catch {
        throw new ToolError('INVALID_UTF8');
    }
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

function listDirectory(root, rootIdentity, path, maxDepth) {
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
                    checkWorkspace(root, rootIdentity);
                    const completed = visit(entryPath, depth - 1);
                    enterDirectory('..');
                    if (identityOf(inspect('.')) !== parent) throw new ToolError('PATH_CHANGED');
                    checkWorkspace(root, rootIdentity);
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

function run(root, rootIdentity, tool, options) {
    if (identityOf(inspect('.')) !== rootIdentity) throw new ToolError('PATH_CHANGED');
    checkWorkspace(root, rootIdentity);
    const args = JSON.parse(options);
    const { path } = args;
    const listing = tool === 'list_files' || tool === 'list_directory';
    const parts = pathParts(path, tool !== 'read_file');
    const file = listing ? null : parts.pop() ?? '.';
    // Resolve each next component from an already verified and pinned CWD.
    for (const part of parts) {
        enterDirectory(part);
        checkWorkspace(root, rootIdentity);
    }
    let result;
    if (listing) {
        const depth = tool === 'list_directory' ? args.depth ?? 2 : 1;
        result = listDirectory(root, rootIdentity, path, depth);
    } else if (tool === 'get_file_info') {
        result = fileInfo(file, path);
    } else {
        result = readFile(file, args);
    }
    checkWorkspace(root, rootIdentity);
    return result;
}

const filesystemErrors = new Map([
    ['ENOENT', 'PATH_NOT_FOUND'],
    ['ENOTDIR', 'NOT_DIRECTORY'],
    ['ELOOP', 'PATH_SYMLINK'],
    ['ENAMETOOLONG', 'INVALID_PATH'],
    ['EACCES', 'FILE_ACCESS_DENIED'],
    ['EPERM', 'FILE_ACCESS_DENIED']
]);
try {
    const result = run(...process.argv.slice(2));
    process.stdout.write(JSON.stringify({ result }));
} catch (error) {
    const code = error instanceof ToolError ? error.message : filesystemErrors.get(error.code) ?? 'FILE_IO_ERROR';
    process.stdout.write(JSON.stringify({ error: code }));
}
