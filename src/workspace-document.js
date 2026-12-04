import { ToolError, MAX_READ_LINES, MAX_TEXT_READ_BYTES } from './tool-protocol.js';

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

export function jsonContent(content) {
    if (typeof content !== 'string') return content;
    try {
        return JSON.parse(content);
    } catch {
        throw new ToolError('INVALID_ARGUMENTS');
    }
}

// Keep offsets in document units: rows, XML lines or pages.
export async function documentPage(total, { offset = 0, length = MAX_READ_LINES }, unit, item, format = rows => rows.join('\n')) {
    const start = offset < 0 ? Math.max(0, total + offset) : Math.min(offset, total);
    const end = Math.min(total, start + (offset < 0 ? MAX_READ_LINES : length));
    const rows = [];
    let size = 0;
    let index = start;
    for (; index < end; index++) {
        const row = await item(index);
        const bytes = Buffer.byteLength(typeof row === 'string' ? row : JSON.stringify(row)) + 2;
        if (size + bytes > MAX_TEXT_READ_BYTES - 1024) {
            if (!rows.length) throw new ToolError('PAGE_ITEM_TOO_LARGE');
            break;
        }
        rows.push(row);
        size += bytes;
    }
    return {
        content: format(rows), unit, total_units: total, has_more: index < total,
        next_offset: index < total ? index : undefined
    };
}

export function exactReplace(text, wanted, replacement, expected = 1) {
    if (!wanted) throw new ToolError('INVALID_ARGUMENTS');
    const parts = [];
    let offset = 0;
    let count = 0;
    for (let next = text.indexOf(wanted); next >= 0; next = text.indexOf(wanted, offset)) {
        if (++count > expected) throw new ToolError('EDIT_CONFLICT');
        parts.push(text.slice(offset, next), replacement);
        offset = next + wanted.length;
    }
    if (count !== expected) throw new ToolError('EDIT_CONFLICT');
    parts.push(text.slice(offset));
    return { text: parts.join(''), replacements: count };
}
