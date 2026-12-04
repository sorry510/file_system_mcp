import { opendirSync, realpathSync } from 'node:fs';
import { extname } from 'node:path';
import {
    MAX_CONTENT_BYTES, MAX_DIRECTORY_SCAN_ENTRIES, MAX_IMAGE_BYTES, MAX_LIST_ENTRIES, MAX_PAGED_FILE_BYTES,
    ToolError, identityOf, pathParts
} from './tool-protocol.js';
import { checkWritePath, decodeText, inspect, isMarkdownPath, readBytes, revisionOf, sameVersion } from './workspace-fs.js';

const imageTypes = new Map([
    ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
    ['.gif', 'image/gif'], ['.webp', 'image/webp']
]);

export function readRaster(file, path) {
    const mimeType = imageTypes.get(extname(file).toLowerCase());
    if (!mimeType) return null;
    return { path, mime_type: mimeType, image: readBytes(file, MAX_IMAGE_BYTES).toString('base64') };
}

export function directoryEntry(item, prefix) {
    const path = prefix + item.name;
    try {
        pathParts(path, false);
    } catch {
        return null;
    }
    let type = 'other';
    if (item.isFile()) type = 'file';
    if (item.isDirectory()) type = 'directory';
    if (item.isSymbolicLink()) type = 'symlink';
    return { path, type };
}

export function directoryPage({ path, offset = 0, revision }) {
    const before = inspect('.');
    const currentRevision = revisionOf(`${identityOf(before)}:${before.mtimeNs}:${before.ctimeNs}`);
    if (revision !== undefined && revision !== currentRevision) throw new ToolError('PATH_CHANGED');

    const entries = [];
    const prefix = path === '.' ? '' : `${path}/`;
    const directory = opendirSync('.');
    try {
        for (let item = directory.readSync(), count = 0; item; item = directory.readSync()) {
            if (++count > MAX_DIRECTORY_SCAN_ENTRIES) throw new ToolError('DIRECTORY_TOO_LARGE');
            const entry = directoryEntry(item, prefix);
            if (entry) entries.push(entry);
        }
    } finally {
        directory.closeSync();
    }
    if (!sameVersion(before, inspect('.'))) throw new ToolError('PATH_CHANGED');
    if (offset > 0 && offset >= entries.length) throw new ToolError('INVALID_ARGUMENTS');
    entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    const page = [];
    let size = 0;
    for (const entry of entries.slice(offset, offset + MAX_LIST_ENTRIES)) {
        size += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (size > 16 * 1024) break;
        page.push(entry);
    }
    const next = offset + page.length;
    const truncated = next < entries.length;
    return { path, entries: page, revision: currentRevision, truncated, next_offset: truncated ? next : null };
}

function canEdit(workspace, file, path, size) {
    if (!workspace.writable || size > MAX_CONTENT_BYTES || !isMarkdownPath(path)) return false;
    try {
        checkWritePath(workspace, realpathSync.native(file));
        return true;
    } catch (error) {
        if (error instanceof ToolError && error.message === 'WRITE_PATH_DENIED') return false;
        throw error;
    }
}

export function previewFile(workspace, file, { path, offset = 0, revision }) {
    if (offset === 0) {
        const image = readRaster(file, path);
        if (image) return image;
    }
    const data = readBytes(file, MAX_PAGED_FILE_BYTES);
    const currentRevision = revisionOf(data);
    if (revision !== undefined && revision !== currentRevision) throw new ToolError('PATH_CHANGED');
    const text = decodeText(data);
    const continuationByte = byte => (byte & 0xc0) === 0x80;
    if (offset > 0 && (offset >= data.length || continuationByte(data[offset]))) {
        throw new ToolError('INVALID_ARGUMENTS');
    }
    let end = Math.min(offset + MAX_CONTENT_BYTES, data.length);
    while (end < data.length && continuationByte(data[end])) end--;
    return {
        path,
        content: offset === 0 && end === data.length ? text : data.toString('utf8', offset, end),
        offset, size: data.length, revision: currentRevision, editable: canEdit(workspace, file, path, data.length)
    };
}
