import { randomUUID } from 'node:crypto';
import {
    closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, mkdirSync,
    openSync, realpathSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import {
    checkWorkspace, checkWritePath, decodeText, enterDirectory, enterWorkspace, inside, inspect, inspectIfPresent,
    isMarkdownPath, readBytes, revisionOf, sameVersion
} from './workspace-fs.js';
import { MAX_CONTENT_BYTES, MAX_PAGED_FILE_BYTES, ToolError, identityOf, pathParts } from './tool-protocol.js';

export const writeTools = new Set(['write_file', 'edit_block', 'move_file', 'create_directory', 'workspace_save_markdown']);

function assertRegular(stat) {
    if (!stat.isFile()) throw new ToolError('NOT_REGULAR_FILE');
    if (stat.nlink !== 1n) throw new ToolError('PATH_HARDLINK');
}

function parentOf(workspace, path) {
    const pieces = pathParts(path, false);
    const name = pieces.pop();
    const directory = enterWorkspace(workspace, pieces);
    const absolute = join(directory, name);
    checkWritePath(workspace, absolute);
    if (inspectIfPresent(name)) checkWritePath(workspace, realpathSync.native(name));
    return { name, directory, identity: identityOf(inspect('.')), absolute };
}

function checkParent(workspace, parent) {
    if (realpathSync.native(parent.directory) !== parent.directory ||
        !inside(workspace.root, parent.directory) || identityOf(inspect(parent.directory)) !== parent.identity) {
        throw new ToolError('PATH_CHANGED');
    }
}

function replaceText(text, { old_string: wanted, new_string: replacement, expected_replacements: expected = 1 }) {
    let count = 0;
    let offset = 0;
    const fragments = [];
    for (let next = text.indexOf(wanted); next >= 0; next = text.indexOf(wanted, offset)) {
        if (++count > expected) throw new ToolError('EDIT_CONFLICT');
        fragments.push(text.slice(offset, next), replacement);
        offset = next + wanted.length;
    }
    if (count !== expected) throw new ToolError('EDIT_CONFLICT');
    fragments.push(text.slice(offset));
    return { text: fragments.join(''), replacements: count };
}

function writeText(workspace, name, before, text) {
    const data = Buffer.from(text);
    if (data.length > MAX_PAGED_FILE_BYTES) throw new ToolError('FILE_TOO_LARGE');
    const staging = `.personal-mac-mcp-${randomUUID()}`;
    const fd = openSync(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let stagedIdentity;
    let committed = false;
    try {
        try {
            const staged = fstatSync(fd, { bigint: true });
            stagedIdentity = identityOf(staged);
            writeFileSync(fd, data);
            if (before) {
                if (before.uid !== staged.uid || before.gid !== staged.gid) {
                    fchownSync(fd, Number(before.uid), Number(before.gid));
                }
                fchmodSync(fd, Number(before.mode & 0o777n));
            }
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
        checkWorkspace(workspace);
        if (!sameVersion(before, inspectIfPresent(name)) || identityOf(inspect(staging)) !== stagedIdentity) {
            throw new ToolError('PATH_CHANGED');
        }
        if (before) renameSync(staging, name);
        else linkSync(staging, name); // An unrelated file created at the target cannot be overwritten.
        committed = true;
        checkWorkspace(workspace);
        return data.length;
    } catch (error) {
        if (committed) throw new ToolError('OUTCOME_UNKNOWN');
        throw error;
    } finally {
        try {
            const stillStaged = inspectIfPresent(staging);
            if (stillStaged && identityOf(stillStaged) === stagedIdentity) unlinkSync(staging);
        } catch {
            // Only remove the temporary inode created by this call.
        }
    }
}

function updateFile(workspace, tool, args) {
    if (/\.(png|jpe?g|gif|webp|pdf|docx?|xlsx?|xlsm|xlsb|zip)$/i.test(args.path ?? args.file_path)) {
        throw new ToolError('UNSUPPORTED_FILE_TYPE');
    }
    const target = parentOf(workspace, args.path ?? args.file_path);
    const before = inspectIfPresent(target.name);
    if (before) assertRegular(before);
    if (!before && tool === 'edit_block') throw new ToolError('PATH_NOT_FOUND');
    const original = before ? decodeText(readBytes(target.name, MAX_PAGED_FILE_BYTES, before)) : '';
    if (tool === 'edit_block') {
        const edited = replaceText(original, args);
        return { size: writeText(workspace, target.name, before, edited.text), replacements: edited.replacements };
    }
    const mode = args.mode ?? 'rewrite';
    return { size: writeText(workspace, target.name, before, mode === 'append' ? original + args.content : args.content), mode };
}

function saveMarkdown(workspace, { path, content, revision }) {
    if (!isMarkdownPath(path)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
    const target = parentOf(workspace, path);
    const before = inspect(target.name);
    const data = readBytes(target.name, MAX_PAGED_FILE_BYTES, before);
    if (revisionOf(data) !== revision) throw new ToolError('EDIT_CONFLICT');
    if (data.length > MAX_CONTENT_BYTES) throw new ToolError('FILE_TOO_LARGE');
    decodeText(data);
    return { size: writeText(workspace, target.name, before, content), revision: revisionOf(content) };
}

function moveFile(workspace, { source, destination }) {
    const from = parentOf(workspace, source);
    const to = parentOf(workspace, destination);
    enterWorkspace(workspace, pathParts(source, false).slice(0, -1));
    const entry = inspect(from.name);
    if (!entry.isDirectory()) assertRegular(entry);
    if (from.absolute === to.absolute) return { type: entry.isDirectory() ? 'directory' : 'file' };
    if (entry.isDirectory() && inside(from.absolute, to.absolute)) throw new ToolError('INVALID_PATH');
    const target = inspectIfPresent(to.absolute);
    if (target && !target.isDirectory()) assertRegular(target);
    checkWorkspace(workspace);
    checkParent(workspace, from);
    checkParent(workspace, to);
    if (!sameVersion(entry, inspect(from.name)) || !sameVersion(target, inspectIfPresent(to.absolute))) {
        throw new ToolError('PATH_CHANGED');
    }
    renameSync(from.name, to.absolute);
    try {
        checkParent(workspace, to);
        if (identityOf(inspect(to.absolute)) !== identityOf(entry)) throw new ToolError('PATH_CHANGED');
    } catch {
        throw new ToolError('OUTCOME_UNKNOWN');
    }
    return { type: entry.isDirectory() ? 'directory' : 'file' };
}

function createDirectory(workspace, path) {
    enterWorkspace(workspace, []);
    const parts = pathParts(path, false);
    let created = false;
    try {
        for (const [index, part] of parts.entries()) {
            checkWritePath(workspace, join(checkWorkspace(workspace), ...parts.slice(index)));
            if (!inspectIfPresent(part)) {
                try {
                    mkdirSync(part, 0o700);
                    created = true;
                } catch (error) {
                    if (error.code !== 'EEXIST') throw error;
                }
            }
            enterDirectory(part);
            checkWorkspace(workspace);
        }
        checkWritePath(workspace, checkWorkspace(workspace));
    } catch (error) {
        if (created) throw new ToolError('OUTCOME_UNKNOWN');
        throw error;
    }
    return { created };
}

export function changeWorkspace(workspace, tool, args) {
    if (tool === 'workspace_save_markdown') return saveMarkdown(workspace, args);
    if (tool === 'move_file') return moveFile(workspace, args);
    if (tool === 'create_directory') return createDirectory(workspace, args.path);
    return updateFile(workspace, tool, args);
}
