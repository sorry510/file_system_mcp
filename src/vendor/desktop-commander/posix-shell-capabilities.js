// From DesktopCommanderMCP v0.3.5, MIT. See LICENSE in this directory.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
const launchCwd = fs.realpathSync(process.cwd());
const launchPathValue = process.env.PATH ?? '';
const launchEnv = {
    ...process.env
};
const launchPath = launchPathValue.split(path.delimiter).map((folder)=>path.resolve(launchCwd, folder));
for (const name of Object.keys(launchEnv))if (name.toLowerCase() === 'path') delete launchEnv[name];
launchEnv.PATH = launchPath.join(path.delimiter);
delete launchEnv.BASH_ENV;
delete launchEnv.ENV;
delete launchEnv.ZDOTDIR;
const endpoints = new Map();
const aliases = new Map();
const names = process.platform === 'win32' ? [
    'bash.exe',
    'zsh.exe'
] : [
    'bash',
    'zsh'
];
const key = (file)=>process.platform === 'win32' ? file.toLowerCase() : file;
function nativeFile(file) {
    let descriptor;
    try {
        const real = fs.realpathSync(file);
        if (!isLaunchExecutable(real)) return undefined;
        descriptor = fs.openSync(real, 'r');
        const header = Buffer.alloc(4);
        if (fs.readSync(descriptor, header, 0, 4, 0) !== 4) return undefined;
        const magic = header.toString('hex');
        return magic.startsWith('4d5a') || [
            '7f454c46',
            'feedface',
            'feedfacf',
            'cefaedfe',
            'cffaedfe',
            'cafebabe',
            'bebafeca',
            'cafebabf',
            'bfbafeca'
        ].includes(magic) ? real : undefined;
    } catch  {
        return undefined;
    } finally{
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
}
function capture(file) {
    const real = nativeFile(file);
    if (real === undefined) return undefined;
    let endpoint = endpoints.get(key(real));
    if (endpoint === undefined) {
        if (endpoints.size >= 32) return undefined;
        endpoint = {
            file: real
        };
        endpoints.set(key(real), endpoint);
    }
    aliases.set(key(file), endpoint);
    aliases.set(key(real), endpoint);
    return endpoint;
}
function isLaunchExecutable(file) {
    try {
        fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch  {
        return false;
    }
}
for (const name of names){
    let first = true;
    for (const folder of launchPath){
        const file = path.join(folder, name);
        if (!isLaunchExecutable(file)) continue;
        const endpoint = capture(file);
        if (first) aliases.set(key(name), endpoint);
        first = false;
    }
}
const standards = process.platform === 'win32' ? [
    path.join(launchEnv.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(launchEnv.ProgramFiles ?? 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe')
] : [
    '/bin/bash',
    '/usr/bin/bash',
    '/usr/local/bin/bash',
    '/opt/homebrew/bin/bash',
    '/bin/zsh',
    '/usr/bin/zsh',
    '/usr/local/bin/zsh',
    '/opt/homebrew/bin/zsh'
];
for (const file of standards)capture(file);
export function posixBraceSemantics(shell) {
    const bare = !shell.includes('/') && !shell.includes('\\');
    const endpoint = aliases.get(key(bare ? shell : path.resolve(launchCwd, shell)));
    if (endpoint === undefined) return Promise.resolve(undefined);
    endpoint.semantics ??= new Promise((resolve)=>{
        execFile(endpoint.file, [
            '--version'
        ], {
            cwd: launchCwd,
            env: launchEnv,
            timeout: 1000,
            maxBuffer: 4096,
            windowsHide: true,
            encoding: 'utf8'
        }, (error, stdout)=>{
            if (error) return resolve(undefined);
            const version = /^GNU bash, version (\d+)\.(\d+)(?:\D|$)/.exec(stdout);
            if (version?.[1] === '3' && version[2] === '2') return resolve('bash3');
            if (version?.[1] === '5' && version[2] === '2') return resolve('bash5.2');
            if (version && [
                '4',
                '5'
            ].includes(version[1])) return resolve('legacy');
            if (/^zsh 5\.9(?:\D|$)/.test(stdout)) return resolve('zsh');
            resolve(undefined);
        });
    });
    return endpoint.semantics;
}
