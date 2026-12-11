import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir, userInfo } from 'node:os';
import { join, relative } from 'node:path';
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
        `MAC_MCP_URL=${url}`, `MAC_MCP_DEVICE_KEY=${deviceKey}`, `MAC_MCP_WORKSPACE=${temp}`, ''
    ].join('\n'), { mode: 0o600 });
    const env = { ...process.env, HOME: temp, NODE_EXTRA_CA_CERTS: cert };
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
    assert.match(ready.connection_id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(ready, { type: 'ready', tool_protocol_version: 3, native_commands: true,
        shell_commands: true, durable_tasks: true, connection_id: ready.connection_id });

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
    const listed = await sendCall(first, { ...call, id: 'list', tool: 'list_files', args: { path: '.' } });
    assert.ok(listed.result.entries.some(entry => entry.path === 'private.txt'));
    const file = await sendCall(first, { ...call, id: 'read', tool: 'read_file', args: { path: 'private.txt' } });
    assert.equal(file.result.content, 'synthetic private content');
    const written = await sendCall(first, { ...call, id: 'write', tool: 'write_file', args: {
        path: 'writable/notes.txt', content: 'updated'
    } });
    assert.equal(written.result.path, 'writable/notes.txt');
    assert.equal(readFileSync(join(writable, 'notes.txt'), 'utf8'), 'updated');
    assert.deepEqual(await sendCall(first, { ...call, id: 'control-file', tool: 'write_file', args: {
        path: 'writable/remote.env', content: ''
    } }), { type: 'result', id: 'control-file', error: { code: 'WRITE_PATH_DENIED' } });
    assert.deepEqual(await sendCall(first, { ...call, id: 'workspace-options', tool: 'read_multiple_files', args: {
        paths: ['private.txt'], extra: true
    } }), { type: 'result', id: 'workspace-options', error: { code: 'INVALID_ARGUMENTS' } });
    assert.deepEqual(await sendCall(first, { ...call, id: 'host-options', tool: 'start_process', args: {
        command: 'uname -s', shell: '/tmp/untrusted-shell'
    } }), { type: 'result', id: 'host-options', error: { code: 'INVALID_ARGUMENTS' } });
    if (process.platform === 'darwin') {
        const shell = await sendCall(first, { ...call, id: 'headless-shell', tool: 'start_process', args: {
            command: 'test ! -t 0 && test ! -t 1 && test ! -t 2 && printf hello', shell: 'sh'
        } });
        assert.equal(shell.type, 'result');
        assert.equal(shell.id, 'headless-shell');
        assert.equal(shell.result?.exit_code, 0);
        assert.equal(shell.result?.output, 'hello');
    }
    const secondConnection = once(connected, 'ready', { signal: t.signal });
    first.close(1001);
    const [second, nextReady] = await secondConnection;
    assert.match(nextReady.connection_id, /^[a-f0-9-]{36}$/);
    assert.notEqual(nextReady.connection_id, ready.connection_id);
    assert.deepEqual(nextReady, { ...ready, connection_id: nextReady.connection_id });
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

test('a filesystem root or home-level workspace allows file writes and Markdown editing', async t => {
    const home = realpathSync(userInfo().homedir);
    const fixture = mkdtempSync(join(home, 'personal-mac-mcp-write-'));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const notes = join(fixture, 'notes.md');
    const envFile = join(fixture, 'remote.env');
    for (const workspacePath of ['/', home, join(home, '..')]) {
        const workspace = await createWorkspaceTools({ workspacePath, envFile });
        try {
            const path = relative(workspacePath, notes);
            const call = (tool, args) => workspace.call(tool, args, Date.now() + 5_000, t.signal);
            await call('write_file', { path, content: 'original' });
            const preview = await call('workspace_file_preview', { path });
            assert.equal(preview.content, 'original');
            assert.equal(preview.editable, true);
            await call('workspace_save_markdown', { path, content: 'updated', revision: preview.revision });
            assert.equal(readFileSync(notes, 'utf8'), 'updated');
            await assert.rejects(call('write_file', { path: relative(workspacePath, envFile), content: '' }), {
                message: 'WRITE_PATH_DENIED'
            });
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
    const messages = on(socket, 'message', { close: ['close'] });
    socket.send(JSON.stringify(call));
    for await (const [data] of messages) {
        const message = JSON.parse(data.toString());
        if (message.type !== 'log') return message;
    }
    throw new Error('The device disconnected before returning a tool result.');
}
