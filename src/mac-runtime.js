import { fork } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ToolError } from './tool-protocol.js';

const workerPath = fileURLToPath(new URL('./mac-command-worker.js', import.meta.url));

export async function startMacCommand({ command, workspace, signal, onData }) {
    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
    if (process.platform !== 'darwin') throw new ToolError('COMMAND_RUNTIME_UNAVAILABLE');
    const child = fork(workerPath, [], {
        detached: true, execArgv: [], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
        stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });
    const started = Promise.withResolvers();
    let closed = false;
    const completed = new Promise(resolve => child.once('close', (code, signal) => {
        closed = true;
        started.reject(new ToolError('COMMAND_START_FAILED'));
        resolve(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : null));
    }));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => {});
    child.on('error', () => started.reject(new ToolError('COMMAND_START_FAILED')));
    child.on('message', message => {
        if (message.ready === true) started.resolve(message.interactive === true);
        if (message.error) started.reject(new ToolError(message.error));
    });

    function signalGroup(name) {
        if (closed || !child.pid) return false;
        try {
            return process.kill(-child.pid, name);
        } catch (error) {
            if (error.code === 'ESRCH') return false;
            throw new ToolError('OUTCOME_UNKNOWN');
        }
    }

    async function stop() {
        signalGroup('SIGKILL');
        await completed;
    }

    const abort = () => started.reject(new ToolError('CALL_EXPIRED'));
    signal.addEventListener('abort', abort, { once: true });
    try {
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        child.send({ command, workspace }, error => {
            if (error) started.reject(new ToolError('COMMAND_START_FAILED'));
        });
        const interactive = await started.promise;
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        if (!interactive) child.stdin.end();
        return { input: interactive ? child.stdin : null, completed, stop, interrupt: () => signalGroup('SIGINT') };
    } catch (error) {
        await stop();
        throw error;
    } finally {
        signal.removeEventListener('abort', abort);
    }
}
