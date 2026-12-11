import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { inside } from './workspace-fs.js';

export async function findRipgrep(workspace) {
    const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
    const directories = new Set([...path, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']);
    const fold = value => value.normalize('NFD').toLowerCase();
    const root = fold(workspace.root);
    for (const directory of directories) {
        const candidate = join(directory, 'rg');
        try {
            const executable = await realpath(candidate);
            if (workspace.writable && (inside(root, fold(candidate)) || inside(root, fold(executable)))) continue;
            if (!(await stat(executable)).isFile()) continue;
            await access(executable, constants.X_OK);
            return executable;
        } catch { /* Search can run with the JavaScript matcher when rg is unavailable. */ }
    }
    return undefined;
}

export function matchingRecords(executable, needle, records, timeout) {
    const result = spawnSync(executable, [
        '--no-config', '--encoding', 'none', '--null-data', '--line-number', '--no-filename',
        '--max-columns', '1', '--color', 'never', '--fixed-strings', '-e', needle, '-'
    ], {
        env: {}, input: records.join('\0') + '\0', encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024
    });
    if (result.error || (result.status !== 0 && result.status !== 1) || typeof result.stdout !== 'string') return null;
    const matches = new Set();
    for (const row of result.stdout.split('\0')) {
        if (row === '') continue;
        const record = Number(/^(\d+):/.exec(row)?.[1]);
        if (!Number.isSafeInteger(record) || record < 1 || record > records.length) return null;
        matches.add(record - 1);
    }
    return (result.status === 0) === (matches.size > 0) ? matches : null;
}
