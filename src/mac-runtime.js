import { fork } from 'node:child_process';
import { constants, userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from './tool-protocol.js';

const workerPath = fileURLToPath(new URL('./mac-command-worker.js', import.meta.url));

export function commandEnvironment() {
    const { homedir, username } = userInfo();
    const paths = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
    paths.push(dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin');
    return { PATH: [...new Set(paths)].join(delimiter), HOME: homedir, USER: username, LOGNAME: username,
        LC_ALL: 'en_US.UTF-8', TERM: 'dumb', PYTHONUNBUFFERED: '1' };
}

export async function startMacCommand({ plan, workspace, signal, onData }) {
    if (signal.aborted) throw new ToolError('CALL_EXPIRED');
    if (process.platform !== 'darwin') throw new ToolError('COMMAND_RUNTIME_UNAVAILABLE');
    const child = fork(workerPath, [], {
        detached: true, execArgv: [], env: commandEnvironment(),
        stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });
    const started = Promise.withResolvers();
    let exited = false;
    let commandExit;
    const completed = new Promise(resolve => child.once('close', (code, name) => {
        started.reject(new ToolError('COMMAND_START_FAILED'));
        resolve(commandExit ?? code ?? (name ? 128 + (constants.signals[name] ?? 0) : null));
    }));
    child.stdout.on('data', chunk => onData(chunk, 'stdout'));
    child.stderr.on('data', chunk => onData(chunk, 'stderr'));
    child.stdin.on('error', () => {});
    child.on('error', () => started.reject(new ToolError('COMMAND_START_FAILED')));
    child.on('message', message => {
        if (Number.isSafeInteger(message.pid)) started.resolve(message.pid);
        if (message.error) started.reject(new ToolError(message.error));
        if (Number.isSafeInteger(message.exit_code)) {
            commandExit = message.exit_code;
            try { signalGroup('SIGKILL'); } catch { child.kill('SIGKILL'); }
        }
    });

    function signalGroup(name) {
        if (exited || !child.pid) return false;
        try {
            return process.kill(-child.pid, name);
        } catch (error) {
            if (error.code === 'ESRCH') return false;
            throw new ToolError('OUTCOME_UNKNOWN');
        }
    }

    child.once('exit', () => {
        try { signalGroup('SIGKILL'); } catch { /* The caller already lost the worker. */ }
        exited = true;
        // A child that left the group must not hold the session's read pipes open indefinitely.
        const drain = setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
        }, 500).unref();
        child.once('close', () => clearTimeout(drain));
    });

    async function stop() {
        signalGroup('SIGKILL');
        await completed;
    }

    const abort = () => started.reject(new ToolError('CALL_EXPIRED'));
    signal.addEventListener('abort', abort, { once: true });
    try {
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        child.send({ plan, workspace }, error => {
            if (error) started.reject(new ToolError('COMMAND_START_FAILED'));
        });
        const pid = await started.promise;
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        return { pid, input: child.stdin, completed, stop, interrupt: () => signalGroup('SIGINT') };
    } catch (error) {
        await stop();
        throw error;
    } finally {
        signal.removeEventListener('abort', abort);
    }
}
