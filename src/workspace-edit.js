const normalize = text => text.trim().replace(/\s+/g, ' ').toLowerCase();

function shingles(text) {
    const counts = new Map();
    for (let i = 0; i + 1 < text.length; i++) {
        const pair = text.slice(i, i + 2);
        counts.set(pair, (counts.get(pair) ?? 0) + 1);
    }
    return counts;
}

export function closestText(text, wanted) {
    if (wanted.length < 4 || wanted.length > 512) return null;
    const length = wanted.split(/\r\n|\r|\n/).length;
    if (length > 12) return null;
    const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
    const query = normalize(wanted);
    const terms = shingles(query);
    let best;
    let score = 0.5;
    for (let index = 0; index <= lines.length - length && index < 30_000; index++) {
        const original = lines.slice(index, index + length).join('').replace(/(?:\r\n|\r|\n)$/, '');
        if (original.length > wanted.length * 2) continue;
        const candidate = normalize(original);
        if (candidate.length < query.length / 2) continue;
        let matched = 0;
        for (const [term, count] of shingles(candidate)) matched += Math.min(count, terms.get(term) ?? 0);
        const near = (2 * matched) / (candidate.length + query.length - 2);
        if (near > score) {
            score = near;
            best = { line: index + 1, similarity: Math.round(near * 100), suggestion: original.toWellFormed() };
            if (score === 1) break;
        }
    }
    return best;
}
