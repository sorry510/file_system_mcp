import {
    MAX_BATCH_FILES, MAX_CONTENT_BYTES, MAX_DIRECTORY_SCAN_ENTRIES, MAX_EDIT_REPLACEMENTS, MAX_LIST_DEPTH,
    MAX_SEARCH_CONTEXT, MAX_SEARCH_MATCHES, MAX_SEARCH_PAGE, MAX_SEARCH_WORK_MS, MAX_WRITE_INPUT_BYTES
} from './tool-protocol.js';

const integer = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const maxOffset = Number.MAX_SAFE_INTEGER;
const string = (max, min = 1) => value => typeof value === 'string' && value.isWellFormed() &&
    !value.includes('\0') && Buffer.byteLength(value) >= min && Buffer.byteLength(value) <= max;
const oneOf = (...options) => value => options.includes(value);
const boolean = value => typeof value === 'boolean';
const path = value => typeof value === 'string';
const content = string(MAX_CONTENT_BYTES, 0);
const writeContent = string(MAX_WRITE_INPUT_BYTES, 0);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const structured = value => Buffer.byteLength(JSON.stringify(value)) <= MAX_WRITE_INPUT_BYTES;
const revision = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const origin = oneOf('ui', 'llm');
const searchRows = MAX_SEARCH_MATCHES * (2 * MAX_SEARCH_CONTEXT + 1);
const sessionId = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

const fileArguments = new Map([
    ['read_file', [{ path }, {
        offset: integer(-maxOffset, maxOffset), length: integer(1, maxOffset),
        cursor: integer(0, maxOffset), revision, origin, isUrl: boolean, sheet: string(512), range: string(512), options: object
    }]],
    ['list_files', [{ path }]],
    ['list_directory', [{ path }, {
        depth: integer(1, MAX_LIST_DEPTH), offset: integer(1, MAX_DIRECTORY_SCAN_ENTRIES), revision, origin
    }]],
    ['get_file_info', [{ path }]],
    ['workspace_directory_page', [{ path }, { offset: integer(1, MAX_DIRECTORY_SCAN_ENTRIES), revision }]],
    ['workspace_file_preview', [{ path }, { offset: integer(1, maxOffset), revision }]],
    ['workspace_save_markdown', [{ path, content, revision }]],
    ['read_multiple_files', [{ paths: value => Array.isArray(value) && value.length >= 1 &&
        value.length <= MAX_BATCH_FILES && value.every(path) }]],
    ['write_file', [{ path, content: writeContent }, { mode: oneOf('rewrite', 'append'), origin }]],
    ['write_pdf', [{ path, content: value => (typeof value === 'string' || Array.isArray(value)) && structured(value) },
        { outputPath: path, options: object }]],
    ['edit_block', [{ file_path: path }, {
        old_string: string(MAX_WRITE_INPUT_BYTES, 0), new_string: writeContent, range: string(512, 0),
        content: structured, options: object, expected_replacements: integer(1, MAX_EDIT_REPLACEMENTS), origin
    }]],
    ['move_file', [{ source: path, destination: path }]],
    ['create_directory', [{ path }]],
    ['start_search', [{ path, pattern: string(512) }, {
        searchType: oneOf('files', 'content'), filePattern: string(512, 0), ignoreCase: boolean,
        maxResults: integer(0, MAX_SEARCH_MATCHES), includeHidden: boolean, contextLines: integer(0, MAX_SEARCH_CONTEXT),
        timeout_ms: integer(0, MAX_SEARCH_WORK_MS), earlyTermination: boolean, literalSearch: boolean, origin
    }]],
    ['get_more_search_results', [{ sessionId }, { offset: integer(-searchRows, searchRows), length: integer(1, MAX_SEARCH_PAGE) }]],
    ['stop_search', [{ sessionId }]],
    ['list_searches', [{}]]
]);

export function isWorkspaceTool(tool) {
    return fileArguments.has(tool);
}

const localReads = new Set([
    'list_files', 'list_directory', 'get_file_info', 'read_multiple_files', 'workspace_directory_page', 'workspace_file_preview'
]);

export function isLocalWorkspaceRead(tool, args) {
    return localReads.has(tool) || (tool === 'read_file' && !args.isUrl);
}

export function validWorkspaceArguments(tool, args) {
    const [required, optional = {}] = fileArguments.get(tool);
    for (const name of Object.keys(required)) {
        if (!Object.hasOwn(args, name) || !required[name](args[name])) return false;
    }
    for (const [name, value] of Object.entries(args)) {
        if (Object.hasOwn(required, name)) continue;
        if (!Object.hasOwn(optional, name) || !optional[name](value)) return false;
    }
    if ((tool === 'list_directory' || tool === 'workspace_directory_page' || tool === 'workspace_file_preview') &&
        (args.offset === undefined) !== (args.revision === undefined)) return false;
    if (tool === 'read_file' && args.cursor !== undefined && args.offset !== undefined) return false;
    if (tool !== 'edit_block') return true;
    if (args.range) return args.content !== undefined && args.content !== '';
    return !!args.old_string && args.new_string !== undefined &&
        Buffer.byteLength(args.old_string) + Buffer.byteLength(args.new_string) <= MAX_WRITE_INPUT_BYTES;
}
