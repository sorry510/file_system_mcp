export const MAX_CONTENT_BYTES = 8 * 1024;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const MAX_LIST_ENTRIES = 64;
export const MAX_IMAGE_BYTES = 256 * 1024;
export const MAX_PAGED_FILE_BYTES = 1024 * 1024;
export const MAX_READ_LINES = 1_000;
export const MAX_DIRECTORY_SCAN_ENTRIES = 10_000;
export const MAX_LIST_DEPTH = 4;
export const MAX_BATCH_FILES = 8;
export const MAX_BATCH_BYTES = 384 * 1024;
export const MAX_EDIT_REPLACEMENTS = 100;
export const MAX_SEARCH_MATCHES = 200;
export const MAX_SEARCH_PAGE = 100;
export const MAX_SEARCH_WORK_MS = 8_000;
export const MAX_SEARCH_CONTEXT = 5;

export class ToolError extends Error {}

export function pathParts(value, allowRoot) {
    if (allowRoot && value === '.') return [];
    if (typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > 512 ||
        value.includes('\0') || value.includes('\\')) {
        throw new ToolError('INVALID_PATH');
    }
    const parts = value.split('/');
    if (parts.some(part => part === '' || part === '.' || part === '..')) {
        throw new ToolError('INVALID_PATH');
    }
    return parts;
}

export function identityOf(stat) {
    return `${stat.dev}:${stat.ino}`;
}
