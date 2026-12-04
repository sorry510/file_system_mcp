import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { approveLocally } from './approval.js';
import { ToolError } from './tool-protocol.js';

export const DESKTOP_SNAPSHOT = 'desktop_snapshot';
export const DESKTOP_CLICK = 'desktop_click';
const MAX_REPLY_BYTES = 384 * 1024;
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function readDesktopConfig(env) {
    const helper = env.MAC_MCP_DESKTOP_HELPER;
    const bundleId = env.MAC_MCP_DESKTOP_BUNDLE_ID;
    const title = env.MAC_MCP_DESKTOP_WINDOW_TITLE;
    if (!helper && !bundleId && !title) return null;
    if (!helper || !isAbsolute(helper) || helper.includes('\0') ||
        !bundleId || !/^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(bundleId) ||
        !title?.trim() || Buffer.byteLength(title) > 512 || title.includes('\0')) {
        throw new Error('Set MAC_MCP_DESKTOP_HELPER to an absolute executable path and provide a bundle ID and exact window title.');
    }
    return { helper, bundleId, title };
}

export function createDesktop(config) {
    let helper;
    return {
        async call(tool, args, deadline, signal) {
            if (!config) throw new ToolError('DESKTOP_DISABLED');
            if (tool === DESKTOP_CLICK) {
                if (!idPattern.test(args.snapshot_id) || !idPattern.test(args.control_id)) {
                    throw new ToolError('INVALID_ARGUMENTS');
                }
                if (!helper) throw new ToolError('INVALID_SNAPSHOT');
            }
            await approveLocally({ tool, app: config.bundleId, window: config.title, ...args }, deadline, signal);
            if (tool === DESKTOP_CLICK && !helper) throw new ToolError('INVALID_SNAPSHOT');
            const timeout = deadline - Date.now() - 250;
            if (timeout <= 0 || signal.aborted) throw new ToolError('CALL_EXPIRED');
            if (!helper) {
                const started = startHelper(config, () => {
                    if (helper === started) helper = undefined;
                });
                helper = started;
            }
            return helper.request(tool, args, timeout);
        },
        close() { helper?.close(); }
    };
}

function startHelper(config, stopped) {
    const child = spawn(config.helper, [config.bundleId, config.title], {
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
        shell: false
    });
    let pending;
    let closed = false;

    function close() {
        if (closed) return;
        closed = true;
        stopped();
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (pending) {
            const { tool, reject, timer } = pending;
            pending = undefined;
            clearTimeout(timer);
            reject(new ToolError(tool === DESKTOP_CLICK ? 'OUTCOME_UNKNOWN' : 'DESKTOP_HELPER_FAILED'));
        }
    }
    child.once('error', close);
    child.once('close', close);
    child.stdin.on('error', close);
    child.stdout.on('error', close);
    child.stdout.on('data', chunk => {
        if (!pending || pending.bytes + chunk.length > MAX_REPLY_BYTES) {
            close();
            return;
        }
        pending.bytes += chunk.length;
        pending.chunks.push(chunk);
        const end = chunk.indexOf(10);
        if (end < 0) return;
        try {
            if (end !== chunk.length - 1) throw new Error();
            const { result, error } = JSON.parse(Buffer.concat(pending.chunks, pending.bytes).toString('utf8'));
            if (error === undefined ?
                !result || typeof result !== 'object' || Array.isArray(result) :
                result !== undefined || typeof error !== 'string' || !/^[A-Z_]{1,48}$/.test(error)) {
                throw new Error();
            }
            const { resolve, reject, timer } = pending;
            pending = undefined;
            clearTimeout(timer);
            if (error) reject(new ToolError(error));
            else resolve(result);
        } catch {
            close();
        }
    });

    return {
        request(tool, args, timeout) {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(close, timeout);
                pending = { tool, resolve, reject, timer, bytes: 0, chunks: [] };
                child.stdin.write(JSON.stringify({ tool, args }) + '\n');
            });
        },
        close
    };
}
