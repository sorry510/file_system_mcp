import { StringDecoder } from 'node:string_decoder';
import { MAX_CONTENT_BYTES } from './tool-protocol.js';

const historyBytes = 128 * 1024;
const newline = 10;

function nextCharacter(bytes, index) {
    while (index < bytes.length && (bytes[index] & 0xc0) === 0x80) index++;
    return index;
}

function afterLines(bytes, start, lines) {
    let cursor = start;
    for (let index = 0; index < lines; index++) {
        const lineEnd = bytes.indexOf(newline, cursor);
        if (lineEnd === -1) return bytes.length;
        cursor = lineEnd + 1;
    }
    return cursor;
}

function tailStart(bytes, lines) {
    let end = bytes.length;
    if (bytes[end - 1] === newline) end--;
    for (let index = 0; index < lines; index++) {
        if (end <= 0) return 0;
        end = bytes.lastIndexOf(newline, end - 1);
    }
    return end + 1;
}

export function createProcessOutput() {
    const decoder = new StringDecoder('utf8');
    let buffer = Buffer.alloc(0);
    let oldest = 0;
    let oldestLine = 0;
    let readCursor = 0;
    let ended = false;

    function append(text) {
        if (!text) return;
        const combined = Buffer.concat([buffer, Buffer.from(text)]);
        const drop = nextCharacter(combined, Math.max(0, combined.length - historyBytes));
        for (let index = 0; index < drop; index++) if (combined[index] === newline) oldestLine++;
        oldest += drop;
        buffer = drop === 0 ? combined : Buffer.from(combined.subarray(drop));
    }

    return {
        push(chunk) { if (!ended) append(decoder.write(chunk)); },
        finish() {
            if (ended) return;
            ended = true;
            append(decoder.end());
        },
        get total() { return oldest + buffer.length; },
        get oldest() { return oldest; },
        promptSince(cursor) {
            const start = Math.max(0, cursor - oldest, buffer.length - 512);
            return /(?:[>$#%:]\s*|\?\s*)$/.test(buffer.subarray(start).toString('utf8'));
        },
        page({ offset = 0, cursor, length = 1000 }, advance = false) {
            const incremental = cursor === undefined && offset === 0;
            const wanted = cursor ?? readCursor;
            let start;
            let truncated;
            if (offset < 0) {
                const tail = tailStart(buffer, -offset);
                start = nextCharacter(buffer, Math.max(tail, buffer.length - MAX_CONTENT_BYTES));
                truncated = start > tail || (oldest > 0 && tail === 0);
            } else if (offset > 0) {
                start = afterLines(buffer, 0, Math.max(0, offset - oldestLine));
                truncated = offset < oldestLine;
            } else {
                start = nextCharacter(buffer, Math.min(buffer.length, Math.max(0, wanted - oldest)));
                truncated = wanted < oldest;
            }

            const stop = offset < 0 ? buffer.length : afterLines(buffer, start, length);
            let end = Math.min(stop, start + MAX_CONTENT_BYTES);
            while (end > start && end < buffer.length && (buffer[end] & 0xc0) === 0x80) end--;
            const nextCursor = oldest + end;
            if (incremental && advance) readCursor = nextCursor;
            return {
                output: buffer.subarray(start, end).toString('utf8'), cursor: oldest + start, next_cursor: nextCursor,
                truncated, has_more: end < buffer.length
            };
        }
    };
}
