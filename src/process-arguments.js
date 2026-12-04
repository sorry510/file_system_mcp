import { MAX_CONTENT_BYTES } from './tool-protocol.js';

const integer = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const boolean = value => typeof value === 'boolean';
const input = value => typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && Buffer.byteLength(value) <= MAX_CONTENT_BYTES;
const pid = integer(1, 2147483647);
const wait = { timeout_ms: integer(0, 10_000), verbose_timing: boolean };
const tools = new Map([
    ['start_process', [{ command: value => input(value) && value.trim().length > 0 }, {
        ...wait, origin: value => value === 'ui' || value === 'llm'
    }]],
    ['read_process_output', [{ pid }, {
        ...wait, offset: integer(-2147483647, 2147483647), length: integer(1, 1000), cursor: integer(0, Number.MAX_SAFE_INTEGER)
    }]],
    ['interact_with_process', [{ pid, input }, { ...wait, wait_for_prompt: boolean }]],
    ['force_terminate', [{ pid }]],
    ['list_sessions', [{}]]
]);

export function isProcessTool(tool) {
    return tools.has(tool);
}

export function validProcessArguments(tool, args) {
    const [required, optional = {}] = tools.get(tool);
    for (const name of Object.keys(required)) {
        if (!Object.hasOwn(args, name) || !required[name](args[name])) return false;
    }
    for (const [name, value] of Object.entries(args)) {
        if (Object.hasOwn(required, name)) continue;
        if (!Object.hasOwn(optional, name) || !optional[name](value)) return false;
    }
    return tool !== 'read_process_output' || args.cursor === undefined || !args.offset;
}
