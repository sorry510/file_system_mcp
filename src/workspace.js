import { fork } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSearchSessions, searchTools } from './search-sessions.js';
import { ToolError, identityOf, pathParts } from './tool-protocol.js';
import { checkWritePath, inside, isMarkdownPath } from './workspace-fs.js';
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

function runWorker(workspace, tool, args, timeout, signal, searchEvent) {
    if (timeout <= 0 || signal.aborted) return Promise.reject(new ToolError('CALL_EXPIRED'));
    // Filesystem changes and recursive searches use a process with a private CWD and no inherited environment.
    return new Promise((resolve, reject) => {
        const child = fork(workerPath, [], {
            cwd: workspace.root, env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
            serialization: 'json', signal, killSignal: 'SIGKILL'
        });
        let reply;
        let expired = false;
        const timer = setTimeout(() => {
            expired = true;
            child.kill('SIGKILL');
        }, timeout);
        child.on('error', () => {});
        child.on('message', message => {
            if (message.ready || message.hit) searchEvent?.(message);
            else reply = message;
        });
        child.once('close', code => {
            clearTimeout(timer);
            if (code !== 0 || !reply) {
                if (writeTools.has(tool) && child.pid) reject(new ToolError('OUTCOME_UNKNOWN'));
                else reject(new ToolError(expired || signal.aborted ? 'CALL_EXPIRED' : 'FILE_IO_ERROR'));
            } else if (reply.error) reject(new ToolError(reply.error));
            else resolve(reply.result);
        });
        child.send({ workspace, tool, args }, error => {
            if (error) child.kill('SIGKILL');
        });
    });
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
    }
    const searches = createSearchSessions(workspace, runWorker);
    const wait = (tool, deadline, args) => {
        const extended = tool === 'write_pdf' || tool === 'write_file' || tool === 'edit_block' || tool === 'move_file' || args.isUrl;
        return Math.min(extended ? 22_000 : workerTime, deadline - Date.now());
    };
    return {
        readScope: workspace,
        async call(tool, args, deadline, signal) {
            if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
            if (searchTools.has(tool)) return searches.call(tool, args, deadline, signal);
            if (writeTools.has(tool)) {
                const paths = writePaths(workspace, tool, args);
                const result = await runWorker(workspace, tool, args, wait(tool, deadline, args), signal);
                return { ...paths, ...result };
            }
            return runWorker(workspace, tool, args, wait(tool, deadline, args), signal);
        },
        close() { searches.close(); }
    };
}
