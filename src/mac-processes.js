import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ToolError } from './tool-protocol.js';

const exec = promisify(execFile);
const psOptions = { env: { LC_ALL: 'C' }, timeout: 2000, maxBuffer: 1024 * 1024 };

export async function isMacTaskRunnerAlive(pid, taskID, signal) {
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    try {
        const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], { ...psOptions, signal });
        return stdout.trimEnd().endsWith(`/mac-command-job.js ${taskID}`);
    } catch (error) {
        if (signal.aborted) throw new ToolError('CALL_EXPIRED');
        return error.code !== 1 || Boolean(error.stdout?.trim());
    }
}

export async function listMacProcesses(signal) {
    const { stdout } = await exec('/bin/ps', ['-axww', '-o', 'pid=,uid=,%cpu=,%mem=,command='], { ...psOptions, signal });
    const processes = [];
    let size = 0;
    for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!match || Number(match[2]) !== process.getuid()) continue;
        const [, pid, , cpu, memory, command] = match;
        const row = { pid: Number(pid), command, cpu, memory };
        size += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (size > 128 * 1024) return { processes, truncated: true };
        processes.push(row);
    }
    return { processes, truncated: false };
}

async function processIdentity(pid, signal) {
    try {
        const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'ppid=,uid=,lstart=,comm='], { ...psOptions, signal });
        const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(stdout.trim());
        return match && { parent: Number(match[1]), uid: Number(match[2]), description: match[3] };
    } catch (error) {
        if (error.code === 1 && !error.stdout?.trim()) return null;
        throw error;
    }
}

export async function killMacProcess(pid, deadline, signal) {
    if (pid <= 1 || pid === process.pid) throw new ToolError('COMMAND_DENIED');
    const target = await processIdentity(pid, signal);
    if (!target) throw new ToolError('PROCESS_NOT_FOUND');
    if (target.uid !== process.getuid() || target.uid === 0 || target.parent === process.pid) throw new ToolError('COMMAND_DENIED');
    for (let parent = process.ppid; parent > 1;) {
        if (pid === parent) throw new ToolError('COMMAND_DENIED');
        const ancestor = await processIdentity(parent, signal);
        if (!ancestor || ancestor.parent === parent) break;
        parent = ancestor.parent;
    }
    const isSameProcess = async () => {
        const current = await processIdentity(pid, signal);
        return current?.uid === target.uid && current.description === target.description;
    };
    if (!await isSameProcess()) throw new ToolError('PROCESS_NOT_FOUND');
    function send(name) {
        if (signal.aborted || Date.now() >= deadline) throw new ToolError('CALL_EXPIRED');
        try {
            process.kill(pid, name);
        } catch (error) {
            if (error.code !== 'ESRCH') throw new ToolError('OUTCOME_UNKNOWN');
        }
    }
    send('SIGTERM');
    try {
        for (let check = 0; check < 5; check++) {
            await delay(100, undefined, { signal });
            if (!await isSameProcess()) return { pid };
        }
        send('SIGKILL');
        await delay(150, undefined, { signal });
        if (!await isSameProcess()) return { pid };
    } catch {
        throw new ToolError('OUTCOME_UNKNOWN');
    }
    throw new ToolError('OUTCOME_UNKNOWN');
}
