import { closeSync, readSync } from 'node:fs';
import { MAX_READ_LINES, MAX_TEXT_READ_BYTES, ToolError, identityOf } from './tool-protocol.js';
import { decodeText, inspect, openRegularFile, revisionOf, sameVersion } from './workspace-fs.js';

const scanBytes = 64 * 1024;
const utf16BOM = bytes => bytes[0] === 255 && bytes[1] === 254;
const continuation = byte => (byte & 0xc0) === 0x80;
const lowSurrogate = value => value >= 0xdc00 && value <= 0xdfff;

function readRange(fd, offset, size) {
    const buffer = Buffer.allocUnsafe(size);
    for (let read = 0; read < size;) {
        const count = readSync(fd, buffer, read, size - read, offset + read);
        if (!count) throw new ToolError('PATH_CHANGED');
        read += count;
    }
    return buffer;
}

function useFile(name, action, before) {
    const { fd, opened } = openRegularFile(name, before);
    try {
        const size = Number(opened.size);
        if (!Number.isSafeInteger(size)) throw new ToolError('FILE_TOO_LARGE');
        const result = action((offset, length) => readRange(fd, offset, length), size, opened);
        if (!sameVersion(inspect(name), opened)) throw new ToolError('PATH_CHANGED');
        return result;
    } finally {
        closeSync(fd);
    }
}

export function readFileHead(name) {
    return useFile(name, (read, size) => read(0, Math.min(size, 4096)));
}

function encodingOf(read, size, allowUTF16) {
    const width = allowUTF16 && utf16BOM(read(0, Math.min(size, 2))) ? 2 : 1;
    if (width === 2 && size % 2) throw new ToolError('INVALID_UTF8');
    const at = width === 2 ? (buffer, index) => buffer[index] | buffer[index + 1] << 8 : (buffer, index) => buffer[index];
    const delimiter = (buffer, index) => at(buffer, index) === 10 ||
        (at(buffer, index) === 13 && at(buffer, index + width) !== 10);
    return { width, start: width === 2 ? 2 : 0, at, delimiter };
}

function offsetFromStart(read, size, encoding, line) {
    const { width, start, delimiter } = encoding;
    if (!line) return start;
    for (let position = start; position < size; position += scanBytes) {
        const count = Math.min(scanBytes, size - position);
        const chunk = read(position, Math.min(count + width, size - position));
        for (let index = 0; index < count; index += width) {
            if (delimiter(chunk, index) && --line === 0) return position + index + width;
        }
    }
    return size;
}

function offsetFromEnd(read, size, encoding, lines) {
    const { width, start, delimiter } = encoding;
    for (let end = size; end > start;) {
        const position = Math.max(start, end - scanBytes);
        const chunk = read(position, Math.min(end - position + width, size - position));
        for (let index = end - position - width; index >= 0; index -= width) {
            const next = position + index + width;
            if (next !== size && delimiter(chunk, index) && --lines === 0) return next;
        }
        end = position;
    }
    return start;
}

function decodeUTF16(buffer) {
    try {
        const content = new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }).decode(buffer);
        if (content.includes('\0')) throw new Error();
        return content;
    } catch {
        throw new ToolError('INVALID_UTF8');
    }
}

function readPage(read, size, currentRevision, {
    offset = 0, length = MAX_READ_LINES, cursor, revision, bytePage = false, maxBytes = MAX_TEXT_READ_BYTES
} = {}) {
    if (revision !== undefined && revision !== currentRevision) throw new ToolError('PATH_CHANGED');
    const encoding = encodingOf(read, size, !bytePage);
    const { width, at, delimiter } = encoding;
    if (offset < 0) length = -offset;
    const start = cursor === 0 ? encoding.start : cursor ??
        (offset < 0 ? offsetFromEnd(read, size, encoding, length) : offsetFromStart(read, size, encoding, offset));
    if (start > size || start < encoding.start || start % width) throw new ToolError('INVALID_ARGUMENTS');

    // UTF-16 BMP characters can require three bytes in the UTF-8 response.
    const limit = width === 1 ? maxBytes : Math.floor(maxBytes / 3) * 2;
    const buffer = read(start, Math.min(limit + width, size - start));
    const isContinuation = index => index < buffer.length &&
        (width === 1 ? continuation(buffer[index]) : lowSurrogate(at(buffer, index)));
    if (isContinuation(0)) throw new ToolError(cursor === undefined ? 'INVALID_UTF8' : 'INVALID_ARGUMENTS');
    let end = Math.min(limit, buffer.length);
    let lines = 0;
    let lastLineEnd = 0;
    if (!bytePage) {
        for (let index = 0; index < end; index += width) {
            if (!delimiter(buffer, index)) continue;
            lastLineEnd = index + width;
            if (++lines === length) {
                end = lastLineEnd;
                break;
            }
        }
        if (start + end < size && lastLineEnd) end = lastLineEnd;
    }
    while (isContinuation(end)) end -= width;
    if (end > 0 && at(buffer, end - width) === 13 && at(buffer, end) === 10) end -= width;
    const content = (width === 2 ? decodeUTF16 : decodeText)(buffer.subarray(0, end));
    const next = start + end;
    const hasMore = next < size;
    return {
        content, size, offset: start, revision: currentRevision, has_more: hasMore,
        next_cursor: hasMore ? next : undefined,
        next_offset: hasMore && cursor === undefined && offset >= 0 && end === lastLineEnd && lines
            ? offset + lines : undefined
    };
}

export function readTextPage(name, options, { stat, isBinary } = {}) {
    return useFile(name, (read, size, info) => {
        const head = isBinary && read(0, Math.min(size, 4096));
        if (head && isBinary(head)) return null;
        const revision = revisionOf(identityOf(info) + ':' + info.size + ':' + info.mtimeNs + ':' + info.ctimeNs);
        const readPageBytes = (offset, length) => {
            if (head && offset + length <= head.length) return head.subarray(offset, offset + length);
            return read(offset, length);
        };
        return readPage(readPageBytes, size, revision, options);
    }, stat);
}

export function readBufferPage(bytes, options) {
    return readPage((offset, length) => bytes.subarray(offset, offset + length), bytes.length, revisionOf(bytes), options);
}

export function textLineCount(name) {
    return useFile(name, (read, size) => {
        const { start, width, delimiter } = encodingOf(read, size, true);
        let lines = 0;
        let endsInLineBreak = false;
        for (let position = start; position < size; position += scanBytes) {
            const count = Math.min(scanBytes, size - position);
            const chunk = read(position, Math.min(count + width, size - position));
            for (let index = 0; index < count; index += width) {
                endsInLineBreak = delimiter(chunk, index);
                if (endsInLineBreak) lines++;
            }
        }
        return lines + Number(size > start && !endsInLineBreak);
    });
}

export function readTextData(bytes) {
    return utf16BOM(bytes) ? decodeUTF16(bytes.subarray(2)) : decodeText(bytes);
}

export function encodeTextData(text, original) {
    return original && utf16BOM(original) ?
        Buffer.concat([Buffer.from([255, 254]), Buffer.from(text, 'utf16le')]) : Buffer.from(text);
}
