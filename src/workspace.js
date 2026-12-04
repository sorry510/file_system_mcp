import { fork } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approveLocally } from './approval.js';
import { createSearchSessions, searchTools } from './search-sessions.js';
import { ToolError, identityOf, pathParts } from './tool-protocol.js';
import { checkWritePath, inside, isMarkdownPath } from './workspace-fs.js';
import { isSensitivePath } from './workspace-privacy.js';
import { writeTools } from './workspace-write.js';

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
    for (const path of [agentPath, config.envFile, config.desktop?.helper]) {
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

function requestedPath(workspace, path, allowRoot = false) {
    return join(workspace.root, ...pathParts(path, allowRoot));
}

function writeRequest(workspace, tool, args) {
    if (!workspace.writable) throw new ToolError('WORKSPACE_WRITE_DISABLED');
    if (tool === 'workspace_save_markdown' && !isMarkdownPath(args.path)) throw new ToolError('UNSUPPORTED_FILE_TYPE');
    const keys = tool === 'move_file' ? ['source', 'destination'] : [tool === 'edit_block' ? 'file_path' : 'path'];
    const details = { tool };
    const paths = {};
    for (const key of keys) {
        const target = requestedPath(workspace, args[key]);
        checkWritePath(workspace, target);
        details[key] = target;
        paths[key === 'file_path' ? 'path' : key] = args[key];
    }
    details.sensitive = keys.map(key => details[key]).filter(isSensitivePath);
    if (tool === 'workspace_save_markdown') details.bytes = Buffer.byteLength(args.content);
    if (tool === 'write_file') {
        details.mode = args.mode ?? 'rewrite';
        details.bytes = Buffer.byteLength(args.content);
    }
    if (tool === 'edit_block') details.expectedReplacements = args.expected_replacements ?? 1;
    if (tool === 'move_file') details.mayReplaceDestination = true;
    return { details, paths };
}

export async function createWorkspaceTools(config) {
    const workspace = await loadWorkspace(config.workspacePath);
    if (workspace) {
        workspace.writable = await canWriteWorkspace(workspace.root);
        if (workspace.writable) workspace.protectedPaths = await managedPaths(config);
    }
    const searches = createSearchSessions(workspace, runWorker);
    const wait = deadline => Math.min(workerTime, deadline - Date.now());
    return {
        readScope: workspace,
        async call(tool, args, deadline, signal) {
            if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
            if (searchTools.has(tool)) return searches.call(tool, args, deadline, signal);
            if (writeTools.has(tool)) {
                const { details, paths } = writeRequest(workspace, tool, args);
                await approveLocally(details, deadline, signal);
                const result = await runWorker(workspace, tool, args, wait(deadline), signal);
                return { ...paths, ...result };
            }
            if (tool === 'read_multiple_files') {
                const paths = [];
                for (const path of args.paths) {
                    try { paths.push(requestedPath(workspace, path)); } catch { /* The worker returns the error for this entry. */ }
                }
                if (paths.length === 0) return { files: args.paths.map(path => ({ path, error: 'INVALID_PATH' })) };
                await approveLocally({ tool, paths, sensitive: paths.filter(isSensitivePath) }, deadline, signal);
            } else {
                const path = requestedPath(workspace, args.path, tool !== 'read_file' && tool !== 'workspace_file_preview');
                await approveLocally({ tool, ...args, path, sensitive: isSensitivePath(path) }, deadline, signal);
            }
            return runWorker(workspace, tool, args, wait(deadline), signal);
        },
        close() { searches.close(); }
    };
}
