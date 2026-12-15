// Plain-node checks for js/archetypes.js:  node test/archetypes-test.mjs
import assert from 'node:assert/strict';
import { archetypes, diff, mainCards, sameArchetype, MAX_DIFF } from '../js/archetypes.js';

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('ok  ', name); };
const d = (colors, since, ...main) => ({ colors, since, cards: mainCards({ cards: { main } }) });
// n distinct four-ofs named `${prefix}1`… — 4n cards
const four = (prefix, n) => Array.from({ length: n }, (_, i) => [4, `${prefix}${i + 1}`]);

test('basic lands, including snow, are ignored', () => {
  const m = mainCards({ cards: { main: [[4, 'Lightning Bolt'], [18, 'Mountain'], [2, 'Snow-Covered Mountain'], [1, 'Wastes']] } });
  assert.deepEqual([...m.keys()], ['lightning bolt']);
});
test('a double-faced name matches its front face, and copies are summed', () => {
  const m = mainCards({ cards: { main: [[2, 'Bloomvine Regent // Claim Territory'], [1, 'bloomvine regent']] } });
  assert.equal(m.get('bloomvine regent').qty, 3);
});
test('diff counts cards changed and lists them, biggest first', () => {
  const a = mainCards({ cards: { main: [[4, 'Rift Bolt'], [4, 'Lava Spike'], [2, 'Searing Blaze']] } });
  const b = mainCards({ cards: { main: [[2, 'Rift Bolt'], [4, 'Lava Spike'], [4, 'Skewer the Critics']] } });
  assert.deepEqual(diff(a, b), { count: 4, plus: [[4, 'Skewer the Critics']], minus: [[2, 'Rift Bolt'], [2, 'Searing Blaze']] });
});
test('swapping a basic for a non-basic is half a card', () => {
  const a = mainCards({ cards: { main: [[4, 'Opt'], [1, 'Island']] } }), b = mainCards({ cards: { main: [[4, 'Opt'], [1, 'Mystic Sanctuary']] } });
  assert.equal(diff(a, b).count, 0.5);
});
test(`up to ${MAX_DIFF} cards apart is the same archetype, more is not`, () => {
  const base = d('R', '1', ...four('a', 10));
  assert.ok(sameArchetype(base, d('R', '2', ...four('a', 5), ...four('b', 5))));      // 20 apart
  assert.ok(!sameArchetype(base, d('R', '2', ...four('a', 4), ...four('b', 6))));     // 24 apart
});
test('a splash matches, a different colour pair does not', () => {
  const shell = four('a', 9);
  assert.ok(sameArchetype(d('R', '1', ...shell, [4, 'x']), d('WR', '2', ...shell, [4, 'y'])));
  assert.ok(sameArchetype(d('', '1', ...shell), d('G', '2', ...shell)));
  assert.ok(!sameArchetype(d('RG', '1', ...shell, [4, 'x']), d('BG', '2', ...shell, [4, 'y'])));
});
test('builds are compared with the earliest one, so small steps do not chain', () => {
  const a = d('U', '2026-01-01', ...four('a', 10));
  const b = d('U', '2026-02-01', ...four('a', 6), ...four('b', 4));    // 16 from a
  const c = d('U', '2026-03-01', ...four('a', 2), ...four('b', 8));    // 16 from b, 32 from a
  const out = archetypes([c, b, a]);
  assert.deepEqual(out.map(x => x.length), [2, 1]);
  assert.equal(out[0][0], a);
});

console.log(`\n${passed} passed`);
