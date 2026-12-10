import { basename } from 'node:path';
import { ToolError } from './tool-protocol.js';
import { readPosixCommands } from './vendor/desktop-commander/posix-commands.js';

const macShells = new Map([
    ['sh', []],
    ['bash', ['--noprofile', '--norc']],
    ['zsh', ['-f']]
]);
const blocked = new Set([
    'sudo', 'su', 'doas', 'rm', 'rmdir', 'unlink', 'shred', 'dd', 'mkfs', 'fdisk', 'diskutil',
    'mount', 'umount', 'shutdown', 'reboot', 'halt', 'poweroff', 'launchctl', 'csrutil', 'spctl',
    'kill', 'killall', 'pkill', 'chmod', 'chown', 'chgrp', 'visudo',
    'eval', 'trap', 'alias', 'enable', 'disable', 'autoload',
    'setsid', 'timeout', 'gtimeout', 'chroot', 'fish', 'dash', 'ksh', 'csh', 'tcsh'
]);
const findActions = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function shellName(shell) {
    const name = basename(shell);
    return macShells.has(name) && (shell === name || shell === `/bin/${name}`) ? name : undefined;
}

function wrappedProgram(program, args) {
    let next = 0;
    while (next < args.length) {
        const arg = args[next];
        if (arg === '--') return args.slice(next + 1);
        if (arg === null) return null;
        if (program === 'env' && (arg === '-i' || arg === '-' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))) next++;
        else if (program === 'env' && arg === '-u' && typeof args[next + 1] === 'string') next += 2;
        else if (program === 'xargs' && /^-[0prt]+$/.test(arg)) next++;
        else if (program === 'xargs' && /^-[EILnPs]$/.test(arg) && typeof args[next + 1] === 'string') next += 2;
        else if (program === 'nice' && /^-\d+$/.test(arg)) next++;
        else if (program === 'nice' && arg === '-n' && /^-?\d+$/.test(args[next + 1] ?? '')) next += 2;
        else return arg.startsWith('-') ? null : args.slice(next);
    }
    return [];
}

async function checkWords([word, ...args], depth) {
    if (typeof word !== 'string' || depth >= 12) return false;
    const program = basename(word).toLowerCase();
    if (blocked.has(program) || program.startsWith('mkfs.')) return false;
    if (['command', 'builtin', 'noglob', 'nocorrect', 'exec'].includes(program)) {
        if (program === 'command' && ['-v', '-V'].includes(args[0])) return true;
        if (program === 'command' && args[0] === '-p') args.shift();
        if (args[0] === '--') args.shift();
        return checkWords(args, depth + 1);
    }
    if (['env', 'xargs', 'nice', 'nohup'].includes(program)) {
        const nested = wrappedProgram(program, args);
        return nested !== null && (nested.length ? checkWords(nested, depth + 1) : program !== 'nohup');
    }
    if (macShells.has(program)) {
        for (const [index, arg] of args.entries()) {
            if (arg === '--') break;
            if (arg === null || arg === '-') return false;
            if (!arg.startsWith('-')) break;
            if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
                const script = args[index + 1];
                return typeof script === 'string' && checkText(script, `/bin/${program}`, depth + 1);
            }
            if (!['--noprofile', '--norc', '-f', '-e', '-u', '-x', '-n'].includes(arg)) return false;
        }
    }
    if (program === 'find') {
        if (args.includes('-delete')) return false;
        for (const [index, arg] of args.entries()) {
            if (findActions.has(arg) && !await checkWords(args.slice(index + 1), depth + 1)) return false;
        }
    }
    return true;
}

async function checkText(command, executable, depth = 0) {
    const { commands, parseError } = await readPosixCommands(command, executable);
    if (parseError !== undefined) return false;
    for (const { words, nameAtRunTime, argumentError } of commands) {
        if (nameAtRunTime || argumentError !== undefined || !await checkWords(words, depth)) return false;
    }
    return true;
}

export async function planMacCommand(command, requestedShell) {
    const name = requestedShell === undefined ? shellName(process.env.SHELL ?? '') ?? 'zsh' : shellName(requestedShell);
    if (!name) throw new ToolError('SHELL_UNSUPPORTED');
    const executable = `/bin/${name}`;
    try {
        if (await checkText(command, executable)) {
            return { executable, args: [...macShells.get(name), '-c', command] };
        }
    } catch {
        // Treat unreadable commands the same as explicit policy blocks.
    }
    throw new ToolError('COMMAND_DENIED');
}
