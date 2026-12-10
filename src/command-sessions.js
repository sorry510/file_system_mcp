import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { approveLocally } from './approval.js';
import { planMacCommand } from './mac-command-policy.js';
import { killMacProcess, listMacProcesses } from './mac-processes.js';
import { startMacCommand } from './mac-runtime.js';
import { createProcessOutput } from './process-output.js';
import { ToolError } from './tool-protocol.js';

const maxSessions = 4;
const processLifetime = 30 * 60_000;
const completedLifetime = 5 * 60_000;
const defaultWait = 1000;
const maxWait = 50_000;

function stateOf(session) {
    const waiting = session.status === 'running' &&
        (session.type === 'node:local' || session.output.promptSince(session.lastInputCursor ?? 0));
    return {
        pid: session.pid, status: session.status, exit_code: session.exitCode,
        output_bytes: session.output.total, earliest_cursor: session.output.oldest,
        type: session.type, shell: session.shell, runtimeMs: Math.round(performance.now() - session.startedAt),
        waiting_for_input: waiting, isBlocked: waiting, timeoutMs: session.nodeTimeout
    };
}

function timedState(session, args, start) {
    const state = stateOf(session);
    if (args.verbose_timing) state.duration_ms = Math.round(performance.now() - start);
    return state;
}

function report(session, event) {
    session.log({ event, pid: session.pid, status: session.status, output_bytes: session.output.total });
}

function remaining(deadline) {
    return Math.max(0, deadline - Date.now() - 250);
}

async function waitFor(session, predicate, wait, deadline, signal) {
    const limit = Math.min(maxWait, remaining(deadline));
    const time = Math.min(wait, limit);
    let expired = false;
    if (time > 0 && !signal.aborted && session.status === 'running' && !predicate()) {
        expired = await new Promise(resolve => {
            function finish(timedOut = false) {
                clearTimeout(timer);
                session.events.removeListener('update', check);
                signal.removeEventListener('abort', abort);
                resolve(timedOut);
            }
            function check() {
                if (session.status !== 'running' || predicate()) finish();
            }
            const abort = () => finish();
            const timer = setTimeout(() => finish(true), time);
            session.events.on('update', check);
            signal.addEventListener('abort', abort, { once: true });
        });
    }
    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
    if (expired && time < wait) return { waitCapped: true, waitLimitMs: limit };
    return { waitCapped: false, waitExpired: expired };
}

function writeInput(session, input, deadline, signal) {
    const time = remaining(deadline);
    if (!time || signal.aborted) throw new ToolError('CALL_EXPIRED');
    if (session.status !== 'running' || session.stopping) throw new ToolError('PROCESS_INPUT_CLOSED');
    if (input === '\x03') {
        if (!session.transport.interrupt()) throw new ToolError('PROCESS_INPUT_CLOSED');
        return;
    }
    const stream = session.transport.input;
    if (!stream?.writable || stream.destroyed || stream.writableEnded) throw new ToolError('PROCESS_INPUT_CLOSED');
    const text = /[\r\n]$/.test(input) ? input : `${input}\n`;
    return new Promise((resolve, reject) => {
        function cleanup() {
            clearTimeout(timer);
            signal.removeEventListener('abort', interrupted);
        }
        function interrupted() {
            cleanup();
            reject(new ToolError('OUTCOME_UNKNOWN'));
        }
        const timer = setTimeout(interrupted, time);
        signal.addEventListener('abort', interrupted, { once: true });
        const written = error => {
            cleanup();
            if (error) reject(new ToolError('OUTCOME_UNKNOWN'));
            else resolve();
        };
        if (input === '\x04') stream.end(written);
        else stream.write(text, written);
    });
}

export function createCommandSessions(workspace) {
    const sessions = new Map();
    let starting;
    let nextNodePID = -1000;

    function evict(session) {
        clearTimeout(session.expiry);
        sessions.delete(session.pid);
    }

    function finish(session, status, exitCode) {
        if (session.status !== 'running') return;
        clearTimeout(session.timer);
        session.transport?.input.destroy();
        session.output.finish();
        session.status = status;
        session.exitCode = exitCode;
        session.events.emit('update');
        report(session, `process_${status}`);
        if (sessions.get(session.pid) === session) {
            session.expiry = setTimeout(() => evict(session), completedLifetime).unref();
        }
    }

    async function terminate(session, status) {
        if (session.status !== 'running') return;
        if (session.stopping) return session.stopping;
        session.stopping = (async () => {
            try {
                await session.transport?.stop();
                finish(session, status, null);
            } catch {
                report(session, 'process_cleanup_failed');
                console.error(`Native process cleanup failed for command session ${session.pid}.`);
                throw new ToolError('OUTCOME_UNKNOWN');
            }
        })();
        try {
            await session.stopping;
        } finally {
            session.stopping = undefined;
        }
    }

    async function watch(session) {
        const exitCode = await session.transport.completed;
        if (session.stopping) await session.stopping.catch(() => {});
        finish(session, exitCode === null ? 'failed' : 'exited', exitCode);
    }

    async function start(args, deadline, signal, log) {
        if (process.platform !== 'darwin') throw new ToolError('COMMAND_RUNTIME_UNAVAILABLE');
        const virtual = args.command.trim() === 'node:local';
        const plan = virtual ? null : await planMacCommand(args.command, args.shell);
        const startedAt = performance.now();

        const completed = sessions.size >= maxSessions && [...sessions.values()].find(session => session.status !== 'running');
        if (sessions.size >= maxSessions && !completed) throw new ToolError('PROCESS_LIMIT');
        if (!virtual) {
            await approveLocally({
                tool: 'start_process', command: args.command, shell: plan.executable, cwd: workspace?.root ?? process.cwd()
            }, deadline, signal);
        }
        const time = remaining(deadline);
        if (!time || signal.aborted) throw new ToolError('CALL_EXPIRED');
        if (completed) evict(completed);
        const session = {
            status: 'starting', exitCode: null, output: createProcessOutput(), log, startedAt,
            type: virtual ? 'node:local' : 'process', events: new EventEmitter(), lastOutputLog: -Infinity
        };
        if (virtual) {
            session.pid = nextNodePID--;
            session.nodeTimeout = args.timeout_ms || 30_000;
            session.status = 'running';
            sessions.set(session.pid, session);
            session.timer = setTimeout(() => { void terminate(session, 'timed_out').catch(() => {}); }, processLifetime).unref();
            report(session, 'process_started');
            return { ...timedState(session, args, startedAt), ...session.output.page({}), waitCapped: false };
        }
        session.shell = plan.executable;
        starting = session;
        const startup = AbortSignal.any([signal, AbortSignal.timeout(time)]);
        session.startup = startMacCommand({
            plan, workspace, signal: startup,
            onData(chunk, stream) {
                session.output.push(chunk, stream);
                if (session.status === 'running' && performance.now() - session.lastOutputLog >= 500) {
                    session.lastOutputLog = performance.now();
                    report(session, 'process_output');
                }
                session.events.emit('update');
            }
        });
        try {
            session.transport = await session.startup;
        } finally {
            starting = undefined;
        }
        session.pid = session.transport.pid;
        const old = sessions.get(session.pid);
        if (old) evict(old);
        sessions.set(session.pid, session);
        session.status = 'running';
        report(session, 'process_started');
        session.timer = setTimeout(() => { void terminate(session, 'timed_out').catch(() => {}); }, processLifetime).unref();
        void watch(session);
        const wait = await waitFor(session, () => session.output.promptSince(session.output.oldest),
            args.timeout_ms ?? defaultWait, deadline, signal);
        return { ...timedState(session, args, startedAt), ...session.output.page({}), ...wait };
    }

    async function runNode(session, args, deadline, signal, startedAt) {
        const startupTime = remaining(deadline);
        if (!startupTime || signal.aborted) throw new ToolError('CALL_EXPIRED');
        const output = createProcessOutput();
        const transport = await startMacCommand({
            plan: { executable: process.execPath, args: ['--input-type=module', '-'], node: true },
            signal: AbortSignal.any([signal, AbortSignal.timeout(startupTime)]),
            onData: (chunk, stream) => output.push(chunk, stream)
        });
        if (session.status !== 'running') {
            await transport.stop();
            throw new ToolError('PROCESS_INPUT_CLOSED');
        }
        const time = Math.min(args.timeout_ms ?? session.nodeTimeout, maxWait, remaining(deadline));
        const runSignal = AbortSignal.any([signal, AbortSignal.timeout(time)]);
        session.transport = transport;
        session.output = output;
        session.exitCode = null;
        let running;
        try {
            transport.input.end(args.input);
            report(session, 'process_input');
            let stop;
            const aborted = new Promise(resolve => {
                stop = () => resolve(null);
                if (runSignal.aborted) stop();
                else runSignal.addEventListener('abort', stop, { once: true });
            });
            try {
                const result = await Promise.race([transport.completed, aborted]);
                running = result === null;
                if (running) await transport.stop();
                session.exitCode = result;
            } finally {
                runSignal.removeEventListener('abort', stop);
            }
        } finally {
            session.transport = undefined;
            output.finish();
        }
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        if (output.total > 0) report(session, 'process_output');
        return { ...timedState(session, args, startedAt), ...output.page({}), waitCapped: false,
            ...(running ? { script_timed_out: true } : {}) };
    }

    return {
        async call(tool, args, deadline, signal, log) {
            if (tool === 'start_process') return start(args, deadline, signal, log);
            if (!remaining(deadline) || signal.aborted) throw new ToolError('CALL_EXPIRED');
            if (process.platform !== 'darwin') throw new ToolError('COMMAND_RUNTIME_UNAVAILABLE');
            if (tool === 'list_sessions') {
                return { sessions: [...sessions.values()].filter(session => session.status === 'running').map(stateOf) };
            }
            if (tool === 'list_processes') return listMacProcesses(deadline, signal);
            const session = sessions.get(args.pid);
            if (tool === 'kill_process' && session?.status !== 'running') return killMacProcess(args.pid, deadline, signal);
            if (!session) throw new ToolError('PROCESS_NOT_FOUND');
            const startedAt = performance.now();
            if (tool === 'interact_with_process') {
                if (session.status !== 'running') throw new ToolError('PROCESS_INPUT_CLOSED');
                if (session.type === 'node:local' || (args.input !== '\x03' && args.input !== '\x04')) {
                    await approveLocally({ tool, pid: args.pid, input: args.input }, deadline, signal);
                }
                if (session.type === 'node:local') return runNode(session, args, deadline, signal, startedAt);
                const before = session.output.total;
                const atPrompt = session.output.promptSince(session.lastInputCursor ?? 0);
                const waitForPrompt = args.wait_for_prompt ?? atPrompt;
                await writeInput(session, args.input, deadline, signal);
                session.lastInputCursor = before;
                report(session, 'process_input');
                const wait = await waitFor(session, () => session.output.total > before &&
                    (!waitForPrompt || session.output.promptSince(before)), args.timeout_ms ?? 8000, deadline, signal);
                if (waitForPrompt && session.output.promptSince(before) && remaining(deadline) > 20) {
                    // A REPL can deliver the next prompt on stderr just ahead of its stdout.
                    await delay(20);
                    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
                }
                return { ...timedState(session, args, startedAt), ...session.output.page({ cursor: before }), ...wait };
            }
            if (tool === 'read_process_output') {
                const wait = args.offset ? { waitCapped: false } : await waitFor(session,
                    () => session.output.hasOutput(args), args.timeout_ms ?? 5000, deadline, signal);
                if (sessions.get(args.pid) !== session) throw new ToolError('PROCESS_NOT_FOUND');
                return { ...timedState(session, args, startedAt), ...session.output.page(args, true), ...wait };
            }
            await terminate(session, 'terminated');
            return stateOf(session);
        },
        async close() {
            await starting?.startup.catch(() => {});
            const active = [...sessions.values()];
            await Promise.all(active.map(async session => {
                evict(session);
                if (session.status === 'running') {
                    try {
                        await terminate(session, 'terminated');
                    } catch {
                        finish(session, 'failed', null);
                    }
                }
            }));
        }
    };
}
