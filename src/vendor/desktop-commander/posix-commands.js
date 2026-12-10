// From DesktopCommanderMCP v0.3.5, MIT. See LICENSE in this directory.
import { parse, forEachChild } from 'unbash';
import { braceWords, quotedChars, unquotedChars, MAX_BRACE_WORDS } from './brace-expansion.js';
import { posixBraceSemantics } from './posix-shell-capabilities.js';
const STATIC_PARTS = new Set([
    'Literal',
    'SingleQuoted',
    'AnsiCQuoted'
]);
const VANISHING_PARTS = new Set([
    'SimpleExpansion',
    'ParameterExpansion',
    'CommandExpansion'
]);
const FUNCTION_REMOVERS = new Set([
    'unset',
    'unfunction',
    'unhash',
    'disable'
]);
const DROPPED_IF_EMPTY = '\0$';
const KEPT_IF_EMPTY = '\0"';
const MAY_VANISH = /^(?:\0\$\w*)+$/;
const CODE_RUNNERS = new Set([
    'eval',
    'emulate',
    'trap',
    'mapfile',
    'readarray',
    '.',
    'source',
    'alias'
]);
const COMMAND_PREFIXES = new Set([
    'builtin',
    'command',
    'noglob',
    'nocorrect'
]);
function wordValue(word) {
    return (word.parts ?? []).every((part)=>partValue(part) !== null) ? word.value : null;
}
function partValue(part) {
    if (part.type === 'DoubleQuoted' || part.type === 'LocaleString') {
        if (!part.parts.every((inner)=>inner.type === 'Literal')) return null;
        return part.parts.map((inner)=>inner.type === 'Literal' ? inner.value : '').join('');
    }
    return STATIC_PARTS.has(part.type) && 'value' in part ? part.value : null;
}
function braceChars(word) {
    const chars = [];
    for (const part of word.parts ?? []){
        if (part.type !== 'BraceExpansion') {
            chars.push(...partChars(part));
            continue;
        }
        let at = part.pos;
        for (const inner of part.parts ?? []){
            chars.push(...unquotedChars(part.text.slice(at - part.pos, inner.pos - part.pos)));
            chars.push(...inner.type === 'Literal' ? unquotedChars(inner.text) : partChars(inner));
            at = inner.end;
        }
        chars.push(...unquotedChars(part.text.slice(at - part.pos)));
    }
    return chars;
}
function partChars(part) {
    const value = partValue(part);
    if (value !== null) return quotedChars(value);
    return quotedChars(VANISHING_PARTS.has(part.type) ? DROPPED_IF_EMPTY : KEPT_IF_EMPTY);
}
function wordsMade(word, options) {
    if (!word.parts?.some((part)=>part.type === 'BraceExpansion')) {
        return [
            {
                value: wordValue(word),
                mayVanish: mayVanish(word)
            }
        ];
    }
    const made = braceWords(braceChars(word), options);
    return made && made.map((text)=>({
            value: text.includes('\0') ? null : text,
            mayVanish: MAY_VANISH.test(text)
        }));
}
const BRACE_LIMIT_ERROR = `brace expansion makes more than ${MAX_BRACE_WORDS} words, or takes too long to read`;
function commandWords(words, options) {
    const expanded = [];
    for (const source of words){
        const made = wordsMade(source, options);
        if (made === null) {
            if (!expanded.some((word)=>!word.mayVanish)) return null;
            return {
                words: expanded,
                argumentError: BRACE_LIMIT_ERROR
            };
        }
        expanded.push(...made.map((word)=>({
                ...word,
                source
            })));
    }
    return {
        words: expanded
    };
}
function commandNames(expanded) {
    const names = [];
    const runtimeSources = new Set();
    for(let index = 0; index < expanded.length; index++){
        const name = expanded[index];
        if (name.value !== null || !runtimeSources.has(name.source)) {
            names.push({
                index,
                name
            });
            if (name.value === null) runtimeSources.add(name.source);
        }
        if (!name.mayVanish) break;
    }
    return names;
}
function mayVanish(word) {
    const parts = word.parts ?? [];
    return parts.length > 0 && parts.every((part)=>VANISHING_PARTS.has(part.type));
}
function mayRemoveFunction(command, name) {
    const at = command.words.findIndex((word)=>word !== null && FUNCTION_REMOVERS.has(word));
    return at >= 0 && command.words.slice(at + 1).some((word)=>word === null || word === name);
}
function mayRunUnreadCode(command) {
    const { words } = command;
    let at = 0;
    while(COMMAND_PREFIXES.has(words[at] ?? '')){
        at++;
        while(words[at]?.startsWith('-'))at++;
    }
    const name = words[at];
    return name === null || name !== undefined && CODE_RUNNERS.has(name);
}
export async function readPosixCommands(command, selectedShell) {
    const semantics = selectedShell === undefined ? 'legacy' : await posixBraceSemantics(selectedShell) ?? 'legacy';
    const options = {
        semantics
    };
    const script = parse(command);
    let parseError;
    const commands = [];
    const visit = (node, backticksStart)=>{
        if (node.type === 'Script') parseError ??= node.errors?.[0]?.message;
        if (node.type === 'Command' && node.name) {
            const words = [
                node.name,
                ...node.args.filter((arg)=>arg.type === 'Word')
            ];
            const expanded = commandWords(words, options);
            if (expanded === null) {
                parseError ??= BRACE_LIMIT_ERROR;
            } else {
                const candidates = commandNames(expanded.words).map(({ index, name })=>{
                    const remaining = expanded.words.slice(index);
                    return {
                        name: name.value ?? name.source.text,
                        words: remaining.map((word)=>word.value),
                        written: remaining.map((word)=>word.source.text),
                        wordTexts: remaining.map((word)=>word.value ?? word.source.value),
                        start: backticksStart ?? (name.source === words[0] ? node.pos : name.source.pos),
                        nameAtRunTime: name.value === null,
                        ...expanded.argumentError === undefined ? {} : {
                            argumentError: expanded.argumentError
                        }
                    };
                });
                const unsafePrefix = candidates.some((candidate)=>candidate.nameAtRunTime || COMMAND_PREFIXES.has(candidate.words[0] ?? '') || mayRunUnreadCode(candidate));
                if (expanded.argumentError !== undefined && unsafePrefix) {
                    parseError ??= expanded.argumentError;
                } else {
                    commands.push(...candidates);
                }
            }
        }
        const inBackticks = node.type === 'CommandExpansion' && node.text.startsWith('`');
        const childBackticksStart = inBackticks ? backticksStart ?? node.pos : backticksStart;
        forEachChild(node, (child)=>visit(child, childBackticksStart));
    };
    visit(script, undefined);
    if (parseError !== undefined) return {
        commands: [],
        functions: [],
        parseError
    };
    const functions = [];
    const statements = commands.some((command)=>command.argumentError !== undefined || mayRunUnreadCode(command)) ? [] : script.commands;
    for (const statement of statements){
        if (statement.command.type !== 'Function' || statement.background) continue;
        const name = statement.command.name.value;
        if (!commands.some((command)=>mayRemoveFunction(command, name))) {
            functions.push({
                name,
                end: statement.command.end
            });
        }
    }
    return {
        commands: commands.sort((a, b)=>a.start - b.start),
        functions
    };
}
