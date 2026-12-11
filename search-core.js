const { match: matchPinyin, pinyin } = require('pinyin-pro');

const HAN_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
const LATIN_RE = /[a-z]/i;
const SEARCH_FORMS_CACHE_LIMIT = 5000;
const searchFormsCache = new Map();

function stripDiacritics(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeSearchText(value) {
    return stripDiacritics(String(value || '').normalize('NFKC'))
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeSearchTextWithMap(value) {
    const source = String(value || '');
    const chars = Array.from(source);
    let normalized = '';
    const sourceIndexes = [];
    let previousWasSpace = true;

    chars.forEach((char, sourceIndex) => {
        const folded = stripDiacritics(char.normalize('NFKC')).toLowerCase();
        for (const outputChar of Array.from(folded)) {
            const isWord = /[\p{L}\p{N}]/u.test(outputChar);
            if (!isWord) {
                if (!previousWasSpace && normalized) {
                    normalized += ' ';
                    sourceIndexes.push(sourceIndex);
                    previousWasSpace = true;
                }
                continue;
            }
            normalized += outputChar;
            sourceIndexes.push(sourceIndex);
            previousWasSpace = false;
        }
    });

    if (normalized.endsWith(' ')) {
        normalized = normalized.slice(0, -1);
        sourceIndexes.pop();
    }
    return { normalized, sourceIndexes, sourceLength: chars.length };
}

function compactSearchText(value) {
    return normalizeSearchText(value).replace(/\s+/g, '');
}

function uniqueTokens(values) {
    return Array.from(new Set(values.map((value) => String(value || '').trim()).filter(Boolean)));
}

function buildShortTerms(normalized, syllables = [], initials = '') {
    const compact = String(normalized || '').replace(/\s+/g, '');
    const chars = Array.from(compact);
    const terms = [...chars];
    for (let index = 0; index < chars.length - 1; index++) {
        terms.push(`${chars[index]}${chars[index + 1]}`);
    }
    terms.push(...syllables);
    const initialChars = Array.from(initials);
    terms.push(...initialChars);
    for (let index = 0; index < initialChars.length - 1; index++) {
        terms.push(`${initialChars[index]}${initialChars[index + 1]}`);
    }
    return uniqueTokens(terms).join(' ');
}

function buildSearchForms(value) {
    const source = String(value || '');
    if (searchFormsCache.has(source)) {
        const cached = searchFormsCache.get(source);
        searchFormsCache.delete(source);
        searchFormsCache.set(source, cached);
        return cached;
    }
    const normalized = normalizeSearchText(source);
    let syllables = [];
    try {
        syllables = pinyin(source, {
            toneType: 'none',
            type: 'array',
            nonZh: 'consecutive'
        }).map((entry) => compactSearchText(entry)).filter(Boolean);
    } catch {
        syllables = [];
    }
    const pinyinSpaced = syllables.join(' ');
    const pinyinFull = syllables.join('');
    const initials = syllables.map((entry) => Array.from(entry)[0] || '').join('');

    const forms = {
        source,
        normalized,
        compact: normalized.replace(/\s+/g, ''),
        pinyinSpaced,
        pinyinFull,
        syllables,
        initials,
        shortTerms: buildShortTerms(normalized, syllables, initials)
    };
    searchFormsCache.set(source, forms);
    if (searchFormsCache.size > SEARCH_FORMS_CACHE_LIMIT) {
        searchFormsCache.delete(searchFormsCache.keys().next().value);
    }
    return forms;
}

function parseSearchQuery(value) {
    const raw = String(value || '').trim();
    const normalized = normalizeSearchText(raw);
    const compact = normalized.replace(/\s+/g, '');
    return {
        raw,
        normalized,
        compact,
        tokens: normalized ? normalized.split(' ') : [],
        hasHan: HAN_RE.test(raw),
        hasLatin: LATIN_RE.test(raw),
        isAsciiLike: Boolean(compact) && /^[a-z0-9]+$/i.test(compact)
    };
}

function mergeSourceIndexes(indexes) {
    const sorted = Array.from(new Set((indexes || []).filter(Number.isInteger))).sort((a, b) => a - b);
    const ranges = [];
    for (const index of sorted) {
        const previous = ranges[ranges.length - 1];
        if (previous && previous.end === index) {
            previous.end = index + 1;
        } else {
            ranges.push({ start: index, end: index + 1 });
        }
    }
    return ranges;
}

function findNormalizedRanges(source, normalizedQuery) {
    if (!normalizedQuery) return [];
    const mapped = normalizeSearchTextWithMap(source);
    const start = mapped.normalized.indexOf(normalizedQuery);
    if (start < 0) return [];
    const indexes = mapped.sourceIndexes.slice(start, start + normalizedQuery.length);
    return mergeSourceIndexes(indexes);
}

function boundedDamerauLevenshtein(left, right, maxDistance = 2) {
    const a = String(left || '');
    const b = String(right || '');
    if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
    const rows = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = 0; i <= a.length; i++) rows[i][0] = i;
    for (let j = 0; j <= b.length; j++) rows[0][j] = j;

    for (let i = 1; i <= a.length; i++) {
        let rowMinimum = maxDistance + 1;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            rows[i][j] = Math.min(
                rows[i - 1][j] + 1,
                rows[i][j - 1] + 1,
                rows[i - 1][j - 1] + cost
            );
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
            }
            rowMinimum = Math.min(rowMinimum, rows[i][j]);
        }
        if (rowMinimum > maxDistance) return maxDistance + 1;
    }
    return rows[a.length][b.length];
}

function findSubsequenceIndexes(text, query) {
    const indexes = [];
    let cursor = 0;
    for (const char of String(query || '')) {
        const index = String(text || '').indexOf(char, cursor);
        if (index < 0) return null;
        indexes.push(index);
        cursor = index + 1;
    }
    return indexes;
}

function getAllowedEditDistance(length) {
    if (length < 4) return 0;
    if (length <= 7) return 1;
    if (length <= 15) return 2;
    return Math.min(3, Math.floor(length * 0.15));
}

function getKindWeight(kind) {
    switch (kind) {
    case 'title': return 1.6;
    case 'heading': return 1.4;
    case 'task': return 1.25;
    case 'attachment': return 1.15;
    default: return 1;
    }
}

function matchSearchText(sourceText, queryInput, options = {}) {
    const source = String(sourceText || '');
    const query = typeof queryInput === 'string' ? parseSearchQuery(queryInput) : queryInput;
    if (!source || !query?.compact) return null;
    const forms = options.forms || buildSearchForms(source);
    const kind = options.kind || 'body';
    const weight = getKindWeight(kind);
    const rawIndex = forms.normalized.indexOf(query.normalized);
    if (rawIndex >= 0) {
        const exact = forms.normalized === query.normalized;
        const prefix = rawIndex === 0;
        return {
            score: (exact ? 100 : (prefix ? 92 : 85)) * weight,
            matchType: exact ? 'raw-exact' : (prefix ? 'raw-prefix' : 'raw-substring'),
            ranges: findNormalizedRanges(source, query.normalized),
            matchedBy: '原文'
        };
    }

    if (options.allowTokenMatch !== false && query.tokens.length > 1) {
        const tokenMatches = query.tokens.map((token) => matchSearchText(
            source,
            parseSearchQuery(token),
            { ...options, forms, allowTokenMatch: false }
        ));
        if (tokenMatches.every(Boolean)) {
            return {
                score: tokenMatches.reduce((sum, entry) => sum + entry.score, 0) / tokenMatches.length + 8 * weight,
                matchType: 'mixed-token',
                ranges: mergeSourceIndexes(tokenMatches.flatMap((entry) => entry.ranges.flatMap((range) => {
                    const indexes = [];
                    for (let index = range.start; index < range.end; index++) indexes.push(index);
                    return indexes;
                }))),
                matchedBy: query.hasHan && query.hasLatin ? '混合匹配' : '多词匹配'
            };
        }
    }

    if (query.isAsciiLike) {
        try {
            const indexes = matchPinyin(source, query.compact);
            if (Array.isArray(indexes) && indexes.length) {
                const fullExact = forms.pinyinFull === query.compact;
                const initialsExact = forms.initials === query.compact;
                const pinyinPrefix = forms.pinyinFull.startsWith(query.compact);
                const initialsPrefix = forms.initials.startsWith(query.compact);
                const baseScore = fullExact ? 80
                    : (initialsExact ? 72
                        : (pinyinPrefix ? 74
                            : (initialsPrefix ? 67 : 62)));
                return {
                    score: baseScore * weight,
                    matchType: initialsExact || initialsPrefix ? 'pinyin-initials' : 'pinyin',
                    ranges: mergeSourceIndexes(indexes),
                    matchedBy: initialsExact || initialsPrefix ? '拼音首字母' : '拼音'
                };
            }
        } catch {
            // Continue with the deterministic fallback forms.
        }

        const pinyinIndex = forms.pinyinFull.indexOf(query.compact);
        if (pinyinIndex >= 0) {
            return {
                score: (pinyinIndex === 0 ? 74 : 68) * weight,
                matchType: 'pinyin-substring',
                ranges: [],
                matchedBy: '拼音'
            };
        }

        const subsequence = findSubsequenceIndexes(forms.initials, query.compact);
        if (subsequence) {
            const gapPenalty = Math.max(0, subsequence[subsequence.length - 1] - subsequence.length + 1);
            return {
                score: Math.max(42, 58 - gapPenalty * 2) * weight,
                matchType: 'pinyin-subsequence',
                ranges: [],
                matchedBy: '拼音首字母'
            };
        }

        if (kind !== 'body' && forms.pinyinFull.length <= 128) {
            const maxDistance = getAllowedEditDistance(query.compact.length);
            if (maxDistance > 0) {
                let distance = maxDistance + 1;
                let bestComparable = '';
                const minimumLength = Math.max(1, query.compact.length - maxDistance);
                const maximumLength = Math.min(forms.pinyinFull.length, query.compact.length + maxDistance);
                for (let length = minimumLength; length <= maximumLength; length++) {
                    const comparable = forms.pinyinFull.slice(0, length);
                    const nextDistance = boundedDamerauLevenshtein(comparable, query.compact, maxDistance);
                    if (nextDistance < distance) {
                        distance = nextDistance;
                        bestComparable = comparable;
                    }
                }
                if (distance <= maxDistance) {
                    let ranges = [];
                    try {
                        ranges = mergeSourceIndexes(matchPinyin(source, bestComparable) || []);
                    } catch {
                        ranges = [];
                    }
                    return {
                        score: (60 - distance * 8) * weight,
                        matchType: 'pinyin-fuzzy',
                        ranges,
                        matchedBy: `拼音容错 ${distance}`,
                        editDistance: distance
                    };
                }
            }
        }
    }

    return null;
}

function buildSearchSnippet(sourceText, ranges = [], radius = 42) {
    const source = String(sourceText || '').trim();
    if (!source) return { text: '', ranges: [] };
    const first = ranges[0];
    if (!first) {
        const text = source.length > radius * 2 ? `${source.slice(0, radius * 2)}…` : source;
        return { text, ranges: [] };
    }
    const start = Math.max(0, first.start - radius);
    const last = ranges[ranges.length - 1];
    const end = Math.min(source.length, last.end + radius);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < source.length ? '…' : '';
    return {
        text: `${prefix}${source.slice(start, end)}${suffix}`,
        ranges: ranges.map((range) => ({
            start: range.start - start + prefix.length,
            end: range.end - start + prefix.length
        }))
    };
}

function buildFtsTrigrams(value) {
    const compact = compactSearchText(value);
    const chars = Array.from(compact);
    if (chars.length < 3) return [];
    const grams = [];
    for (let index = 0; index <= chars.length - 3; index++) {
        grams.push(chars.slice(index, index + 3).join(''));
    }
    return uniqueTokens(grams);
}

module.exports = {
    boundedDamerauLevenshtein,
    buildFtsTrigrams,
    buildSearchForms,
    buildSearchSnippet,
    compactSearchText,
    matchSearchText,
    normalizeSearchText,
    parseSearchQuery
};
