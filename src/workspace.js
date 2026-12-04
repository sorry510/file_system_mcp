import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { approveLocally } from './approval.js';
import { MAX_IMAGE_BYTES, MAX_MESSAGE_BYTES, ToolError, identityOf, pathParts } from './tool-protocol.js';

const execute = promisify(execFile);
const workerPath = fileURLToPath(new URL('./workspace-worker.js', import.meta.url));

export async function loadWorkspace(configuredPath) {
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

export async function workspaceCall(workspace, tool, args, deadline, signal) {
    if (!workspace) throw new ToolError('WORKSPACE_DISABLED');
    const parts = pathParts(args.path, tool !== 'read_file');
    await approveLocally({ tool, ...args, path: join(workspace.root, ...parts) }, deadline, signal);
    const timeout = Math.min(5_000, deadline - Date.now());
    if (timeout <= 0 || signal.aborted) throw new ToolError('CALL_EXPIRED');

    // The worker can change its own OS working directory without affecting the CLI.
    try {
        const { stdout } = await execute(process.execPath, [
            workerPath, workspace.root, workspace.identity, tool, JSON.stringify(args)
        ], {
            cwd: workspace.root,
            env: {},
            timeout,
            maxBuffer: tool === 'read_file' ? 2 * MAX_IMAGE_BYTES : MAX_MESSAGE_BYTES,
            killSignal: 'SIGKILL',
            signal
        });
        const response = JSON.parse(stdout);
        if (response.error) throw new ToolError(response.error);
        return response.result;
    } catch (error) {
        if (error instanceof ToolError) throw error;
        if (error.killed || signal.aborted) throw new ToolError('CALL_EXPIRED');
        throw new ToolError('FILE_IO_ERROR');
    }
}
