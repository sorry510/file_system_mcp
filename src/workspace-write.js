import { randomUUID } from 'node:crypto';
import {
    closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, mkdirSync,
    openSync, realpathSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { posix, join } from 'node:path';
import {
    checkWorkspace, checkWritePath, decodeText, enterDirectory, enterWorkspace, inside, inspect, inspectIfPresent,
    isMarkdownPath, readBytes, revisionOf, sameVersion
} from './workspace-fs.js';
import { MAX_DOCUMENT_BYTES, exactReplace } from './workspace-document.js';
import { closestText } from './workspace-edit.js';
import { imageFor, isBinary, isPDF, officeKind } from './workspace-read.js';
import { encodeTextData, readFileHead, readTextData } from './workspace-text.js';
import { MAX_CONTENT_BYTES, ToolError, identityOf, pathParts } from './tool-protocol.js';

export const writeTools = new Set(['write_file', 'write_pdf', 'edit_block', 'move_file', 'create_directory', 'workspace_save_markdown']);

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

function writeData(workspace, name, before, data) {
    if (data.length > MAX_DOCUMENT_BYTES) throw new ToolError('FILE_TOO_LARGE');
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

function readProjectBytes(workspace, path, limit, before) {
    const parts = pathParts(path, false);
    const name = parts.pop();
    enterWorkspace(workspace, parts);
    return readBytes(name, limit, before);
}

export function writeDestination(tool, args) {
    const path = args.path ?? args.file_path;
    if (tool === 'write_pdf' || (tool === 'edit_block' && isPDF(path))) {
        return args.outputPath ?? args.options?.outputPath ?? path;
    }
    return path;
}

async function updatePDF(workspace, target, before, path, args, editing) {
    const { writePDF } = await import('./workspace-pdf.js');
    const readSource = name => readProjectBytes(workspace, name, MAX_DOCUMENT_BYTES);
    const assets = new Map();
    let assetBudget = 12 * 1024 * 1024;
    function readAsset(name) {
        if (name.startsWith('/') || name.includes('\\')) throw new ToolError('INVALID_PATH');
        const asset = posix.normalize(posix.join(posix.dirname(path), name));
        if (!assets.has(asset)) {
            const bytes = readProjectBytes(workspace, asset, 2 * 1024 * 1024);
            assetBudget -= bytes.length;
            if (assetBudget < 0) throw new ToolError('FILE_TOO_LARGE');
            assets.set(asset, bytes);
        }
        return assets.get(asset);
    }
    const readOriginal = () => readProjectBytes(workspace, path, MAX_DOCUMENT_BYTES,
        target.absolute === join(workspace.root, path) ? before ?? undefined : undefined);
    const buffer = await writePDF(readOriginal, args, readSource, readAsset, editing);
    checkParent(workspace, target);
    enterWorkspace(workspace, pathParts(args.outputPath ?? args.options?.outputPath ?? path, false).slice(0, -1));
    return writeData(workspace, target.name, before, buffer);
}

async function updateFile(workspace, tool, args) {
    const path = args.path ?? args.file_path;
    const editing = tool === 'edit_block';
    const mode = args.mode ?? 'rewrite';
    const output = writeDestination(tool, args);
    pathParts(path, false);
    const target = parentOf(workspace, output);
    const before = inspectIfPresent(target.name);
    if (before) assertRegular(before);
    if (tool === 'write_pdf' || isPDF(path)) {
        if (!isPDF(output) || mode === 'append' || (editing && !args.range)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
        const size = await updatePDF(workspace, target, before, path, args, editing);
        return editing ? { size, replacements: 1, output_path: output } : { size, mode, output_path: output };
    }
    if (editing && !before) throw new ToolError('PATH_NOT_FOUND');
    const kind = officeKind(path);
    const image = await imageFor(path);
    let bytes;
    let replacements;
    if (kind) {
        const { writeOffice } = await import('./workspace-office.js');
        const original = before && (editing || mode === 'append') ? readBytes(target.name, MAX_DOCUMENT_BYTES, before) : null;
        const changed = await writeOffice(kind, original, args, editing);
        bytes = changed.buffer;
        replacements = changed.replacements;
    } else if (image) {
        if (editing || mode === 'append') throw new ToolError('UNSUPPORTED_FILE_TYPE');
        const { writtenImage } = await import('./workspace-image.js');
        bytes = await writtenImage(args.content, image);
    } else {
        if (args.range || /\.(doc|xlsb|zip)$/i.test(path)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
        const head = before ? readFileHead(target.name) : undefined;
        if (head && isBinary(head)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
        const data = before && (editing || mode === 'append') ? readBytes(target.name, MAX_DOCUMENT_BYTES, before) : undefined;
        const original = data ? readTextData(data) : '';
        if (editing) {
            let wanted = args.old_string;
            let replacement = args.new_string;
            if (!original.includes(wanted)) {
                const lineBreak = /\r\n|\r|\n/.exec(original)?.[0] ?? '\n';
                wanted = wanted.replace(/\r\n|\r|\n/g, lineBreak);
                replacement = replacement.replace(/\r\n|\r|\n/g, lineBreak);
            }
            if (!original.includes(wanted)) {
                const nearest = closestText(original, wanted);
                if (nearest) return nearest;
            }
            const edited = exactReplace(original, wanted, replacement, args.expected_replacements);
            replacements = edited.replacements;
            bytes = encodeTextData(edited.text, head);
        } else {
            bytes = encodeTextData(mode === 'append' ? original + args.content : args.content, head);
        }
    }
    const size = writeData(workspace, target.name, before, bytes);
    return editing ? { size, replacements } : { size, mode };
}

function saveMarkdown(workspace, { path, content, revision }) {
    if (!isMarkdownPath(path)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
    const target = parentOf(workspace, path);
    const before = inspect(target.name);
    const data = readBytes(target.name, MAX_CONTENT_BYTES, before);
    if (revisionOf(data) !== revision) throw new ToolError('EDIT_CONFLICT');
    if (data.length > MAX_CONTENT_BYTES) throw new ToolError('FILE_TOO_LARGE');
    decodeText(data);
    return { size: writeData(workspace, target.name, before, Buffer.from(content)), revision: revisionOf(content) };
}

async function moveFile(workspace, { source, destination }) {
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
    try {
        renameSync(from.name, to.absolute);
    } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        const { moveAcrossVolumes } = await import('./workspace-move.js');
        moveAcrossVolumes(workspace, source, from, to, entry, committed => {
            checkParent(workspace, from);
            checkParent(workspace, to);
            if (!committed && !sameVersion(target, inspectIfPresent(to.absolute))) throw new ToolError('PATH_CHANGED');
        });
        return { type: entry.isDirectory() ? 'directory' : 'file' };
    }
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
