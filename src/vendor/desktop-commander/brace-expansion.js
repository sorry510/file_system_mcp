// From DesktopCommanderMCP v0.3.5, MIT. See LICENSE in this directory.
export const MAX_BRACE_WORDS = 1000;
const MAX_BRACE_STEPS = 10_000_000;
export function quotedChars(text) {
    return Array.from(text || [
        ''
    ], (char)=>({
            char,
            quoted: true
        }));
}
export function unquotedChars(text) {
    const chars = [];
    const all = Array.from(text);
    for(let i = 0; i < all.length; i++){
        if (all[i] === '\\' && i + 1 < all.length) {
            chars.push({
                char: all[++i],
                quoted: true
            });
        } else {
            chars.push({
                char: all[i],
                quoted: false
            });
        }
    }
    return chars;
}
export function braceWords(chars, { semantics = 'legacy' } = {}) {
    const words = [];
    const steps = {
        left: MAX_BRACE_STEPS,
        semantics
    };
    let read = 0;
    try {
        for (const word of expand(chars, steps)){
            if (++read > MAX_BRACE_WORDS) return null;
            take(steps, word.text.length);
            if (word.text !== '' || word.quoted) words.push(word.text);
        }
    } catch (error) {
        if (error instanceof TooManySteps) return null;
        throw error;
    }
    return words;
}
class TooManySteps extends Error {
}
function take(steps, n) {
    steps.left -= n;
    if (steps.left < 0) throw new TooManySteps();
}
const isSyntax = (c, char)=>!c.quoted && c.char === char;
const textOf = (chars)=>chars.map((c)=>c.char).join('');
function* expand(chars, steps) {
    const brace = findBrace(chars, steps);
    if (!brace) {
        yield {
            text: textOf(chars),
            quoted: chars.some((c)=>c.quoted)
        };
        return;
    }
    const preamble = chars.slice(0, brace.open);
    const postscript = chars.slice(brace.close + 1);
    for (const middle of middles(chars, brace, steps)){
        for (const end of expand(postscript, steps)){
            yield {
                text: textOf(preamble) + middle.text + end.text,
                quoted: preamble.some((c)=>c.quoted) || middle.quoted || end.quoted
            };
        }
    }
}
function* middles(chars, brace, steps) {
    if ('text' in brace) {
        for (const text of sequence(brace.text, steps))yield {
            text,
            quoted: text === ''
        };
        return;
    }
    const bounds = [
        brace.open,
        ...brace.commas,
        brace.close
    ];
    for(let k = 0; k + 1 < bounds.length; k++){
        yield* expand(chars.slice(bounds[k] + 1, bounds[k + 1]), steps);
    }
}
const NUMBERS = /^([-+]?\d+)\.\.([-+]?\d+)(?:\.\.([-+]?\d+))?$/;
const LETTERS = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([-+]?\d+))?$/;
function findBrace(chars, steps) {
    take(steps, chars.length);
    const { semantics } = steps;
    for(let open = 0; open < chars.length; open++){
        if (!isSyntax(chars[open], '{')) continue;
        let depth = 0;
        let close = -1;
        const commas = [];
        let i = open + 1;
        for(; i < chars.length && close < 0; i++){
            if (isSyntax(chars[i], '{')) {
                depth++;
            } else if (isSyntax(chars[i], '}')) {
                if (depth === 0) close = i;
                else depth--;
            } else if (depth === 0 && isSyntax(chars[i], ',')) {
                commas.push(i);
            }
        }
        take(steps, i - open);
        if (close < 0) continue;
        if (commas.length > 0) return {
            open,
            close,
            commas
        };
        const inside = chars.slice(open + 1, close);
        const text = textOf(inside);
        const range = NUMBERS.exec(text) ?? LETTERS.exec(text);
        if (semantics === 'zsh' && range && (range[1].startsWith('+') || range[2].startsWith('+'))) continue;
        if (semantics === 'zsh' && range?.[3] !== undefined && (range[3].startsWith('+') || LETTERS.test(text))) continue;
        if (inside.every((c)=>!c.quoted) && range && !(semantics === 'bash3' && range[3] !== undefined)) {
            return {
                open,
                close,
                text
            };
        }
    }
    return null;
}
function* sequence(text, { semantics }) {
    const numbers = NUMBERS.exec(text);
    if (numbers) {
        const [, first, last, increment] = numbers;
        if (semantics === 'zsh' && increment !== undefined && Number(increment) === 0) {
            yield text;
            return;
        }
        let width = semantics !== 'bash3' && (/^-?0\d/.test(first) || /^-?0\d/.test(last)) ? Math.max(first.length, last.length) : 0;
        if (semantics === 'zsh' && width) width = /^-?0\d/.test(first) ? first.length : last.length;
        const pad = (n)=>n < 0 ? '-' + String(-n).padStart(width - 1, '0') : String(n).padStart(width, '0');
        for (const n of range(Number(first), Number(last), {
            increment,
            semantics
        }))yield pad(n);
        return;
    }
    const [, first, last, increment] = LETTERS.exec(text);
    for (const n of range(first.charCodeAt(0), last.charCodeAt(0), {
        increment,
        semantics
    })){
        if (n === 0x5c && (semantics === 'bash3' || semantics === 'bash5.2')) yield '';
        if (n !== 0x5c || semantics === 'zsh') yield String.fromCharCode(n);
    }
}
function* range(from, to, { increment, semantics }) {
    if (semantics === 'zsh' && Number(increment) < 0) [from, to] = [
        to,
        from
    ];
    const size = Math.abs(Number(increment ?? 1)) || 1;
    const step = from <= to ? size : -size;
    for(let n = from; Math.abs(n - from) <= Math.abs(to - from); n += step)yield n;
}
