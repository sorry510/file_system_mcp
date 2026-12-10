import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { ToolError } from './tool-protocol.js';

export async function approveLocally(details, deadline, requestSignal) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) throw new ToolError('APPROVAL_REQUIRED');
    const remaining = Math.min(20_000, deadline - Date.now() - 250);
    if (remaining <= 0 || requestSignal.aborted) throw new ToolError('CALL_EXPIRED');
    const code = randomBytes(4).toString('hex');
    const description = JSON.stringify(details).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
        character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const terminal = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
    const cancelled = new AbortController();
    terminal.once('close', () => cancelled.abort(new ToolError('APPROVAL_REQUIRED')));
    const timer = setTimeout(() => cancelled.abort(new ToolError('APPROVAL_TIMEOUT')), remaining);
    const signal = AbortSignal.any([requestSignal, cancelled.signal]);
    try {
        const answer = await terminal.question(
            `\nRemote Mac request ${description}\n` +
            'The command can access files available to your Mac account, including files outside the workspace. Its output can be sent to the remote AI.\n' +
            `Enter ${code} within ${Math.ceil(remaining / 1000)}s to approve once, or Enter to deny.\n`,
            { signal }
        );
        if (requestSignal.aborted || Date.now() >= deadline) throw new ToolError('CALL_EXPIRED');
        if (cancelled.signal.aborted) throw cancelled.signal.reason;
        if (answer !== code) throw new ToolError('APPROVAL_DENIED');
    } catch (error) {
        if (requestSignal.aborted) throw new ToolError('CALL_EXPIRED');
        if (cancelled.signal.aborted) throw cancelled.signal.reason;
        if (error instanceof ToolError) throw error;
        throw new ToolError('APPROVAL_REQUIRED');
    } finally {
        clearTimeout(timer);
        terminal.close();
    }
}
