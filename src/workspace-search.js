import { opendirSync } from 'node:fs';
import { basename, join, matchesGlob } from 'node:path';
import ignore from 'ignore';
import { checkWorkspace, enterDirectory, enterWorkspace, inspect, readBytes } from './workspace-fs.js';
import { isSensitiveLine, isSensitivePath } from './workspace-privacy.js';
import { isBinary, isPDF, officeKind } from './workspace-read.js';
import { matchingRecords } from './workspace-ripgrep.js';
import { readTextData } from './workspace-text.js';
import {
    MAX_SEARCH_CONTEXT, MAX_SEARCH_MATCHES, ToolError, identityOf, pathParts
} from './tool-protocol.js';

const maxScannedEntries = 10_000;
const maxScannedBytes = 16 * 1024 * 1024;
const maxLineChars = 240;
const maxBatchFiles = 1024;
const maxBatchBytes = 1024 * 1024;
const nonASCII = /[^\x00-\x7f]/;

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

function nameMatcher(pattern, ignoreCase, literal) {
    const key = ignoreCase ? pattern.toLowerCase() : pattern;
    const normalize = value => ignoreCase ? value.toLowerCase() : value;
    if (!literal && /\[(?![^\]]+\])/.test(key)) throw new ToolError('INVALID_SEARCH_PATTERN');
    if (!literal && /[*?\[\]{}]/.test(key)) return value => matchesGlob(normalize(value), key);
    if (/\.[a-z0-9]+$/i.test(key)) return value => normalize(value) === key;
    return value => normalize(value).includes(key);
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

function directoryRules(prefix) {
    const rules = ignore({ ignorecase: false });
    for (const name of ['.gitignore', '.ignore', '.rgignore']) {
        try {
            rules.add(readTextData(readBytes(name, 64 * 1024)));
        } catch (error) {
            if (error?.code !== 'ENOENT' && !(error instanceof ToolError)) throw error;
        }
    }
    return { prefix, rules };
}

function ignored(rules, path) {
    let excluded = false;
    for (const { prefix, rules: matcher } of rules) {
        const status = matcher.test(path.slice(prefix.length));
        if (status.ignored || status.unignored) excluded = status.ignored;
    }
    return excluded;
}

export async function searchWorkspace(workspace, args, emit, ready) {
    const parts = pathParts(args.path, true);
    const leaf = parts.pop() ?? '.';
    enterWorkspace(workspace, parts);
    const target = inspect(leaf);
    const explicitFile = target.isFile();
    if (!explicitFile && !target.isDirectory()) throw new ToolError('NOT_REGULAR_FILE');
    if (!explicitFile && isSensitivePath(join(workspace.root, args.path))) throw new ToolError('SENSITIVE_PATH');
    const ignoreCase = args.ignoreCase ?? true;
    const filter = pathFilter(args.filePattern, ignoreCase);
    const byName = (args.searchType ?? 'files') === 'files';
    const literal = args.literalSearch ?? false;
    const test = byName ? nameMatcher(args.pattern, ignoreCase, literal) : matcher(args.pattern, ignoreCase, literal);
    const earlyTermination = args.earlyTermination ?? byName;
    const contextLines = args.contextLines ?? MAX_SEARCH_CONTEXT;
    const maxMatches = args.maxResults || MAX_SEARCH_MATCHES;
    const cutoff = Date.now() + args.duration;
    const plain = literal || !/[.*+?^${}()|[\]\\]/.test(args.pattern);
    const compatible = plain && !/[\r\n]/.test(args.pattern) && (!ignoreCase || !nonASCII.test(args.pattern));
    let ripgrep = compatible && !byName && !explicitFile ? workspace.ripgrep : undefined;
    const needle = ignoreCase ? args.pattern.toLowerCase() : args.pattern;
    let batch = [];
    let batchBytes = 0;
    let scanned = 0;
    let scannedBytes = 0;
    let matches = 0;
    let incomplete = false;
    let outcome;

    function done() {
        if (!outcome && Date.now() >= cutoff) outcome = 'timed_out';
        return outcome !== undefined;
    }

    function scanLines(file, text) {
        const lines = text.split(/\r\n|\r|\n/);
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

    function flushBatch() {
        if (batch.length === 0 || done()) return;
        checkWorkspace(workspace);
        // rg reads validated text on stdin. It never opens workspace paths itself.
        const candidates = matchingRecords(ripgrep, needle, batch.map(({ text }) => ignoreCase ? text.toLowerCase() : text),
            Math.max(1, cutoff - Date.now()));
        if (candidates === null) ripgrep = undefined;
        for (let index = 0; index < batch.length && !done(); index++) {
            if (candidates && !candidates.has(index)) continue;
            scanLines(batch[index].file, batch[index].text);
        }
        batch = [];
        batchBytes = 0;
    }

    async function scanFile(file, name, stat) {
        if (stat.nlink !== 1n) {
            if (explicitFile) throw new ToolError('PATH_HARDLINK');
            return;
        }
        if (byName) {
            const relative = args.path === '.' ? file : file.slice(args.path.length + 1);
            if (!test(args.pattern.includes('/') && !explicitFile ? relative : name)) return;
            emit({ type: 'file', file });
            matches++;
            const exact = ignoreCase ? name.toLowerCase() === args.pattern.toLowerCase() : name === args.pattern;
            if (earlyTermination && exact) outcome = 'completed';
            else if (matches >= maxMatches) outcome = 'max_results';
            return;
        }
        const kind = officeKind(name);
        if (isPDF(name) || (kind && !explicitFile && !/\.(?:xlsx?|xlsm|docx)\b/i.test(args.filePattern ?? ''))) return;
        if (stat.size > maxScannedBytes) {
            if (explicitFile) throw new ToolError('FILE_TOO_LARGE');
            incomplete = true;
            return;
        }
        scannedBytes += Number(stat.size);
        if (scannedBytes > maxScannedBytes) {
            flushBatch();
            outcome ??= 'partial';
            return;
        }
        const bytes = readBytes(name, maxScannedBytes, stat);
        let text;
        if (kind) {
            const { officeSearchText } = await import('./workspace-office.js');
            text = await officeSearchText(kind, bytes);
        } else {
            if (isBinary(bytes.subarray(0, 4096))) return;
            text = readTextData(bytes);
        }
        if (!explicitFile && /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return;
        if (ripgrep && !kind && (!ignoreCase || !nonASCII.test(text)) && !isSensitiveLine(text)) {
            const recordBytes = Buffer.byteLength(text) + 1;
            if (recordBytes <= maxBatchBytes) {
                if (batchBytes + recordBytes > maxBatchBytes) flushBatch();
                if (done()) return;
                if (ripgrep) {
                    batch.push({ file, text });
                    batchBytes += recordBytes;
                    if (batch.length >= maxBatchFiles) flushBatch();
                    return;
                }
            }
        }
        flushBatch();
        if (!done()) scanLines(file, text);
    }

    async function walk(filePath, underRoot, inheritedRules = []) {
        const ignoreRules = [...inheritedRules, directoryRules(underRoot ? underRoot + '/' : '')];
        const directory = opendirSync('.');
        const parent = identityOf(inspect('.'));
        try {
            while (!done()) {
                checkWorkspace(workspace);
                const entry = directory.readSync();
                if (!entry) return;
                if (++scanned > maxScannedEntries) {
                    flushBatch();
                    outcome ??= 'partial';
                    return;
                }
                const file = filePath === '.' ? entry.name : `${filePath}/${entry.name}`;
                const relativePath = underRoot ? `${underRoot}/${entry.name}` : entry.name;
                if (entry.isSymbolicLink() || entry.name === '.git' ||
                    entry.name.startsWith('.personal-mac-mcp-') || (!args.includeHidden && entry.name.startsWith('.')) ||
                    isSensitivePath(join(workspace.root, file))) continue;
                try {
                    pathParts(file, false);
                    if (ignored(ignoreRules, relativePath + (entry.isDirectory() ? '/' : ''))) continue;
                    if (entry.isDirectory()) {
                        enterDirectory(entry.name);
                        try {
                            checkWorkspace(workspace);
                            await walk(file, relativePath, ignoreRules);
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
                        await scanFile(file, entry.name, inspect(entry.name));
                    }
                } catch (error) {
                    if (error instanceof ToolError && error.message === 'PATH_CHANGED') throw error;
                    if (!(error instanceof ToolError && error.message === 'INVALID_UTF8')) incomplete = true;
                }
            }
        } finally {
            directory.closeSync();
            checkWorkspace(workspace);
        }
    }

    if (explicitFile && target.nlink !== 1n) throw new ToolError('PATH_HARDLINK');
    ready();
    if (explicitFile) await scanFile(args.path, leaf, target);
    else {
        enterDirectory(leaf);
        checkWorkspace(workspace);
        await walk(args.path, '');
    }
    flushBatch();
    checkWorkspace(workspace);
    return { outcome: outcome ?? (incomplete ? 'partial' : 'completed') };
}
