'use strict';

const assert = require('node:assert/strict');
const { bars, render, sparkline } = require('../server/stats/open');

const now = Date.parse('2026-12-19T12:00:00Z');
const yesterday = '2026-12-18', today = '2026-12-19';
const points = Object.freeze([
    Object.freeze({ day: '2026-12-17', n: 60 }),
    Object.freeze({ day: yesterday, n: 80 }),
    Object.freeze({ day: today, n: 40 }),
]);
const seriesBefore = JSON.stringify(points);
const label = 'today so far 40, on pace for 80';
const line = sparkline(points, { now });
const chart = bars(points, 'Views', '', { now });
assert.ok(line.includes('<title>' + label + '</title>') && line.includes('aria-label="' + label + '"'));
assert.ok(chart.includes('<title>' + label + '</title>') && chart.includes('<figcaption class="os-pace-note">' + label + '</figcaption>'));

const solid = /<polyline points="([^"]+)"\/>/.exec(line)[1].split(' ');
const dash = /<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"\/>/.exec(line);
assert.equal(solid.length, 2, 'only the completed days form the solid line');
assert.equal(solid.at(-1), dash[1] + ',' + dash[2], 'the extension begins precisely where the solid line ends');
assert.equal(dash[2], dash[4], '40 at UTC noon projects to the same height as yesterday’s 80');
assert.ok(Number(dash[3]) > Number(dash[1]), 'today is a later point');
assert.ok(line.includes('<circle cx="' + dash[3] + '" cy="' + dash[4] + '"'));

function height(markup, re) {
    const tag = re.exec(markup)?.[0];
    assert.ok(tag, String(re));
    return Number(/\bheight="([^"]+)"/.exec(tag)?.[1]);
}
const previousHeight = height(chart, /<rect data-day="2026-12-18"[^>]+>/);
const paceHeight = height(chart, /<rect class="os-bar-pace"[^>]+>/);
const actualHeight = height(chart, /<rect class="os-bar-actual"[^>]+>/);
assert.equal(paceHeight, previousHeight);
assert.equal(actualHeight, paceHeight / 2, 'the filled portion is still the actual 40');
assert.match(chart, /180 in all, the busiest day 2026-12-18 with 80; today so far/);
assert.ok(chart.includes('<tr><td>2026-12-19</td><td>40</td></tr>'), 'the table records 40, never the projected 80');
assert.equal(JSON.stringify(points), seriesBefore, 'the input for tables/JSON/CSV is unchanged');

const early = Date.parse('2026-12-19T04:59:59.999Z');
for (const time of [early, Date.parse('2026-12-19T00:00:00Z')]) {
    assert.doesNotMatch(sparkline(points, { now: time }), /os-spark-pace|data-day="2026-12-19"/);
    const cut = bars(points, 'Views', '', { now: time });
    assert.doesNotMatch(cut, /os-bar-today|data-day="2026-12-19"/);
    assert.ok(cut.includes('180 in all') && cut.includes('<td>2026-12-19</td><td>40</td>'), 'early omission is visual only');
}
const atCut = Date.parse('2026-12-19T05:00:00Z');
assert.match(sparkline(points, { now: atCut }), /today so far 40, on pace for 192/);
assert.match(bars(points, 'Views', '', { now: atCut }), /today so far 40, on pace for 192/);

const zero = [points[1], { day: today, n: 0 }];
assert.match(sparkline(zero, { now }), /today so far 0, on pace for 0/);
const zeroBar = bars(zero, 'Views', '', { now });
assert.match(zeroBar, /<line class="os-bar-pace"/);
assert.equal(height(zeroBar, /<rect class="os-bar-actual"[^>]+>/), 0);

const broken = [{ day: '2026-12-15', n: 7 }, { day: '2026-12-16', n: null }, points[0],
    { day: yesterday, n: -4 }, points[2], { day: '2026-12-20', n: 300 }, { day: '2026-11-31', n: 100 }];
const gap = sparkline(broken, { now });
assert.doesNotMatch(gap, /<polyline|<line|NaN|Infinity/, 'do not bridge a missing historical point, or connect today to older-than-yesterday');
assert.match(gap, /<g class="os-spark-pace" data-day="2026-12-19"><title>today so far 40, on pace for 80<\/title><circle/);
const gapBars = bars(broken, 'Views', '', { now });
assert.doesNotMatch(gapBars, /data-day="2026-12-16"|data-day="2026-12-18"|data-day="2026-12-20"|data-day="2026-11-31"|NaN|Infinity/);
assert.doesNotMatch(sparkline([{ day: today, n: null }], { now }), /os-spark-pace/);
assert.ok(bars([points[2]], 'Views', '', { now: early }).includes('<td>2026-12-19</td><td>40</td>'));
assert.doesNotMatch(sparkline(points, { now: Date.parse('2026-12-20T02:00:00Z') }), /os-spark-pace/, 'yesterday’s last row is not today when the cache rolls into a new UTC day');
const unavailable = render({ totals: {}, sites: [{ short: 'Network', icon: 'network', pageviews: null, daily: zero }] }, 7, { now });
assert.doesNotMatch(unavailable, /<g class="os-spark-pace"/, 'a missing pageview source is not a zero pace');
console.log('open stats pace: UTC cutoff, equal noon heights, exact counts, zero and disconnected gaps');
