import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';

export function readRemoteConfig(env) {
    const url = URL.parse(env.MAC_MCP_URL ?? '');
    if (!url || url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
        throw new Error('MAC_MCP_URL must be a wss:// URL without credentials, a query, or a fragment.');
    }

    const deviceKey = env.MAC_MCP_DEVICE_KEY?.trim();
    if (!deviceKey || !/^[A-Za-z0-9._~+/-]+=*$/.test(deviceKey)) {
        throw new Error('MAC_MCP_DEVICE_KEY must be a valid bearer credential.');
    }

    return { url, deviceKey };
}

export async function runRemote(config, signal) {
    const probeMarker = randomUUID();
    let retryDelay = 1_000;

    while (!signal.aborted) {
        const wasConnected = await connect(config, probeMarker, signal);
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
}

function connect({ url, deviceKey }, probeMarker, signal) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, {
            headers: { Authorization: `Bearer ${deviceKey}` },
            followRedirects: false,
            rejectUnauthorized: true,
            handshakeTimeout: 10_000,
            maxPayload: 64 * 1024,
            perMessageDeflate: false
        });

        let wasConnected = false;
        let handshakeFailure;
        let heartbeat;
        let waitingForPong = false;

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
            socket.send(JSON.stringify({ type: 'ready' }));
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

        socket.on('message', (data, isBinary) => {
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

            const response = respondToCall(call, probeMarker);
            if (response) socket.send(JSON.stringify(response));
        });

        socket.once('close', () => {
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

function respondToCall(call, probeMarker) {
    if (call?.type !== 'call' || typeof call.id !== 'string' || call.id.length === 0 || call.id.length > 128) {
        return;
    }

    const envelope = { type: 'result', id: call.id };
    if (!Number.isSafeInteger(call.expires_at)) {
        return { ...envelope, error: { code: 'INVALID_ARGUMENTS' } };
    }
    if (call.expires_at <= Date.now()) {
        return { ...envelope, error: { code: 'CALL_EXPIRED' } };
    }
    if (call.tool !== 'mac_ping') {
        return { ...envelope, error: { code: 'UNSUPPORTED_TOOL' } };
    }
    if (!call.args || typeof call.args !== 'object' || Array.isArray(call.args) || Object.keys(call.args).length > 0) {
        return { ...envelope, error: { code: 'INVALID_ARGUMENTS' } };
    }

    return {
        ...envelope,
        result: { status: 'ok', platform: process.platform, marker: probeMarker }
    };
}
