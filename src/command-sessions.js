import { EventEmitter } from 'node:events';
import { randomInt } from 'node:crypto';
import { join } from 'node:path';
import { approveLocally } from './approval.js';
import { planMacCommand } from './mac-command-policy.js';
import { startMacCommand } from './mac-runtime.js';
import { createProcessOutput } from './process-output.js';
import { pathParts, ToolError } from './tool-protocol.js';
import { isSensitivePath } from './workspace-privacy.js';

const maxSessions = 4;
const processLifetime = 30 * 60_000;
const completedLifetime = 5 * 60_000;
const defaultWait = 1000;

function stateOf(session) {
    return {
        pid: session.pid, status: session.status, exit_code: session.exitCode,
        output_bytes: session.output.total, earliest_cursor: session.output.oldest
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
    const time = Math.min(wait, remaining(deadline));
    if (time > 0 && !signal.aborted && session.status === 'running' && !predicate()) {
        await new Promise(resolve => {
            function finish() {
                clearTimeout(timer);
                session.events.removeListener('update', check);
                signal.removeEventListener('abort', finish);
                resolve();
            }
            function check() {
                if (session.status !== 'running' || predicate()) finish();
            }
            const timer = setTimeout(finish, time);
            session.events.on('update', check);
            signal.addEventListener('abort', finish, { once: true });
        });
    }
    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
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

    function evict(session) {
        clearTimeout(session.expiry);
        sessions.delete(session.pid);
    }

    function finish(session, status, exitCode) {
        if (session.status !== 'running') return;
        clearTimeout(session.timer);
        session.transport.input?.destroy();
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
                await session.transport.stop();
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
        const plan = planMacCommand(args.command);
        const details = { tool: 'start_process', command: args.command, executable: plan.executable };
        if (plan.file || plan.directory) {
            if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
            details.path = join(workspace.root, ...pathParts(plan.file ?? plan.directory, !!plan.directory));
            details.sensitive = isSensitivePath(details.path);
        }
        await approveLocally(details, deadline, signal);
        const time = remaining(deadline);
        if (!time || signal.aborted) throw new ToolError('CALL_EXPIRED');
        const startedAt = performance.now();

        if (sessions.size >= maxSessions) {
            const completed = [...sessions.values()].find(session => session.status !== 'running' && session.status !== 'starting');
            if (!completed) throw new ToolError('PROCESS_LIMIT');
            evict(completed);
        }
        let pid;
        do { pid = randomInt(1, 2147483647); } while (sessions.has(pid));
        const session = {
            pid, status: 'starting', exitCode: null, output: createProcessOutput(), log,
            events: new EventEmitter(), lastOutputLog: -Infinity
        };
        sessions.set(pid, session);
        const startup = AbortSignal.any([signal, AbortSignal.timeout(time)]);
        session.startup = startMacCommand({
            command: args.command, workspace, signal: startup,
            onData(chunk) {
                session.output.push(chunk);
                if (session.status === 'running' && performance.now() - session.lastOutputLog >= 500) {
                    session.lastOutputLog = performance.now();
                    report(session, 'process_output');
                }
                session.events.emit('update');
            }
        });
        try {
            session.transport = await session.startup;
        } catch (error) {
            evict(session);
            session.status = 'failed';
            report(session, 'process_failed');
            throw error;
        }
        session.status = 'running';
        report(session, 'process_started');
        session.timer = setTimeout(() => { void terminate(session, 'timed_out').catch(() => {}); }, processLifetime).unref();
        void watch(session);
        await waitFor(session, () => session.output.total > 0, args.timeout_ms ?? defaultWait, deadline, signal);
        return timedState(session, args, startedAt);
    }

    return {
        async call(tool, args, deadline, signal, log) {
            if (tool === 'start_process') return start(args, deadline, signal, log);
            if (tool === 'list_sessions') {
                await approveLocally({ tool }, deadline, signal);
                return { sessions: [...sessions.values()].map(stateOf) };
            }
            const session = sessions.get(args.pid);
            if (!session) throw new ToolError('PROCESS_NOT_FOUND');
            const details = { tool, pid: args.pid };
            if (tool === 'interact_with_process') details.input = args.input;
            if (tool === 'read_process_output') Object.assign(details, {
                offset: args.offset ?? 0, cursor: args.cursor, length: args.length ?? 1000
            });
            await approveLocally(details, deadline, signal);
            if (sessions.get(args.pid) !== session) throw new ToolError('PROCESS_NOT_FOUND');
            const startedAt = performance.now();
            if (tool === 'interact_with_process') {
                const before = session.output.total;
                await writeInput(session, args.input, deadline, signal);
                report(session, 'process_input');
                await waitFor(session, () => session.output.total > before &&
                    (!args.wait_for_prompt || session.output.promptSince(before)), args.timeout_ms ?? defaultWait, deadline, signal);
                return timedState(session, args, startedAt);
            }
            if (tool === 'read_process_output') {
                await waitFor(session, () => session.output.page(args).output.length > 0, args.timeout_ms ?? defaultWait, deadline, signal);
                if (sessions.get(args.pid) !== session) throw new ToolError('PROCESS_NOT_FOUND');
                return { ...timedState(session, args, startedAt), ...session.output.page(args, true) };
            }
            await terminate(session, 'terminated');
            return stateOf(session);
        },
        async close() {
            const active = [...sessions.values()];
            await Promise.all(active.map(async session => {
                evict(session);
                await session.startup.catch(() => {});
                if (!session.transport) return;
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
