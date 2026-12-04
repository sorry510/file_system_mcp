import { ToolError, pathParts } from './tool-protocol.js';

const executables = new Map([
    ['sw_vers', '/usr/bin/sw_vers'], ['uname', '/usr/bin/uname'], ['uptime', '/usr/bin/uptime'],
    ['date', '/bin/date'], ['pwd', '/bin/pwd'], ['ls', '/bin/ls'], ['cat', '/bin/cat'],
    ['head', '/usr/bin/head'], ['tail', '/usr/bin/tail'], ['wc', '/usr/bin/wc'], ['sleep', '/bin/sleep']
]);
const systemFlags = new Map([
    ['sw_vers', ['-productName', '-productVersion', '-buildVersion']],
    ['uname', ['-a', '-s', '-r', '-v', '-m', '-p', '-n']],
    ['uptime', []], ['date', ['-u']], ['pwd', ['-P']]
]);

function denied() {
    throw new ToolError('COMMAND_DENIED');
}

function words(command) {
    if (typeof command !== 'string' || /[\x00-\x08\x0a-\x1f\x7f]/.test(command)) denied();
    const token = /"([^"]*)"|'([^']*)'|([^\s"'\\|;&<>()$`]+)/y;
    const space = /[ \t]*/y;
    const result = [];
    let cursor = 0;
    while (cursor < command.length) {
        space.lastIndex = cursor;
        space.exec(command);
        if (space.lastIndex === command.length) break;
        if (result.length > 0 && cursor === space.lastIndex) denied();
        token.lastIndex = space.lastIndex;
        const match = token.exec(command);
        if (!match) denied();
        result.push(match[1] ?? match[2] ?? match[3]);
        cursor = token.lastIndex;
    }
    if (result.length === 0) denied();
    return result;
}

function fileArgs(name, operands) {
    const args = [...operands];
    const path = args.pop();
    if (path === undefined || path.startsWith('-')) denied();
    pathParts(path, false);
    if (name === 'cat' && args.length) denied();
    if (name === 'wc' && args.some(arg => !/^-[clmw]+$/.test(arg))) denied();
    if (name === 'head' || name === 'tail') {
        let seenLines = false;
        let seenFollow = false;
        for (let index = 0; index < args.length; index++) {
            const flag = args[index];
            if (flag === '-n' && !seenLines && /^[0-9]{1,4}$/.test(args[index + 1] ?? '') && Number(args[index + 1]) <= 1000) {
                seenLines = true;
                index++;
            } else if (name === 'tail' && flag === '-f' && !seenFollow) {
                seenFollow = true;
            } else {
                denied();
            }
        }
    }
    return { args, file: path };
}

export function planMacCommand(command) {
    const [program, ...operands] = words(command);
    const name = executables.has(program) ? program : [...executables].find(([, path]) => path === program)?.[0];
    if (!name) denied();
    const executable = executables.get(name);
    if (systemFlags.has(name)) {
        if (operands.some(arg => !systemFlags.get(name).includes(arg))) denied();
        return { executable, args: operands, ...(name === 'pwd' ? { directory: '.' } : {}) };
    }
    if (name === 'sleep') {
        if (operands.length !== 1 || !/^[0-9]{1,4}$/.test(operands[0]) || Number(operands[0]) > 1800) denied();
        return { executable, args: operands };
    }
    if (name === 'ls') {
        const last = operands.at(-1);
        const directory = last && !last.startsWith('-') ? operands.pop() : '.';
        if (operands.some(arg => !/^-[1Aahl]+$/.test(arg))) denied();
        pathParts(directory, true);
        return { executable, args: operands, directory };
    }
    if (name === 'cat' && operands.length === 0) return { executable, args: [], interactive: true };
    return { executable, ...fileArgs(name, operands) };
}
