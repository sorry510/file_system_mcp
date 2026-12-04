import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { createWorkspaceTools } from '../src/workspace.js';

const cli = fileURLToPath(new URL('../bin/cli.js', import.meta.url));
const exec = promisify(execFile);

test('the remote CLI authenticates, handles calls, and reconnects over TLS', { timeout: 15_000 }, async (t) => {
    const temp = mkdtempSync(join(tmpdir(), 'personal-mac-mcp-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const cert = join(temp, 'cert.pem');
    const key = join(temp, 'key.pem');
    execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', key, '-out', cert, '-days', '1'
    ], { stdio: 'ignore' });

    const deviceKey = 'device-key-for-local-test';
    const server = createServer({ cert: readFileSync(cert), key: readFileSync(key) });
    const gateway = new WebSocketServer({
        server,
        path: '/agent',
        verifyClient: ({ req }) => req.headers.authorization === `Bearer ${deviceKey}`
    });
    const connected = new EventEmitter();
    gateway.on('connection', (socket) => {
        socket.once('message', (data) => connected.emit('ready', socket, JSON.parse(data.toString())));
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    t.after(() => {
        for (const socket of gateway.clients) socket.terminate();
        gateway.close();
        return new Promise((resolve) => server.close(resolve));
    });

    const url = `wss://127.0.0.1:${server.address().port}/agent`;
    const writable = join(temp, 'writable');
    mkdirSync(writable);
    const envFile = join(writable, 'remote.env');
    writeFileSync(join(temp, 'private.txt'), 'synthetic private content');
    writeFileSync(join(writable, 'notes.txt'), 'original');
    writeFileSync(envFile, [
        `MAC_MCP_URL=${url}`, `MAC_MCP_DEVICE_KEY=${deviceKey}`, `MAC_MCP_WORKSPACE=${temp}`,
        `MAC_MCP_DESKTOP_HELPER=${process.execPath}`,
        'MAC_MCP_DESKTOP_BUNDLE_ID=org.example.mcp-test', 'MAC_MCP_DESKTOP_WINDOW_TITLE=Test', ''
    ].join('\n'), { mode: 0o600 });
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: cert };
    for (const key of Object.keys(env)) {
        if (key.startsWith('MAC_MCP_')) delete env[key];
    }

    const firstConnection = once(connected, 'ready', { signal: t.signal });
    const agent = spawn(process.execPath, [cli, 'remote', '--env-file', envFile], {
        env,
        stdio: 'ignore'
    });
    const agentExit = once(agent, 'exit');
    t.after(async () => {
        agent.kill('SIGTERM');
        await agentExit;
    });

    const [first, ready] = await firstConnection;
    assert.deepEqual(ready, { type: 'ready', local_approval: true, native_commands: true });

    const call = {
        type: 'call',
        id: 'probe-1',
        tool: 'mac_ping',
        args: {},
        expires_at: Date.now() + 10_000
    };
    const initial = await sendCall(first, call);
    assert.equal(initial.type, 'result');
    assert.equal(initial.id, call.id);
    assert.equal(initial.result.status, 'ok');
    assert.equal(initial.result.platform, process.platform);
    assert.match(initial.result.marker, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await sendCall(first, { ...call, id: 'expired', expires_at: 0 }), {
        type: 'result', id: 'expired', error: { code: 'CALL_EXPIRED' }
    });
    assert.deepEqual(await sendCall(first, { ...call, id: 'other', tool: 'unregistered_tool' }), {
        type: 'result', id: 'other', error: { code: 'UNSUPPORTED_TOOL' }
    });
    assert.deepEqual(await sendCall(first, { ...call, id: 'invalid', args: { extra: true } }), {
        type: 'result', id: 'invalid', error: { code: 'INVALID_ARGUMENTS' }
    });
    for (const [tool, args] of [
        ['list_files', { path: '.' }],
        ['list_directory', { path: '.', depth: 2 }],
        ['get_file_info', { path: 'private.txt' }],
        ['read_file', { path: 'private.txt' }],
        ['workspace_file_preview', { path: 'private.txt' }],
        ['workspace_directory_page', { path: '.' }],
        ['workspace_save_markdown', { path: 'writable/notes.md', content: 'different', revision: '0'.repeat(64) }],
        ['read_multiple_files', { paths: ['private.txt', 'writable/notes.txt'] }],
        ['write_file', { path: 'writable/notes.txt', content: 'different' }],
        ['write_file', { path: 'writable/notes.txt', content: 'append', mode: 'append' }],
        ['edit_block', { file_path: 'writable/notes.txt', old_string: 'original', new_string: 'different' }],
        ['move_file', { source: 'writable/notes.txt', destination: 'writable/moved.txt' }],
        ['create_directory', { path: 'writable/new-dir' }],
        ['start_search', { path: '.', pattern: 'private', searchType: 'content' }],
        ['list_searches', {}],
        ['start_process', { command: 'uname -s' }],
        ['list_sessions', {}],
        ['desktop_snapshot', {}]
    ]) {
        assert.deepEqual(await sendCall(first, { ...call, id: tool, tool, args }), {
            type: 'result', id: tool, error: { code: 'APPROVAL_REQUIRED' }
        });
    }
    assert.deepEqual(await sendCall(first, { ...call, id: 'control-file', tool: 'write_file', args: {
        path: 'writable/remote.env', content: ''
    } }), { type: 'result', id: 'control-file', error: { code: 'WRITE_PATH_DENIED' } });
    assert.deepEqual(await sendCall(first, { ...call, id: 'remote-approval', tool: 'read_multiple_files', args: {
        paths: ['private.txt'], approval: true
    } }), { type: 'result', id: 'remote-approval', error: { code: 'INVALID_ARGUMENTS' } });
    assert.deepEqual(await sendCall(first, { ...call, id: 'host-options', tool: 'start_process', args: {
        command: 'uname -s', shell: 'sh'
    } }), { type: 'result', id: 'host-options', error: { code: 'INVALID_ARGUMENTS' } });
    assert.equal(readFileSync(join(writable, 'notes.txt'), 'utf8'), 'original');
    assert.ok(!existsSync(join(writable, 'moved.txt')));
    assert.ok(!existsSync(join(writable, 'new-dir')));

    const secondConnection = once(connected, 'ready', { signal: t.signal });
    first.close(1001);
    const [second, nextReady] = await secondConnection;
    assert.deepEqual(nextReady, { type: 'ready', local_approval: true, native_commands: true });
    const next = await sendCall(second, { ...call, id: 'probe-2', expires_at: Date.now() + 5_000 });
    assert.equal(next.id, 'probe-2');
    assert.equal(next.result.marker, initial.result.marker);

    const disconnected = once(second, 'close');
    agent.kill('SIGINT');
    assert.deepEqual(await agentExit, [0, null]);
    await disconnected;

    const wrongKey = 'rejected-local-test-key';
    await assert.rejects(
        exec(process.execPath, [cli, 'remote'], {
            env: { ...env, MAC_MCP_URL: url, MAC_MCP_DEVICE_KEY: wrongKey },
            timeout: 4_000
        }),
        (error) => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, /gateway rejected the device credential/);
            assert.ok(!error.stderr.includes(wrongKey));
            return true;
        }
    );
});

test('a filesystem root or home-level workspace refuses file mutations', async () => {
    const home = userInfo().homedir;
    for (const workspacePath of ['/', home, join(home, '..')]) {
        const workspace = await createWorkspaceTools({ workspacePath });
        try {
            for (const [tool, args] of [
                ['write_file', { path: 'notes.txt', content: 'updated' }],
                ['edit_block', { file_path: 'notes.txt', old_string: 'old', new_string: 'updated' }],
                ['workspace_save_markdown', { path: 'notes.md', content: 'updated', revision: '0'.repeat(64) }],
                ['move_file', { source: 'notes.txt', destination: 'moved.txt' }],
                ['create_directory', { path: 'new-directory' }]
            ]) {
                await assert.rejects(workspace.call(tool, args, Date.now() + 5_000), {
                    message: 'WORKSPACE_WRITE_DISABLED'
                });
            }
        } finally {
            workspace.close();
        }
    }
});

test('the CLI shows remote usage and rejects clear-text WebSocket URLs', async () => {
    const { stdout } = await exec(process.execPath, [cli, 'remote', '--help']);
    assert.match(stdout, /personal-mac-mcp remote/);
    await assert.rejects(
        exec(process.execPath, [cli, 'remote'], {
            env: { ...process.env, MAC_MCP_URL: 'ws://127.0.0.1/agent', MAC_MCP_DEVICE_KEY: 'test-key' },
            timeout: 4_000
        }),
        (error) => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, /MAC_MCP_URL must be a wss:\/\/ URL/);
            return true;
        }
    );
});

async function sendCall(socket, call) {
    const response = once(socket, 'message');
    socket.send(JSON.stringify(call));
    const [data] = await response;
    return JSON.parse(data.toString());
}
