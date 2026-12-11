import { fork } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSearchSessions, searchTools } from './search-sessions.js';
import { ToolError, identityOf, pathParts } from './tool-protocol.js';
import { isLocalWorkspaceRead } from './workspace-arguments.js';
import { checkWritePath, inside, isMarkdownPath } from './workspace-fs.js';
import { findRipgrep } from './workspace-ripgrep.js';
import { writeDestination, writeTools } from './workspace-write.js';

const workerPath = fileURLToPath(new URL('./workspace-worker.js', import.meta.url));
const agentPath = fileURLToPath(new URL('../', import.meta.url));
const workerTime = 5_000;

async function loadWorkspace(configuredPath) {
    if (!configuredPath) return null;
    try {
        if (!isAbsolute(configuredPath)) throw new Error();
        const root = await realpath(configuredPath);
        const stat = await lstat(root, { bigint: true });
        if (!stat.isDirectory()) throw new Error();
        return { root, identity: identityOf(stat) };
    } catch {
        throw new Error('MAC_MCP_WORKSPACE must be an accessible absolute directory.');
    }
}

async function canWriteWorkspace(root) {
    try {
        const home = await realpath(userInfo().homedir);
        const fold = value => value.normalize('NFD').toLowerCase();
        return !inside(fold(root), fold(home));
    } catch {
        // Keep reads available if the account's home directory cannot be verified.
        return false;
    }
}

async function managedPaths(config) {
    const protectedPaths = new Set();
    for (const path of [agentPath, config.envFile, config.desktop?.helper, config.taskStoragePath]) {
        if (!path) continue;
        const absolute = resolve(path);
        protectedPaths.add(absolute);
        try {
            protectedPaths.add(await realpath(absolute));
        } catch {
            // Keep protecting the configured path when its target is unavailable.
        }
    }
    return [...protectedPaths].map(path => path.normalize('NFD').toLowerCase());
}

function forkWorkspaceWorker(workspace, args, options = {}) {
    const child = fork(workerPath, args, {
        cwd: workspace.root, env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json', ...options
    });
    child.on('error', () => {});
    return child;
}

function runWorker(workspace, tool, args, timeout, signal, searchEvent) {
    if (timeout <= 0 || signal.aborted) return Promise.reject(new ToolError('CALL_EXPIRED'));
    // Mutations and searches stay in a process with a private CWD and lifetime.
    return new Promise((resolve, reject) => {
        const search = tool === 'start_search';
        const child = forkWorkspaceWorker(workspace, [], { detached: search });
        const kill = () => {
            if (search && child.pid) {
                // Cancel the native matcher along with its search worker.
                try {
                    process.kill(-child.pid, 'SIGKILL');
                    return;
                } catch { /* The process group can already be gone. */ }
            }
            child.kill('SIGKILL');
        };
        let reply;
        let expired = false;
        const timer = setTimeout(() => {
            expired = true;
            kill();
        }, timeout);
        signal.addEventListener('abort', kill, { once: true });
        child.on('message', message => {
            if (message.ready || message.hit) searchEvent?.(message);
            else reply = message;
        });
        child.once('close', code => {
            clearTimeout(timer);
            signal.removeEventListener('abort', kill);
            if (code !== 0 || !reply) {
                if (writeTools.has(tool) && child.pid) reject(new ToolError('OUTCOME_UNKNOWN'));
                else reject(new ToolError(expired || signal.aborted ? 'CALL_EXPIRED' : 'FILE_IO_ERROR'));
            } else if (reply.error) reject(new ToolError(reply.error));
            else resolve(reply.result);
        });
        if (signal.aborted) return kill();
        child.send({ workspace, tool, args }, error => {
            if (error) kill();
        });
    });
}

function createReadWorker(workspace) {
    let child;
    let pending;

    function discard(worker) {
        if (child === worker) child = undefined;
        worker?.kill('SIGKILL');
    }

    return {
        async call(tool, args, timeout, signal) {
            if (timeout <= 0 || signal.aborted) throw new ToolError('CALL_EXPIRED');
            if (pending) throw new ToolError('DEVICE_BUSY');
            if (!child?.connected) {
                discard(child);
                child = forkWorkspaceWorker(workspace, ['local-reads']);
            }
            const worker = child;
            return new Promise((resolve, reject) => {
                function finish(error, result) {
                    if (pending !== abort) return false;
                    pending = undefined;
                    clearTimeout(timer);
                    signal.removeEventListener('abort', abort);
                    worker.off('message', reply);
                    worker.off('error', failed);
                    worker.off('close', failed);
                    if (error) reject(error);
                    else resolve(result);
                    return true;
                }
                function fail(code) {
                    if (finish(new ToolError(code))) discard(worker);
                }
                const reply = message => finish(message.error ? new ToolError(message.error) : null, message.result);
                const abort = () => fail('CALL_EXPIRED');
                const failed = () => fail('FILE_IO_ERROR');
                const timer = setTimeout(abort, timeout);
                pending = abort;
                signal.addEventListener('abort', abort, { once: true });
                worker.once('message', reply);
                worker.once('error', failed);
                worker.once('close', failed);
                if (signal.aborted) return abort();
                worker.send({ workspace, tool, args }, error => { if (error) failed(); });
            });
        },
        close() {
            pending?.();
            discard(child);
        }
    };
}

function writePaths(workspace, tool, args) {
    if (!workspace.writable) throw new ToolError('WORKSPACE_WRITE_DISABLED');
    if (tool === 'workspace_save_markdown' && !isMarkdownPath(args.path)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
    if (tool === 'move_file') {
        for (const path of [args.source, args.destination]) {
            checkWritePath(workspace, join(workspace.root, ...pathParts(path, false)));
        }
        return { source: args.source, destination: args.destination };
    }
    checkWritePath(workspace, join(workspace.root, ...pathParts(writeDestination(tool, args), false)));
    return { path: args.path ?? args.file_path };
}

export async function createWorkspaceTools(config) {
    const workspace = await loadWorkspace(config.workspacePath);
    if (workspace) {
        workspace.writable = await canWriteWorkspace(workspace.root);
        if (workspace.writable) workspace.protectedPaths = await managedPaths(config);
        workspace.ripgrep = await findRipgrep(workspace);
    }
    const searches = createSearchSessions(workspace, runWorker);
    const reader = createReadWorker(workspace);
    const wait = (tool, deadline, args) => {
        const extended = tool === 'write_pdf' || tool === 'write_file' || tool === 'edit_block' || tool === 'move_file' || args.isUrl;
        return Math.min(extended ? 22_000 : workerTime, deadline - Date.now());
    };
    return {
        readScope: workspace,
        async call(tool, args, deadline, signal) {
            if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
            if (searchTools.has(tool)) return searches.call(tool, args, deadline, signal);
            if (isLocalWorkspaceRead(tool, args)) return reader.call(tool, args, wait(tool, deadline, args), signal);
            if (writeTools.has(tool)) {
                const paths = writePaths(workspace, tool, args);
                const result = await runWorker(workspace, tool, args, wait(tool, deadline, args), signal);
                return { ...paths, ...result };
            }
            return runWorker(workspace, tool, args, wait(tool, deadline, args), signal);
        },
        disconnect() { searches.close(); },
        close() {
            searches.close();
            reader.close();
        }
    };
}
