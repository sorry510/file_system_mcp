import { closeSync, openSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startMacCommand } from './mac-runtime.js';
import { saveTaskState, taskEnded } from './process-job-store.js';
import { createProcessOutput } from './process-output.js';
import { MAX_MESSAGE_BYTES, ToolError } from './tool-protocol.js';

function listen(server, path) {
    return new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
        server.listen(path);
    });
}

function handleClient(socket, submit) {
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.setTimeout(60_000, () => socket.destroy());
    let input = '';
    function read(chunk) {
        input += chunk;
        if (Buffer.byteLength(input) > MAX_MESSAGE_BYTES) {
            socket.destroy();
            return;
        }
        const end = input.indexOf('\n');
        if (end === -1) return;
        socket.off('data', read);
        Promise.resolve().then(() => submit(JSON.parse(input.slice(0, end)))).then(
            result => socket.end(JSON.stringify({ result }) + '\n'),
            error => socket.end(JSON.stringify({ error: error instanceof ToolError ? error.message : 'COMMAND_FAILED' }) + '\n')
        );
    }
    socket.on('data', read);
}

async function runJob({ directory, socket, state: initial, plan, workspace }) {
    const logs = [];
    let state = { ...initial, runner_pid: process.pid };
    let transport;
    let timer;
    let stopReason;
    let finished;
    let nodeJob;
    let nodeAbort;
    let lastInput = 0;
    let newlineCount = 0;
    let endsInNewline = false;
    let logError = false;
    const virtual = state.type === 'node:local';
    const record = () => ({
        ...state, output_bytes: output.total, total_lines: newlineCount + Number(output.total > 0 && !endsInNewline),
        waiting_for_input: state.status === 'running' && (virtual ? !nodeJob : output.promptSince(lastInput))
    });
    const output = createProcessOutput(bytes => {
        writeFileSync(logs[2], bytes);
        for (const byte of bytes) if (byte === 10) newlineCount++;
        endsInNewline = bytes.at(-1) === 10;
    });

    function recordState() {
        clearTimeout(timer);
        timer = undefined;
        saveTaskState(directory, record());
    }

    async function logFailure() {
        if (logError) return;
        logError = true;
        if (transport) await transport.stop().catch(() => {});
    }

    function receive(chunk, stream) {
        if (logError) return;
        try {
            writeFileSync(logs[stream === 'stdout' ? 0 : 1], chunk);
            output.push(chunk, stream);
            timer ??= setTimeout(() => {
                try { recordState(); } catch { void logFailure(); }
            }, 100).unref();
        } catch {
            void logFailure();
        }
    }

    const server = createServer({ allowHalfOpen: true }, client => handleClient(client, submit));

    function finish(status, exitCode) {
        if (!['starting', 'running'].includes(state.status)) return record();
        try { output.finish(); } catch { logError = true; }
        state = taskEnded(state, logError ? 'failed' : status, exitCode);
        if (logError) state.error = 'PROCESS_STORE_ERROR';
        try {
            recordState();
            return record();
        } finally {
            for (const fd of logs) closeSync(fd);
            if (server.listening) server.close();
        }
    }

    async function stop() {
        stopReason = 'terminated';
        if (virtual) {
            nodeAbort?.abort();
            await nodeJob?.catch(() => {});
            return finish('terminated', state.exit_code);
        }
        if (!transport) throw new ToolError('DEVICE_BUSY');
        await transport.stop();
        return finished;
    }

    async function sendInput(value) {
        const stream = transport?.input;
        if (!stream || state.status !== 'running' || stopReason) throw new ToolError('PROCESS_INPUT_CLOSED');
        lastInput = output.total;
        if (value === '\x03') {
            if (!transport.interrupt()) throw new ToolError('PROCESS_INPUT_CLOSED');
        } else {
            if (!stream.writable || stream.destroyed || stream.writableEnded) throw new ToolError('PROCESS_INPUT_CLOSED');
            const text = /[\r\n]$/.test(value) ? value : value + '\n';
            await new Promise((resolve, reject) => {
                const done = error => error ? reject(new ToolError('OUTCOME_UNKNOWN')) : resolve();
                if (value === '\x04') stream.end(done);
                else stream.write(text, done);
            });
        }
        recordState();
        return { cursor: lastInput, state: record() };
    }

    async function runScript(value, timeout, deadline) {
        const cursor = output.total;
        state.exit_code = null;
        nodeAbort = new AbortController();
        const beforeSpawn = Math.max(1, deadline - Date.now());
        const signal = AbortSignal.any([nodeAbort.signal, AbortSignal.timeout(beforeSpawn)]);
        const processPlan = { executable: process.execPath, args: ['--input-type=module', '-'], node: true };
        try {
            transport = await startMacCommand({ plan: processPlan, signal, onData: receive });
            if (logError) await transport.stop();
            else transport.input.end(value);
            const time = Math.max(0, Math.min(timeout ?? state.timeoutMs, 50_000, deadline - Date.now() - 250));
            const timerControl = new AbortController();
            const clock = AbortSignal.any([timerControl.signal, nodeAbort.signal]);
            const timeoutSignal = Symbol();
            let exit;
            try {
                exit = await Promise.race([
                    transport.completed,
                    delay(time, timeoutSignal, { signal: clock }).catch(() => timeoutSignal)
                ]);
                if (exit === timeoutSignal) await transport.stop();
            } finally {
                timerControl.abort();
            }
            state.exit_code = exit === timeoutSignal ? await transport.completed : exit;
            if (logError) {
                finish('failed', state.exit_code);
                throw new ToolError('PROCESS_STORE_ERROR');
            }
            return { cursor, script_timed_out: exit === timeoutSignal };
        } finally {
            transport = undefined;
            nodeAbort = undefined;
        }
    }

    async function submit({ action, input, deadline, timeout_ms: timeout }) {
        if (action === 'status') return record();
        if (!Number.isSafeInteger(deadline) || Date.now() >= deadline) throw new ToolError('CALL_EXPIRED');
        if (action === 'stop') return stop();
        if (action !== 'input' || typeof input !== 'string' || state.status !== 'running' || stopReason) {
            throw new ToolError('PROCESS_INPUT_CLOSED');
        }
        if (!virtual) return sendInput(input);
        if (nodeJob) throw new ToolError('DEVICE_BUSY');
        nodeJob = runScript(input, timeout, deadline);
        let result;
        try {
            result = await nodeJob;
        } finally {
            nodeJob = undefined;
            recordState();
        }
        return { ...result, state: record() };
    }

    const shutdown = () => { void stop().catch(() => {}); };
    try {
        for (const name of ['stdout.log', 'stderr.log', 'output.log']) {
            logs.push(openSync(join(directory, name), 'ax', 0o600));
        }
        await listen(server, socket);
        process.once('SIGTERM', shutdown);
        process.once('SIGINT', shutdown);
        if (!virtual) {
            transport = await startMacCommand({ plan, workspace, signal: AbortSignal.timeout(5000), onData: receive });
            state.pid = transport.pid;
        }
        state.status = 'running';
        recordState();
        if (!virtual) {
            finished = transport.completed.then(code => finish(stopReason ?? (code === null ? 'failed' : 'exited'), code));
            if (logError) await transport.stop();
            await finished;
        }
    } catch (error) {
        await transport?.stop().catch(() => {});
        state.error ??= error instanceof ToolError ? error.message : 'COMMAND_START_FAILED';
        finish('failed', null);
    }
}

process.once('message', job => {
    if (process.connected) process.disconnect();
    void runJob(job).catch(() => { process.exitCode = 1; });
});
