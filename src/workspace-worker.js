import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { MAX_CONTENT_BYTES, MAX_LIST_ENTRIES, ToolError, identityOf, pathParts } from './tool-protocol.js';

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

function readText(name) {
    const before = inspect(name);
    if (!before.isFile()) throw new ToolError('NOT_REGULAR_FILE');
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile()) throw new ToolError('NOT_REGULAR_FILE');
        if (identityOf(opened) !== identityOf(before)) throw new ToolError('PATH_CHANGED');
        if (opened.size > BigInt(MAX_CONTENT_BYTES)) throw new ToolError('FILE_TOO_LARGE');

        const buffer = Buffer.alloc(MAX_CONTENT_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
            const amount = readSync(fd, buffer, length, buffer.length - length, null);
            if (amount === 0) break;
            length += amount;
        }
        if (length > MAX_CONTENT_BYTES) throw new ToolError('FILE_TOO_LARGE');
        if (identityOf(inspect(name)) !== identityOf(opened)) throw new ToolError('PATH_CHANGED');

        try {
            const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length));
            if (content.includes('\0')) throw new Error();
            return content;
        } catch {
            throw new ToolError('INVALID_UTF8');
        }
    } finally {
        closeSync(fd);
    }
}

function listDirectory(path) {
    const entries = [];
    const prefix = path === '.' ? '' : `${path}/`;
    const directory = opendirSync('.');
    let truncated = false;
    let bytes = 0;
    try {
        for (let scanned = 0; ; scanned++) {
            const item = directory.readSync();
            if (!item) break;
            if (scanned === MAX_LIST_ENTRIES) {
                truncated = true;
                break;
            }
            const entryPath = prefix + item.name;
            try {
                pathParts(entryPath, false);
            } catch {
                truncated = true;
                continue;
            }
            let type = 'other';
            if (item.isFile()) type = 'file';
            if (item.isDirectory()) type = 'directory';
            if (item.isSymbolicLink()) type = 'symlink';
            const entry = { path: entryPath, type };
            bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
            if (bytes > 16 * 1024) {
                truncated = true;
                break;
            }
            entries.push(entry);
        }
        return { path, entries, truncated };
    } finally {
        directory.closeSync();
    }
}

function run(root, rootIdentity, tool, path) {
    if (identityOf(inspect('.')) !== rootIdentity) throw new ToolError('PATH_CHANGED');
    checkWorkspace(root, rootIdentity);
    const listing = tool === 'list_files';
    const parts = pathParts(path, listing);
    const file = listing ? null : parts.pop();
    // Resolve each next component from an already verified and pinned CWD.
    for (const part of parts) {
        enterDirectory(part);
        checkWorkspace(root, rootIdentity);
    }
    const result = listing ? listDirectory(path) : { path, content: readText(file) };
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
