import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { createCommandSessions } from './command-sessions.js';
import { createDesktop, DESKTOP_CLICK, DESKTOP_SNAPSHOT, readDesktopConfig } from './desktop.js';
import { isProcessTool, validProcessArguments } from './process-arguments.js';
import { taskStorage } from './process-job-store.js';
import { MAX_MESSAGE_BYTES, ToolError } from './tool-protocol.js';
import { isWorkspaceTool, validWorkspaceArguments } from './workspace-arguments.js';
import { createWorkspaceTools } from './workspace.js';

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
        url, deviceKey, workspacePath: env.MAC_MCP_WORKSPACE,
        desktop: readDesktopConfig(env)
    };
}

export async function runRemote(config, signal) {
    const probeMarker = randomUUID();
    const storage = taskStorage(config.url);
    const workspace = await createWorkspaceTools({ ...config, taskStoragePath: storage.root });
    const commands = createCommandSessions(workspace.readScope, storage);
    const desktop = createDesktop(config.desktop);
    const calls = createCallResponder({ probeMarker, workspace, commands, desktop });
    let retryDelay = 1_000;

    try {
        while (!signal.aborted) {
            const connectedFor = await connect(config, probeMarker, calls.respond, commands.followActive, signal);
            desktop.close();
            workspace.disconnect();
            await calls.waitForIdle();
            if (signal.aborted) return;
            if (connectedFor >= 45_000) retryDelay = 1_000;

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
        workspace.close();
        await calls.waitForIdle();
    }
}

const toolProtocolVersion = 3;
const heartbeatEvery = 15_000;
const heartbeatIdle = 45_000;

function connect({ url, deviceKey }, probeMarker, respond, followActive, signal) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, {
            headers: { Authorization: `Bearer ${deviceKey}` },
            followRedirects: false,
            rejectUnauthorized: true,
            handshakeTimeout: 10_000,
            maxPayload: MAX_MESSAGE_BYTES,
            perMessageDeflate: false
        });

        const connectionID = randomUUID();
        let connectedAt;
        let lastInbound;
        let closeSource = 'peer_or_transport';
        let handshakeFailure;
        let heartbeat;
        const connection = new AbortController();
        const requestSignal = AbortSignal.any([signal, connection.signal]);
        const log = event => {
            if (!requestSignal.aborted && socket.readyState === WebSocket.OPEN && socket.bufferedAmount < MAX_MESSAGE_BYTES) {
                socket.send(JSON.stringify({ type: 'log', log: event }));
            }
        };

        const stop = () => {
            closeSource = 'client_shutdown';
            socket.terminate();
        };
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();

        socket.once('unexpected-response', (_request, response) => {
            const status = response.statusCode;
            closeSource = `http_${status}`;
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
                if (closeSource === 'peer_or_transport') {
                    closeSource = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'transport_error';
                }
            }
        });

        socket.once('open', () => {
            connectedAt = lastInbound = performance.now();
            socket.send(JSON.stringify({
                type: 'ready', tool_protocol_version: toolProtocolVersion, native_commands: true, shell_commands: true, durable_tasks: true,
                connection_id: connectionID
            }));
            console.log(`Connected to the MCP gateway. Connection ID: ${connectionID}. Probe marker: ${probeMarker}`);
            void followActive(requestSignal, log).catch(() => {});

            heartbeat = setInterval(() => {
                if (performance.now() - lastInbound >= heartbeatIdle) {
                    closeSource = 'heartbeat_idle';
                    socket.terminate();
                    return;
                }
                if (socket.readyState === WebSocket.OPEN) socket.ping();
            }, heartbeatEvery);
        });
        const touch = () => { lastInbound = performance.now(); };
        socket.on('pong', touch);
        socket.on('ping', touch);

        socket.on('message', async (data, isBinary) => {
            if (signal.aborted || socket.readyState !== WebSocket.OPEN) return;
            touch();
            if (isBinary) {
                closeSource = 'unexpected_binary';
                socket.close(1003, 'JSON text expected');
                return;
            }

            let call;
            try {
                call = JSON.parse(data.toString());
            } catch {
                closeSource = 'invalid_json';
                socket.close(1007, 'Invalid JSON');
                return;
            }

            const response = await respond(call, requestSignal, log);
            if (response && !signal.aborted && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify(response));
            }
        });

        socket.once('close', code => {
            connection.abort();
            clearInterval(heartbeat);
            signal.removeEventListener('abort', stop);
            const connectedFor = connectedAt === undefined ? 0 : Math.round(performance.now() - connectedAt);
            if (!signal.aborted) {
                console.error(`${new Date().toISOString()} WebSocket disconnected id=${connectionID} close_code=${code} source=${closeSource} connected_ms=${connectedFor}`);
            }
            if (handshakeFailure && !signal.aborted) {
                reject(handshakeFailure);
                return;
            }
            resolve(connectedFor);
        });
    });
}

const toolArguments = new Map([
    ['mac_ping', []],
    [DESKTOP_SNAPSHOT, []],
    [DESKTOP_CLICK, ['snapshot_id', 'control_id']]
]);

function createCallResponder({ probeMarker, workspace, commands, desktop }) {
    let pending;
    async function execute(call, signal, log) {
        if (call.tool === 'mac_ping') {
            return { status: 'ok', platform: process.platform, marker: probeMarker };
        }
        if (isProcessTool(call.tool)) return commands.call(call.tool, call.args, call.expires_at, signal, log);
        if (call.tool === DESKTOP_SNAPSHOT || call.tool === DESKTOP_CLICK) {
            return desktop.call(call.tool, call.args, call.expires_at, signal);
        }
        return workspace.call(call.tool, call.args, call.expires_at, signal);
    }

    return {
        async respond(call, signal, log) {
            if (call?.type !== 'call' || typeof call.id !== 'string' || !call.id || call.id.length > 128) return;
            const envelope = { type: 'result', id: call.id };
            const failure = code => ({ ...envelope, error: { code } });
            if (!Number.isSafeInteger(call.expires_at)) return failure('INVALID_ARGUMENTS');
            if (call.expires_at <= Date.now() || signal.aborted) return failure('CALL_EXPIRED');

            const expected = toolArguments.get(call.tool);
            const fileTool = isWorkspaceTool(call.tool);
            const processTool = isProcessTool(call.tool);
            if (!expected && !fileTool && !processTool) return failure('UNSUPPORTED_TOOL');
            if (!call.args || typeof call.args !== 'object' || Array.isArray(call.args)) {
                return failure('INVALID_ARGUMENTS');
            }
            let valid;
            if (fileTool) valid = validWorkspaceArguments(call.tool, call.args);
            else if (processTool) valid = validProcessArguments(call.tool, call.args);
            else valid = Object.keys(call.args).length === expected.length &&
                expected.every(name => Object.hasOwn(call.args, name) && typeof call.args[name] === 'string');
            if (!valid) return failure('INVALID_ARGUMENTS');
            if (pending) return failure('DEVICE_BUSY');

            // One execution slot is shared by the current socket and its replacements.
            pending = execute(call, signal, log).then(result => ({ ...envelope, result })).catch(error => {
                if (error instanceof ToolError) return failure(error.message);
                if (call.tool === DESKTOP_SNAPSHOT) return failure('DESKTOP_HELPER_FAILED');
                if (call.tool === DESKTOP_CLICK) return failure('OUTCOME_UNKNOWN');
                return failure(processTool ? 'COMMAND_FAILED' : 'FILE_IO_ERROR');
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
