import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { ToolError, identityOf } from './tool-protocol.js';

const filesystemErrors = new Map([
    ['ENOENT', 'PATH_NOT_FOUND'],
    ['ENOTDIR', 'NOT_DIRECTORY'],
    ['ELOOP', 'PATH_SYMLINK'],
    ['ENAMETOOLONG', 'INVALID_PATH'],
    ['EACCES', 'FILE_ACCESS_DENIED'],
    ['EPERM', 'FILE_ACCESS_DENIED'],
    ['EISDIR', 'NOT_REGULAR_FILE'],
    ['EXDEV', 'CROSS_DEVICE_MOVE'],
    ['EEXIST', 'DESTINATION_EXISTS'],
    ['ENOTEMPTY', 'DESTINATION_EXISTS'],
    ['EINVAL', 'INVALID_PATH']
]);

export function fileErrorCode(error) {
    return error instanceof ToolError ? error.message : filesystemErrors.get(error?.code) ?? 'FILE_IO_ERROR';
}

export function inspect(name) {
    const stat = lstatSync(name, { bigint: true });
    if (stat.isSymbolicLink()) throw new ToolError('PATH_SYMLINK');
    return stat;
}

export function inspectIfPresent(name) {
    try {
        return inspect(name);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }
}

export function inside(root, candidate) {
    const suffix = relative(root, candidate);
    return suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix);
}

export function checkWritePath(workspace, path) {
    if (!workspace.writable) throw new ToolError('WORKSPACE_WRITE_DISABLED');
    if (!inside(workspace.root, path) || path === workspace.root) throw new ToolError('WRITE_PATH_DENIED');
    const folded = path.normalize('NFD').toLowerCase();
    if (workspace.protectedPaths.some(protectedPath => inside(protectedPath, folded) || inside(folded, protectedPath))) {
        throw new ToolError('WRITE_PATH_DENIED');
    }
}

export function revisionOf(data) {
    return createHash('sha256').update(data).digest('hex');
}

export function isMarkdownPath(path) {
    return /\.(md|markdown|mdown)$/i.test(path);
}

export function checkWorkspace(workspace) {
    const current = realpathSync.native('.');
    if (!inside(workspace.root, current) || identityOf(inspect(workspace.root)) !== workspace.identity) {
        throw new ToolError('PATH_CHANGED');
    }
    return current;
}

export function enterDirectory(name) {
    const before = inspect(name);
    if (!before.isDirectory()) throw new ToolError('NOT_DIRECTORY');
    process.chdir(name);
    if (identityOf(inspect('.')) !== identityOf(before)) throw new ToolError('PATH_CHANGED');
}

export function enterWorkspace(workspace, parts) {
    enterDirectory(workspace.root);
    if (identityOf(inspect('.')) !== workspace.identity) throw new ToolError('PATH_CHANGED');
    for (const part of parts) {
        enterDirectory(part);
        checkWorkspace(workspace);
    }
    return checkWorkspace(workspace);
}

export function sameVersion(before, after) {
    if (!before || !after) return before === after;
    return identityOf(before) === identityOf(after) && before.size === after.size &&
        before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

export function openRegularFile(name, before = inspect(name)) {
    if (!before.isFile()) throw new ToolError('NOT_REGULAR_FILE');
    if (before.nlink !== 1n) throw new ToolError('PATH_HARDLINK');
    const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile()) throw new ToolError('NOT_REGULAR_FILE');
        if (!sameVersion(opened, before)) throw new ToolError('PATH_CHANGED');
        return { fd, opened };
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

export function readBytes(name, limit, before = inspect(name)) {
    const { fd, opened } = openRegularFile(name, before);
    try {
        if (opened.size > BigInt(limit)) throw new ToolError('FILE_TOO_LARGE');

        const buffer = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < buffer.length) {
            const amount = readSync(fd, buffer, length, buffer.length - length, null);
            if (amount === 0) break;
            length += amount;
        }
        if (length > limit) throw new ToolError('FILE_TOO_LARGE');
        if (!sameVersion(inspect(name), opened)) throw new ToolError('PATH_CHANGED');
        return buffer.subarray(0, length);
    } finally {
        closeSync(fd);
    }
}

export function decodeText(buffer) {
    try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
        if (text.includes('\0')) throw new Error();
        return text;
    } catch {
        throw new ToolError('INVALID_UTF8');
    }
}
