#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { readRemoteConfig, runRemote } from '../src/remote.js';

const usage = `Usage: personal-mac-mcp remote [--env-file FILE]

Connect to your MCP gateway from this Mac. Press Ctrl+C to disconnect.

MAC_MCP_URL         WSS device endpoint, e.g. wss://mcp.example.com/agent
MAC_MCP_DEVICE_KEY  Device credential shared with your gateway
MAC_MCP_WORKSPACE   Optional absolute directory for file tools
MAC_MCP_WRITE_WORKSPACE      Optional directory for approved file changes
MAC_MCP_DESKTOP_HELPER        Optional absolute path to the macOS helper
MAC_MCP_DESKTOP_BUNDLE_ID     Bundle ID of the permitted application
MAC_MCP_DESKTOP_WINDOW_TITLE  Exact title of the permitted window

Load settings with --env-file or set them in the environment.`;

async function main() {
    const [command, ...args] = process.argv.slice(2);
    if (!command || command === '--help' || command === '-h') {
        console.log(usage);
        return;
    }
    if (command !== 'remote') {
        throw new Error('Unknown command. Use --help for usage.');
    }

    const { values } = parseArgs({
        args,
        options: {
            help: { type: 'boolean', short: 'h' },
            'env-file': { type: 'string' }
        }
    });

    if (values.help) {
        console.log(usage);
        return;
    }

    const fileEnv = values['env-file']
        ? parseEnv(readFileSync(values['env-file'], 'utf8'))
        : {};
    const config = { ...readRemoteConfig({ ...fileEnv, ...process.env }), envFile: values['env-file'] };

    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        await runRemote(config, controller.signal);
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}

try {
    await main();
} catch (error) {
    console.error(`personal-mac-mcp: ${error.message}`);
    process.exitCode = 1;
}
