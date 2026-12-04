import { opendirSync, realpathSync } from 'node:fs';
import {
    MAX_CONTENT_BYTES, MAX_DIRECTORY_SCAN_ENTRIES, MAX_LIST_ENTRIES,
    ToolError, identityOf, pathParts
} from './tool-protocol.js';
import { checkWritePath, inspect, isMarkdownPath, revisionOf, sameVersion } from './workspace-fs.js';
import { readRaster } from './workspace-read.js';
import { readTextPage } from './workspace-text.js';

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

export async function previewFile(workspace, file, { path, offset = 0, revision }) {
    if (offset === 0) {
        const image = await readRaster(file, path, { svgAsImage: true });
        if (image) return image;
    }
    const page = readTextPage(file, { cursor: offset || undefined, bytePage: true, maxBytes: MAX_CONTENT_BYTES });
    const currentRevision = offset === 0 && !page.has_more ? revisionOf(page.content) : page.revision;
    if (revision !== undefined && revision !== currentRevision) throw new ToolError('PATH_CHANGED');
    if (offset > 0 && offset >= page.size) throw new ToolError('INVALID_ARGUMENTS');
    return {
        path, content: page.content, offset, size: page.size, revision: currentRevision,
        editable: canEdit(workspace, file, path, page.size)
    };
}
