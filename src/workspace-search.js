import { opendirSync } from 'node:fs';
import { basename, join, matchesGlob } from 'node:path';
import { checkWorkspace, decodeText, enterDirectory, enterWorkspace, inspect, readBytes } from './workspace-fs.js';
import { isSensitiveLine, isSensitivePath } from './workspace-privacy.js';
import {
    MAX_PAGED_FILE_BYTES, MAX_SEARCH_CONTEXT, MAX_SEARCH_MATCHES, ToolError, identityOf, pathParts
} from './tool-protocol.js';

const maxScannedEntries = 10_000;
const maxScannedBytes = 16 * 1024 * 1024;
const maxLineChars = 240;

function matcher(pattern, ignoreCase, literal) {
    if (literal) {
        const needle = ignoreCase ? pattern.toLowerCase() : pattern;
        return value => (ignoreCase ? value.toLowerCase() : value).includes(needle);
    }
    try {
        const regex = new RegExp(pattern, ignoreCase ? 'iu' : 'u');
        return value => regex.test(value);
    } catch {
        throw new ToolError('INVALID_SEARCH_PATTERN');
    }
}

function pathFilter(pattern, ignoreCase) {
    const globs = (ignoreCase ? pattern?.toLowerCase() : pattern)?.split('|').map(glob => glob.trim()).filter(Boolean) ?? [];
    const include = globs.filter(glob => !glob.startsWith('!'));
    const exclude = globs.filter(glob => glob.startsWith('!')).map(glob => glob.slice(1));
    return path => {
        const name = ignoreCase ? path.toLowerCase() : path;
        const matches = glob => matchesGlob(glob.includes('/') ? name : basename(name), glob);
        return (include.length === 0 || include.some(matches)) && !exclude.some(matches);
    };
}

export function searchWorkspace(workspace, args, emit, ready) {
    const parts = pathParts(args.path, true);
    const leaf = parts.pop() ?? '.';
    enterWorkspace(workspace, parts);
    const target = inspect(leaf);
    const explicitFile = target.isFile();
    if (!explicitFile && !target.isDirectory()) throw new ToolError('NOT_REGULAR_FILE');
    if (!explicitFile && isSensitivePath(join(workspace.root, args.path))) throw new ToolError('SENSITIVE_PATH');
    const ignoreCase = args.ignoreCase ?? true;
    const test = matcher(args.pattern, ignoreCase, args.literalSearch ?? false);
    const filter = pathFilter(args.filePattern, ignoreCase);
    const byName = (args.searchType ?? 'files') === 'files';
    const earlyTermination = args.earlyTermination ?? byName;
    const contextLines = args.contextLines ?? MAX_SEARCH_CONTEXT;
    const maxMatches = args.maxResults || MAX_SEARCH_MATCHES;
    const cutoff = Date.now() + args.duration;
    let scanned = 0;
    let scannedBytes = 0;
    let matches = 0;
    let incomplete = false;
    let outcome;

    function done() {
        if (!outcome && Date.now() >= cutoff) outcome = 'timed_out';
        return outcome !== undefined;
    }

    function scanFile(file, name, stat) {
        if (stat.nlink !== 1n) {
            if (explicitFile) throw new ToolError('PATH_HARDLINK');
            return;
        }
        if (byName) {
            if (!test(name)) return;
            emit({ type: 'file', file });
            matches++;
            const exact = ignoreCase ? name.toLowerCase() === args.pattern.toLowerCase() : name === args.pattern;
            if (earlyTermination && exact) outcome = 'completed';
            else if (matches >= maxMatches) outcome = 'max_results';
            return;
        }
        if (stat.size > MAX_PAGED_FILE_BYTES) {
            if (explicitFile) throw new ToolError('FILE_TOO_LARGE');
            incomplete = true;
            return;
        }
        scannedBytes += Number(stat.size);
        if (scannedBytes > maxScannedBytes) {
            outcome = 'partial';
            return;
        }
        const text = decodeText(readBytes(name, MAX_PAGED_FILE_BYTES, stat));
        if (!explicitFile && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return;
        const lines = text.split(/\r?\n/);
        if (lines.at(-1) === '') lines.pop();
        const resultLines = new Map();
        for (let index = 0; index < lines.length && !done(); index++) {
            const line = lines[index];
            if ((!explicitFile && isSensitiveLine(line)) || !test(line)) continue;
            for (let nearby = Math.max(0, index - contextLines); nearby <= Math.min(lines.length - 1, index + contextLines); nearby++) {
                if (nearby === index || !resultLines.has(nearby)) resultLines.set(nearby, nearby !== index);
            }
            if (++matches >= maxMatches) outcome = 'max_results';
        }
        checkWorkspace(workspace);
        for (const [index, context] of [...resultLines].sort((a, b) => a[0] - b[0])) {
            const line = lines[index];
            if (!explicitFile && isSensitiveLine(line)) continue;
            const snippet = line.length <= maxLineChars ? line : line.slice(0, maxLineChars).toWellFormed() + '…';
            emit({ type: 'content', file, line: index + 1, match: snippet, context });
        }
    }

    function walk(filePath, underRoot) {
        const directory = opendirSync('.');
        const parent = identityOf(inspect('.'));
        try {
            while (!done()) {
                if (identityOf(inspect('.')) !== parent) throw new ToolError('PATH_CHANGED');
                checkWorkspace(workspace);
                const entry = directory.readSync();
                if (!entry) return;
                if (++scanned > maxScannedEntries) {
                    outcome = 'partial';
                    return;
                }
                const file = filePath === '.' ? entry.name : `${filePath}/${entry.name}`;
                const relativePath = underRoot ? `${underRoot}/${entry.name}` : entry.name;
                if (entry.isSymbolicLink() || entry.name === '.git' ||
                    entry.name.startsWith('.personal-mac-mcp-') || (!args.includeHidden && entry.name.startsWith('.')) ||
                    isSensitivePath(join(workspace.root, file))) continue;
                try {
                    pathParts(file, false);
                    if (entry.isDirectory()) {
                        enterDirectory(entry.name);
                        try {
                            checkWorkspace(workspace);
                            walk(file, relativePath);
                        } finally {
                            try {
                                enterDirectory('..');
                                if (identityOf(inspect('.')) !== parent) throw new ToolError('PATH_CHANGED');
                                checkWorkspace(workspace);
                            } catch {
                                throw new ToolError('PATH_CHANGED');
                            }
                        }
                    } else if (entry.isFile() && filter(relativePath)) {
                        scanFile(file, entry.name, inspect(entry.name));
                    }
                } catch (error) {
                    if (error instanceof ToolError && error.message === 'PATH_CHANGED') throw error;
                    if (!(error instanceof ToolError && error.message === 'INVALID_UTF8')) incomplete = true;
                }
            }
        } finally {
            directory.closeSync();
        }
    }

    if (explicitFile && target.nlink !== 1n) throw new ToolError('PATH_HARDLINK');
    ready();
    if (explicitFile) scanFile(args.path, leaf, target);
    else {
        enterDirectory(leaf);
        checkWorkspace(workspace);
        walk(args.path, '');
    }
    checkWorkspace(workspace);
    return { outcome: outcome ?? (incomplete ? 'partial' : 'completed') };
}
