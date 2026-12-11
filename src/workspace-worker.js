import { opendirSync } from 'node:fs';
import {
    MAX_BATCH_BYTES, MAX_DIRECTORY_SCAN_ENTRIES, MAX_LIST_ENTRIES, ToolError, identityOf, pathParts
} from './tool-protocol.js';
import { isLocalWorkspaceRead } from './workspace-arguments.js';
import { checkWorkspace, enterDirectory, enterWorkspace, fileErrorCode, inspect, revisionOf, sameVersion } from './workspace-fs.js';
import { describeFile, readLocalFile, readURLFile } from './workspace-read.js';
import { searchWorkspace } from './workspace-search.js';
import { directoryEntry, directoryPage, previewFile } from './workspace-view.js';
import { changeWorkspace, writeTools } from './workspace-write.js';

function listDirectory(workspace, path, maxDepth, { offset = 0, revision } = {}) {
    const entries = [];
    let skipped = false;
    let limited = false;
    let scanned = 0;
    const versions = [];

    function visit(path, depth) {
        const before = inspect('.');
        versions.push(identityOf(before) + ':' + before.mtimeNs + ':' + before.ctimeNs);
        const prefix = path === '.' ? '' : `${path}/`;
        const directory = opendirSync('.');
        try {
            for (;;) {
                const item = directory.readSync();
                if (!item) return true;
                if (scanned++ === MAX_DIRECTORY_SCAN_ENTRIES) {
                    limited = true;
                    return false;
                }

                const entry = directoryEntry(item, prefix);
                if (!entry) {
                    skipped = true;
                    continue;
                }
                entries.push(entry);
                if (entry.type === 'directory' && depth > 1) {
                    enterDirectory(item.name);
                    checkWorkspace(workspace);
                    const completed = visit(entry.path, depth - 1);
                    enterDirectory('..');
                    if (!sameVersion(inspect('.'), before)) throw new ToolError('PATH_CHANGED');
                    checkWorkspace(workspace);
                    if (!completed) return false;
                }
            }
        } finally {
            directory.closeSync();
            if (!sameVersion(inspect('.'), before)) throw new ToolError('PATH_CHANGED');
        }
    }

    visit(path, maxDepth);
    entries.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
    versions.sort();
    const currentRevision = revisionOf(JSON.stringify([path, maxDepth, versions, entries]));
    if (revision !== undefined && revision !== currentRevision) throw new ToolError('PATH_CHANGED');
    if (offset > 0 && offset >= entries.length) throw new ToolError('INVALID_ARGUMENTS');
    const page = [];
    let bytes = 0;
    for (const entry of entries.slice(offset, offset + MAX_LIST_ENTRIES)) {
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (bytes > 16 * 1024) break;
        page.push(entry);
    }
    const next = offset + page.length;
    const remaining = next < entries.length;
    return {
        path, entries: page, revision: currentRevision, truncated: remaining || limited || skipped,
        next_offset: remaining ? next : undefined
    };
}

function readWorkspaceFile(workspace, name, args) {
    const stat = inspect(name);
    if (!stat.isDirectory()) return readLocalFile(name, args, stat);
    enterDirectory(name);
    checkWorkspace(workspace);
    const { entries, truncated } = listDirectory(workspace, args.path, 1);
    const content = entries.map(entry => '[' + entry.type + '] ' + entry.path).join('\n');
    return { path: args.path, content, format: 'directory', directory_truncated: truncated || undefined };
}

async function readBatch(workspace, paths) {
    let size = 0;
    let previousParent;
    let directory;
    const files = [];
    for (const path of paths) {
        try {
            const parts = pathParts(path, true);
            const file = parts.pop() ?? '.';
            const parent = parts.join('/');
            if (parent !== previousParent || checkWorkspace(workspace) !== directory) {
                directory = enterWorkspace(workspace, parts);
                previousParent = parent;
            }
            const result = await readWorkspaceFile(workspace, file, { path });
            if (checkWorkspace(workspace) !== directory) previousParent = undefined;
            const bytes = Buffer.byteLength(JSON.stringify(result)) + 1;
            if (size + bytes > MAX_BATCH_BYTES) throw new ToolError('BATCH_LIMIT');
            size += bytes;
            files.push(result);
        } catch (error) {
            previousParent = undefined;
            files.push({ path, error: fileErrorCode(error) });
        }
    }
    return { files };
}

async function run(workspace, tool, args) {
    if (identityOf(inspect('.')) !== workspace.identity) throw new ToolError('PATH_CHANGED');
    checkWorkspace(workspace);
    if (writeTools.has(tool)) return changeWorkspace(workspace, tool, args);
    if (tool === 'start_search') {
        return searchWorkspace(workspace, args, hit => process.send({ hit }), () => process.send({ ready: true }));
    }
    if (tool === 'read_multiple_files') return readBatch(workspace, args.paths);
    if (tool === 'read_file' && args.isUrl) return readURLFile(args);

    const { path } = args;
    const listing = tool === 'list_files' || tool === 'list_directory' || tool === 'workspace_directory_page';
    const parts = pathParts(path, listing || tool === 'get_file_info' || tool === 'read_file');
    const file = listing ? null : parts.pop() ?? '.';
    enterWorkspace(workspace, parts);
    let result;
    if (tool === 'workspace_directory_page') {
        result = directoryPage(args);
    } else if (listing) {
        const depth = tool === 'list_directory' ? args.depth ?? 2 : 1;
        result = listDirectory(workspace, path, depth, args);
    } else if (tool === 'get_file_info') {
        result = await describeFile(file, path);
    } else if (tool === 'workspace_file_preview') {
        result = await previewFile(workspace, file, args);
    } else {
        result = await readWorkspaceFile(workspace, file, args);
    }
    checkWorkspace(workspace);
    return result;
}

const persistent = process.argv[2] === 'local-reads';

async function respond({ workspace, tool, args }) {
    let reply;
    try {
        if (persistent) {
            if (!isLocalWorkspaceRead(tool, args)) throw new ToolError('UNSUPPORTED_TOOL');
            process.chdir(workspace.root);
        }
        reply = { result: await run(workspace, tool, args) };
    } catch (error) {
        reply = { error: fileErrorCode(error) };
    }
    if (process.connected) process.send(reply, () => { if (!persistent && process.connected) process.disconnect(); });
}

if (persistent) {
    process.on('message', respond);
    process.once('disconnect', () => process.exit(0));
} else {
    process.once('message', respond);
}
