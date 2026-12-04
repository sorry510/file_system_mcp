import {
    closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, futimesSync, mkdirSync, mkdtempSync,
    openSync, readdirSync, readSync, renameSync, rmSync, writeSync
} from 'node:fs';
import { join } from 'node:path';
import { enterWorkspace, inspect, inspectIfPresent, openRegularFile, sameVersion } from './workspace-fs.js';
import { MAX_DIRECTORY_SCAN_ENTRIES, ToolError, identityOf, pathParts } from './tool-protocol.js';

const maxCopyBytes = 256 * 1024 * 1024;

function basicMetadata(fd, stat) {
    const created = fstatSync(fd, { bigint: true });
    if (created.uid !== stat.uid || created.gid !== stat.gid) fchownSync(fd, Number(stat.uid), Number(stat.gid));
    fchmodSync(fd, Number(stat.mode & 0o777n));
    futimesSync(fd, stat.atime, stat.mtime);
}

function copyFile(name, to, stat, buffer) {
    const { fd } = openRegularFile(name, stat);
    try {
        const copy = openSync(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
            for (let remaining = Number(stat.size); remaining > 0;) {
                const read = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
                if (!read) throw new ToolError('PATH_CHANGED');
                for (let written = 0; written < read;) written += writeSync(copy, buffer, written, read - written);
                remaining -= read;
            }
            basicMetadata(copy, stat);
            fsyncSync(copy);
        } finally {
            closeSync(copy);
        }
    } finally {
        closeSync(fd);
    }
}

function snapshotCopy(workspace, source, destination, initial) {
    const versions = new Map();
    const buffer = Buffer.alloc(64 * 1024);
    let copied = 0;
    function copy(relative) {
        const from = pathParts(relative ? source + '/' + relative : source, false);
        const name = from.pop();
        enterWorkspace(workspace, from);
        const stat = inspect(name);
        const target = relative ? join(destination, relative) : destination;
        if (!relative && !sameVersion(stat, initial)) throw new ToolError('PATH_CHANGED');
        if (versions.size >= MAX_DIRECTORY_SCAN_ENTRIES) throw new ToolError('DIRECTORY_TOO_LARGE');
        versions.set(relative, stat);
        if (stat.isDirectory()) {
            mkdirSync(target, 0o700);
            for (const child of readdirSync(name)) copy(relative ? relative + '/' + child : child);
            const directory = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
                basicMetadata(directory, stat);
            } finally {
                closeSync(directory);
            }
        } else {
            copied += Number(stat.size);
            if (copied > maxCopyBytes) throw new ToolError('FILE_TOO_LARGE');
            copyFile(name, target, stat, buffer);
        }
    }
    copy('');
    return (entry, moved = false) => {
        for (const [relative, before] of versions) {
            const parts = pathParts(relative ? entry + '/' + relative : entry, false);
            const name = parts.pop();
            enterWorkspace(workspace, parts);
            const after = inspect(name);
            const unchanged = moved && relative === '' ?
                identityOf(before) === identityOf(after) && before.size === after.size && before.mtimeNs === after.mtimeNs :
                sameVersion(before, after);
            if (!unchanged) throw new ToolError('PATH_CHANGED');
        }
    };
}

export function moveAcrossVolumes(workspace, source, from, to, entry, checkDestination) {
    const staging = mkdtempSync(join(to.directory, '.personal-mac-mcp-'));
    const stagingIdentity = identityOf(inspect(staging));
    const stagedFile = join(staging, 'entry');
    let committed = false;
    let quarantine;
    let quarantineIdentity;
    let sourceMoved = false;
    try {
        const verify = snapshotCopy(workspace, source, stagedFile, entry);
        verify(source);
        checkDestination();
        if (identityOf(inspect(staging)) !== stagingIdentity) throw new ToolError('PATH_CHANGED');
        const destinationIdentity = identityOf(inspect(stagedFile));
        const checkCommit = () => {
            checkDestination(true);
            if (identityOf(inspect(to.absolute)) !== destinationIdentity) throw new ToolError('PATH_CHANGED');
        };
        renameSync(stagedFile, to.absolute);
        committed = true;
        verify(source);
        checkCommit();
        quarantine = mkdtempSync(join(from.directory, '.personal-mac-mcp-'));
        quarantineIdentity = identityOf(inspect(quarantine));
        const quarantined = join(quarantine, 'entry');
        renameSync(from.absolute, quarantined);
        sourceMoved = true;
        verify(quarantined.slice(workspace.root.length + 1), true);
        checkCommit();
        enterWorkspace(workspace, []);
        if (identityOf(inspect(quarantine)) !== quarantineIdentity) throw new ToolError('PATH_CHANGED');
        // Only remove the temporary source after the destination commit.
        rmSync(quarantine, { recursive: true });
        sourceMoved = false;
    } catch (error) {
        if (committed) throw new ToolError('OUTCOME_UNKNOWN');
        throw error;
    } finally {
        removeStaging(staging, stagingIdentity);
        if (quarantine && !sourceMoved) removeStaging(quarantine, quarantineIdentity);
    }
}

function removeStaging(path, identity) {
    try {
        const stat = inspectIfPresent(path);
        if (stat && identityOf(stat) === identity) rmSync(path, { recursive: true, force: true });
    } catch {
        // Preserve the tool result if a temporary directory cannot be removed.
    }
}
