const assert = require('assert');
const {
    boundedDamerauLevenshtein,
    buildSearchForms,
    matchSearchText,
    normalizeSearchText,
    parseSearchQuery
} = require('../search-core');

assert.strictEqual(normalizeSearchText('  Xiàng-Mù  '), 'xiang mu');
assert.deepStrictEqual(buildSearchForms('项目计划').pinyinFull, 'xiangmujihua');

for (const [text, query] of [
    ['项目计划', '项目'],
    ['项目计划', 'xiangmu'],
    ['项目计划', 'xm'],
    ['项目计划', 'xmjh'],
    ['项目计划', '项目 jihua'],
    ['项目计划', '计划 项目'],
    ['重庆项目', 'chongqing'],
    ['银行流水', 'yinhang'],
    ['会计记录', 'kuaiji']
]) {
    const result = matchSearchText(text, parseSearchQuery(query), { kind: 'title' });
    assert.ok(result, `Expected ${JSON.stringify(query)} to match ${JSON.stringify(text)}`);
    assert.ok(result.score > 0);
}

assert.strictEqual(boundedDamerauLevenshtein('xiangmu', 'xianmgu', 2), 1);
const fuzzy = matchSearchText('项目', 'xianmgu', { kind: 'title' });
assert.ok(fuzzy);
assert.strictEqual(fuzzy.matchType, 'pinyin-fuzzy');
assert.ok(fuzzy.ranges.length > 0);

const initials = matchSearchText('项目计划', 'xmjh', { kind: 'heading' });
assert.deepStrictEqual(initials.ranges, [{ start: 0, end: 4 }]);
assert.strictEqual(matchSearchText('完全无关', 'xiangmu', { kind: 'title' }), null);

console.log('Search core check passed.');
