import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createDesktop, DESKTOP_CLICK, DESKTOP_SNAPSHOT, readDesktopConfig } from './desktop.js';
import { loadTask, runTask } from './task.js';
import { MAX_LIST_DEPTH, MAX_MESSAGE_BYTES, MAX_PAGED_FILE_BYTES, MAX_READ_LINES, ToolError } from './tool-protocol.js';
import { loadWorkspace, workspaceCall } from './workspace.js';

export function readRemoteConfig(env) {
    const url = URL.parse(env.MAC_MCP_URL ?? '');
    if (!url || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
        throw new Error('MAC_MCP_URL must be a wss:// URL without credentials, a query, or a fragment.');
    }

    const deviceKey = env.MAC_MCP_DEVICE_KEY?.trim();
    if (!deviceKey || !/^[A-Za-z0-9._~+/-]+=*$/.test(deviceKey)) {
        throw new Error('MAC_MCP_DEVICE_KEY must be a valid bearer credential.');
    }

    return {
        url, deviceKey, workspacePath: env.MAC_MCP_WORKSPACE, taskFile: env.MAC_MCP_TASK_FILE,
        desktop: readDesktopConfig(env)
    };
}

export async function runRemote(config, signal) {
    const probeMarker = randomUUID();
    const workspace = await loadWorkspace(config.workspacePath);
    const task = await loadTask(config.taskFile);
    const desktop = createDesktop(config.desktop);
    const calls = createCallResponder({ probeMarker, workspace, task, desktop });
    let retryDelay = 1_000;

    try {
        while (!signal.aborted) {
            const wasConnected = await connect(config, probeMarker, calls.respond, signal);
            desktop.close();
            if (signal.aborted) return;
            if (wasConnected) retryDelay = 1_000;

            console.error(`Reconnecting in ${retryDelay / 1_000}s.`);
            try {
                await delay(retryDelay, undefined, { signal });
            } catch (error) {
                if (signal.aborted) return;
                throw error;
            }
            retryDelay = Math.min(retryDelay * 2, 30_000);
        }
    } finally {
        desktop.close();
        await calls.waitForIdle();
    }
}

function connect({ url, deviceKey }, probeMarker, respond, signal) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, {
            headers: { Authorization: `Bearer ${deviceKey}` },
            followRedirects: false,
            rejectUnauthorized: true,
            handshakeTimeout: 10_000,
            maxPayload: MAX_MESSAGE_BYTES,
            perMessageDeflate: false
        });

        let wasConnected = false;
        let handshakeFailure;
        let heartbeat;
        let waitingForPong = false;
        const connection = new AbortController();
        const requestSignal = AbortSignal.any([signal, connection.signal]);

        const stop = () => socket.terminate();
        signal.addEventListener('abort', stop, { once: true });

        socket.once('unexpected-response', (_request, response) => {
            const status = response.statusCode;
            if (status === 401 || status === 403) {
                handshakeFailure = new Error('The gateway rejected the device credential.');
            } else if (status === 404) {
                handshakeFailure = new Error('The gateway did not find the device endpoint. Check MAC_MCP_URL.');
            }
            response.destroy();
            socket.terminate();
        });

        socket.on('error', (error) => {
            if (!signal.aborted && !handshakeFailure) {
                console.error(`WebSocket connection error (${error.code ?? 'unknown'}).`);
            }
        });

        socket.once('open', () => {
            wasConnected = true;
            socket.send(JSON.stringify({ type: 'ready', local_approval: true }));
            console.log(`Connected to the MCP gateway. Probe marker: ${probeMarker}`);

            heartbeat = setInterval(() => {
                if (waitingForPong) {
                    socket.terminate();
                    return;
                }
                waitingForPong = true;
                socket.ping();
            }, 20_000);
        });
        socket.on('pong', () => { waitingForPong = false; });

        socket.on('message', async (data, isBinary) => {
            if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
            if (isBinary) {
                socket.close(1003, 'JSON text expected');
                return;
            }

            let call;
            try {
                call = JSON.parse(data.toString());
            } catch {
                socket.close(1007, 'Invalid JSON');
                return;
            }

            const response = await respond(call, requestSignal);
            if (response && !signal.aborted && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(response));
            }
        });

        socket.once('close', () => {
            connection.abort();
            clearInterval(heartbeat);
            signal.removeEventListener('abort', stop);
            if (handshakeFailure && !signal.aborted) {
                reject(handshakeFailure);
                return;
            }
            resolve(wasConnected);
        });
    });
}

const toolArguments = new Map([
    ['mac_ping', []],
    ['read_file', ['path']],
    ['list_files', ['path']],
    ['list_directory', ['path']],
    ['get_file_info', ['path']],
    ['run_task', ['name']],
    [DESKTOP_SNAPSHOT, []],
    [DESKTOP_CLICK, ['snapshot_id', 'control_id']]
]);

function validFileOption(tool, name, value) {
    if (!Number.isSafeInteger(value)) return false;
    if (tool === 'read_file') {
        if (name === 'offset') return Math.abs(value) <= MAX_PAGED_FILE_BYTES;
        return name === 'length' && value >= 1 && value <= MAX_READ_LINES;
    }
    return tool === 'list_directory' && name === 'depth' && value >= 1 && value <= MAX_LIST_DEPTH;
}

function createCallResponder({ probeMarker, workspace, task, desktop }) {
    let pending;
    async function execute(call, signal) {
        if (call.tool === 'mac_ping') {
            return { status: 'ok', platform: process.platform, marker: probeMarker };
        }
        if (call.tool === 'run_task') {
            return runTask(task, call.args.name, call.expires_at, signal);
        }
        if (call.tool === DESKTOP_SNAPSHOT || call.tool === DESKTOP_CLICK) {
            return desktop.call(call.tool, call.args, call.expires_at, signal);
        }
        return workspaceCall(workspace, call.tool, call.args, call.expires_at, signal);
    }

    return {
        async respond(call, signal) {
            if (call?.type !== 'call' || typeof call.id !== 'string' || !call.id || call.id.length > 128) return;
            const envelope = { type: 'result', id: call.id };
            const failure = code => ({ ...envelope, error: { code } });
            if (!Number.isSafeInteger(call.expires_at)) return failure('INVALID_ARGUMENTS');
            if (call.expires_at <= Date.now() || signal.aborted) return failure('CALL_EXPIRED');

            const expected = toolArguments.get(call.tool);
            if (!expected) return failure('UNSUPPORTED_TOOL');
            if (!call.args || typeof call.args !== 'object' || Array.isArray(call.args)) {
                return failure('INVALID_ARGUMENTS');
            }
            if (expected.some(name => !Object.hasOwn(call.args, name) || typeof call.args[name] !== 'string') ||
                Object.keys(call.args).some(name => !expected.includes(name) &&
                    !validFileOption(call.tool, name, call.args[name]))) {
                return failure('INVALID_ARGUMENTS');
            }
            if (pending) return failure('DEVICE_BUSY');

            // One execution slot is shared by the current socket and its replacements.
            pending = execute(call, signal).then(result => ({ ...envelope, result })).catch(error => {
                if (error instanceof ToolError) return failure(error.message);
                if (call.tool === DESKTOP_SNAPSHOT) return failure('DESKTOP_HELPER_FAILED');
                if (call.tool === DESKTOP_CLICK) return failure('OUTCOME_UNKNOWN');
                return failure(call.tool === 'run_task' ? 'TASK_START_FAILED' : 'FILE_IO_ERROR');
            });
            try {
                return await pending;
            } finally {
                pending = undefined;
            }
        },
        async waitForIdle() {
            await pending;
        }
    };
}
