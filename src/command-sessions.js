import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { planMacCommand } from './mac-command-policy.js';
import { isMacTaskRunnerAlive, killMacProcess, listMacProcesses } from './mac-processes.js';
import { commandEnvironment } from './mac-runtime.js';
import {
    ensurePrivateDirectory, isActiveTask, listTasks, loadTask, readTaskOutput, saveTaskState, taskEnded,
    taskReadCursor
} from './process-job-store.js';
import { MAX_MESSAGE_BYTES, ToolError } from './tool-protocol.js';

const workerPath = fileURLToPath(new URL('./mac-command-job.js', import.meta.url));
const maxActiveTasks = 4;
const maxWait = 50_000;
const startupWait = 10_000;

function remaining(deadline) {
    return Math.max(0, deadline - Date.now() - 250);
}

function checkDeadline(deadline, signal) {
    if (!remaining(deadline) || signal.aborted) throw new ToolError('CALL_EXPIRED');
}

function resultState(record, args = {}, start = 0) {
    return {
        task_id: record.task_id, pid: record.pid, type: record.type, shell: record.shell,
        status: record.status, exit_code: record.exit_code, started_at: record.started_at,
        ended_at: record.ended_at, runtimeMs: record.runtimeMs ?? Math.max(0, Date.now() - Date.parse(record.started_at)),
        output_bytes: record.output_bytes, earliest_cursor: 0,
        waiting_for_input: record.waiting_for_input, isBlocked: record.waiting_for_input,
        timeoutMs: record.timeoutMs, duration_ms: args.verbose_timing ? Math.round(performance.now() - start) : undefined
    };
}

function report(state, event, log) {
    if (state.pid) log({ event, pid: state.pid, task_id: state.task_id, status: state.status, output_bytes: state.output_bytes });
}

function requestTask(path, request, signal) {
    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
    return new Promise((resolve, reject) => {
        const socket = createConnection(path);
        let sent = false;
        let reply = '';
        const mutation = request.action !== 'status';
        const uncertain = () => new ToolError(sent && mutation ? 'OUTCOME_UNKNOWN' : 'CALL_EXPIRED');
        const abort = () => socket.destroy(uncertain());
        signal.addEventListener('abort', abort, { once: true });
        socket.setEncoding('utf8');
        socket.on('error', error => reject(sent && mutation && !(error instanceof ToolError) ? uncertain() : error));
        socket.once('connect', () => {
            if (signal.aborted) return abort();
            sent = true;
            socket.end(JSON.stringify(request) + '\n');
        });
        socket.on('data', chunk => {
            reply += chunk;
            if (Buffer.byteLength(reply) > MAX_MESSAGE_BYTES) socket.destroy(uncertain());
        });
        socket.once('end', () => {
            try {
                const message = JSON.parse(reply);
                if (typeof message.error === 'string') reject(new ToolError(message.error));
                else if (message.result) resolve(message.result);
                else reject(uncertain());
            } catch {
                reject(uncertain());
            }
        });
        socket.once('close', () => {
            signal.removeEventListener('abort', abort);
            reject(uncertain());
        });
    });
}

async function waitForState(store, state, predicate, wait, deadline, signal) {
    const limit = Math.min(maxWait, remaining(deadline));
    const time = Math.min(wait, limit);
    const until = performance.now() + time;
    while (isActiveTask(state) && !predicate(state) && performance.now() < until && !signal.aborted) {
        try {
            await delay(Math.min(50, Math.max(1, until - performance.now())), undefined, { signal });
        } catch {
            throw new ToolError('CALL_EXPIRED');
        }
        state = await loadTask(store, state.task_id) ?? state;
    }
    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
    const expired = time > 0 && isActiveTask(state) && !predicate(state) && performance.now() >= until;
    return {
        state, waitInfo: expired && time < wait ? { waitCapped: true, waitLimitMs: limit } :
            { waitCapped: false, waitExpired: expired }
    };
}

async function checkRunner(store, state, signal) {
    if (!isActiveTask(state) || (state.status === 'starting' && Date.now() - Date.parse(state.started_at) < startupWait)) {
        return state;
    }
    try {
        return await requestTask(store.socket(state.task_id), { action: 'status' },
            AbortSignal.any([signal, AbortSignal.timeout(750)]));
    } catch (error) {
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') return state;
        const latest = await loadTask(store, state.task_id) ?? state;
        if (!isActiveTask(latest)) return latest;
        if (await isMacTaskRunnerAlive(latest.runner_pid, state.task_id, signal)) return latest;
        const final = await loadTask(store, state.task_id);
        if (final && !isActiveTask(final)) return final;
        const ended = taskEnded(latest, 'failed', null);
        saveTaskState(store.directory(state.task_id), ended);
        return ended;
    }
}

function launchTask(store, state, plan, workspace) {
    const child = fork(workerPath, [state.task_id], {
        detached: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: commandEnvironment()
    });
    const directory = store.directory(state.task_id);
    const fail = () => {
        try { saveTaskState(directory, { ...taskEnded(state, 'failed', null), error: 'COMMAND_START_FAILED' }); }
        catch { /* The client can detect an unresponsive task on its next query. */ }
    };
    child.once('error', fail);
    child.send({ directory, socket: store.socket(state.task_id), state, plan, workspace }, error => {
        if (error) fail();
    });
    child.channel?.unref();
    child.unref();
}

export function createCommandSessions(workspace, store) {
    const trackedByConnection = new WeakMap();

    function monitorTask(state, signal, log) {
        if (signal.aborted || !isActiveTask(state)) return;
        let tracked = trackedByConnection.get(log);
        if (!tracked) {
            tracked = new Set();
            trackedByConnection.set(log, tracked);
        }
        const id = state.task_id;
        if (tracked.has(id)) return;
        tracked.add(id);
        async function follow() {
            let previous = state;
            try {
                while (!signal.aborted) {
                    await delay(500, undefined, { signal });
                    const current = await loadTask(store, id);
                    if (!current) return;
                    if (current.output_bytes > previous.output_bytes) report(current, 'process_output', log);
                    if (!isActiveTask(current)) {
                        report(current, `process_${current.status}`, log);
                        return;
                    }
                    previous = current;
                }
            } finally {
                tracked.delete(id);
            }
        }
        void follow().catch(() => {});
    }

    async function reply(state, args, start, deadline, signal, waitInfo = {}, advance = false) {
        const time = remaining(deadline);
        const readSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, time))]);
        return {
            ...resultState(state, args, start),
            ...await readTaskOutput(store.directory(state.task_id), state, args, readSignal, advance),
            ...waitInfo
        };
    }

    async function startTask(args, deadline, signal, log) {
        const start = performance.now();
        const virtual = args.command.trim() === 'node:local';
        const plan = virtual ? null : await planMacCommand(args.command, args.shell);
        ensurePrivateDirectory(store.root);
        ensurePrivateDirectory(store.sockets);
        const known = await listTasks(store);
        const live = await Promise.all(known.filter(isActiveTask).map(state => checkRunner(store, state, signal)));
        if (live.filter(isActiveTask).length >= maxActiveTasks) throw new ToolError('PROCESS_LIMIT');
        checkDeadline(deadline, signal);

        const state = {
            task_id: randomUUID(), pid: virtual ? known.reduce((lowest, task) => Math.min(lowest, task.pid), -999) - 1 : 0,
            status: 'starting', type: virtual ? 'node:local' : 'process', shell: plan?.executable,
            timeoutMs: virtual ? args.timeout_ms || 30_000 : undefined, started_at: new Date().toISOString(),
            ended_at: null, exit_code: null, output_bytes: 0, total_lines: 0, waiting_for_input: false
        };
        const directory = store.directory(state.task_id);
        ensurePrivateDirectory(directory);
        saveTaskState(directory, state);
        launchTask(store, state, plan, workspace);

        const ready = (await waitForState(store, state, item => item.status !== 'starting',
            startupWait, deadline, signal)).state;
        if (ready.status === 'starting') throw new ToolError('OUTCOME_UNKNOWN');
        if (!ready.pid && ready.error) throw new ToolError(ready.error);
        report({ ...ready, status: 'running' }, 'process_started', log);
        monitorTask(ready, signal, log);
        const { state: current, waitInfo } = await waitForState(store, ready, item => item.waiting_for_input,
            args.timeout_ms ?? 1000, deadline, signal);
        if (current.output_bytes) report(current, 'process_output', log);
        if (!isActiveTask(current)) report(current, `process_${current.status}`, log);
        return reply(current, args, start, deadline, signal, waitInfo);
    }

    async function findTask(args, signal) {
        if (args.task_id) {
            const state = await loadTask(store, args.task_id);
            return state && checkRunner(store, state, signal);
        }
        const matches = (await listTasks(store)).filter(state => state.pid === args.pid);
        if (matches.length > 1) throw new ToolError('PROCESS_ID_AMBIGUOUS');
        return matches.length ? checkRunner(store, matches[0], signal) : null;
    }

    return {
        async followActive(signal, log) {
            for (const state of await listTasks(store)) monitorTask(state, signal, log);
        },
        async call(tool, args, deadline, signal, log) {
            if (process.platform !== 'darwin') throw new ToolError('COMMAND_RUNTIME_UNAVAILABLE');
            checkDeadline(deadline, signal);
            if (tool === 'start_process') return startTask(args, deadline, signal, log);
            if (tool === 'list_processes') return listMacProcesses(signal);
            if (tool === 'list_sessions') {
                const records = await listTasks(store);
                const active = await Promise.all(records.filter(isActiveTask).map(state => checkRunner(store, state, signal)));
                const finished = records.filter(state => !isActiveTask(state));
                return { sessions: [...active.filter(isActiveTask),
                    ...(args.include_finished ? [...active.filter(state => !isActiveTask(state)), ...finished] : [])]
                    .slice(0, args.limit ?? 30).map(state => resultState(state)) };
            }

            const start = performance.now();
            const state = tool === 'kill_process' ? (await listTasks(store)).find(task =>
                task.pid === args.pid && isActiveTask(task)) : await findTask(args, signal);
            if (tool === 'kill_process' && !state) return killMacProcess(args.pid, deadline, signal);
            if (!state) throw new ToolError('PROCESS_NOT_FOUND');
            const directory = store.directory(state.task_id);
            if (tool === 'read_process_output') {
                const cursor = args.cursor ?? await taskReadCursor(directory);
                const waited = args.offset ? { state, waitInfo: {} } : await waitForState(store, state,
                    item => item.output_bytes > cursor, args.timeout_ms ?? 5000, deadline, signal);
                const current = await checkRunner(store, waited.state, signal);
                if (current.output_bytes > cursor) report(current, 'process_output', log);
                if (!isActiveTask(current)) report(current, `process_${current.status}`, log);
                return reply(current, args, start, deadline, signal, waited.waitInfo, true);
            }

            if (tool === 'interact_with_process' && !isActiveTask(state)) throw new ToolError('PROCESS_INPUT_CLOSED');
            if (!isActiveTask(state)) return resultState(state);
            checkDeadline(deadline, signal);
            const control = AbortSignal.any([signal, AbortSignal.timeout(remaining(deadline))]);
            if (tool === 'interact_with_process') {
                const result = await requestTask(store.socket(state.task_id),
                    { action: 'input', input: args.input, timeout_ms: args.timeout_ms, deadline }, control);
                const waitForPrompt = args.wait_for_prompt ?? state.waiting_for_input;
                const waited = state.type === 'node:local' ? { state: result.state, waitInfo: { script_timed_out: result.script_timed_out } } :
                    await waitForState(store, result.state, item => item.output_bytes > result.cursor &&
                        (!waitForPrompt || item.waiting_for_input), args.timeout_ms ?? 8000, deadline, signal);
                report(waited.state, 'process_input', log);
                if (waited.state.output_bytes > result.cursor) report(waited.state, 'process_output', log);
                if (!isActiveTask(waited.state)) report(waited.state, `process_${waited.state.status}`, log);
                return reply(waited.state, { ...args, cursor: result.cursor }, start, deadline, signal, waited.waitInfo);
            }
            const stopped = await requestTask(store.socket(state.task_id), { action: 'stop', deadline }, control);
            report(stopped, `process_${stopped.status}`, log);
            return resultState(stopped);
        }
    };
}
