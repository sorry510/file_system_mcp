import { fork } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approveLocally } from './approval.js';
import { createSearchSessions, searchTools } from './search-sessions.js';
import { ToolError, identityOf, pathParts } from './tool-protocol.js';
import { checkWritePath, inside } from './workspace-fs.js';
import { isSensitivePath } from './workspace-privacy.js';
import { writeTools } from './workspace-write.js';

const workerPath = fileURLToPath(new URL('./workspace-worker.js', import.meta.url));
const agentPath = fileURLToPath(new URL('../', import.meta.url));
const workerTime = 5_000;

async function loadDirectory(configuredPath, variable) {
    if (!configuredPath) return null;
    try {
        if (!isAbsolute(configuredPath)) throw new Error();
        const root = await realpath(configuredPath);
        const stat = await lstat(root, { bigint: true });
        if (!stat.isDirectory()) throw new Error();
        return { root, identity: identityOf(stat) };
    } catch {
        throw new Error(`${variable} must be an accessible absolute directory.`);
    }
}

async function loadWritableWorkspace(path, workspace) {
    const writable = await loadDirectory(path, 'MAC_MCP_WRITE_WORKSPACE');
    if (!writable) return null;
    const home = await realpath(homedir());
    const fold = value => value.normalize('NFD').toLowerCase();
    if (!workspace || !inside(workspace.root, writable.root) || inside(fold(writable.root), fold(home))) {
        throw new Error('MAC_MCP_WRITE_WORKSPACE must select a project directory within MAC_MCP_WORKSPACE, below or outside the home directory.');
    }
    return writable;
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

function writeRequest(workspace, writable, tool, args) {
    if (!writable) throw new ToolError('WORKSPACE_WRITE_DISABLED');
    const keys = tool === 'move_file' ? ['source', 'destination'] : [tool === 'edit_block' ? 'file_path' : 'path'];
    const details = { tool };
    const workerArgs = { ...args };
    const paths = {};
    for (const key of keys) {
        const target = requestedPath(workspace, args[key]);
        checkWritePath(writable, target);
        details[key] = target;
        paths[key === 'file_path' ? 'path' : key] = args[key];
        workerArgs[key] = relative(writable.root, target);
    }
    details.sensitive = keys.map(key => details[key]).filter(isSensitivePath);
    if (tool === 'write_file') {
        details.mode = args.mode ?? 'rewrite';
        details.bytes = Buffer.byteLength(args.content);
    }
    if (tool === 'edit_block') details.expectedReplacements = args.expected_replacements ?? 1;
    if (tool === 'move_file') details.mayReplaceDestination = true;
    return { details, workerArgs, paths };
}

export async function createWorkspaceTools(config) {
    const workspace = await loadDirectory(config.workspacePath, 'MAC_MCP_WORKSPACE');
    const writable = await loadWritableWorkspace(config.writablePath, workspace);
    if (writable) writable.protectedPaths = await managedPaths(config);
    const searches = createSearchSessions(workspace, runWorker);
    const wait = deadline => Math.min(workerTime, deadline - Date.now());
    return {
        readScope: workspace,
        async call(tool, args, deadline, signal) {
            if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
            if (searchTools.has(tool)) return searches.call(tool, args, deadline, signal);
            if (writeTools.has(tool)) {
                const { details, workerArgs, paths } = writeRequest(workspace, writable, tool, args);
                await approveLocally(details, deadline, signal);
                const result = await runWorker(writable, tool, workerArgs, wait(deadline), signal);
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
                const path = requestedPath(workspace, args.path, tool !== 'read_file');
                await approveLocally({ tool, ...args, path, sensitive: isSensitivePath(path) }, deadline, signal);
            }
            return runWorker(workspace, tool, args, wait(deadline), signal);
        },
        close() { searches.close(); }
    };
}
