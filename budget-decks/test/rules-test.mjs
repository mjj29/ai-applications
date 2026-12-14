/**
 * rules-test.mjs — checks for supabase/functions/mtg-submit/rules.js.
 * No test framework: run `node test/rules-test.mjs` from the budget-decks folder.
 */
import assert from 'node:assert/strict';
import { addMonths, statusIn, baseExpiryIn } from '../supabase/functions/mtg-submit/rules.js';

const TODAY = '2026-06-15';
const RULES = { format: 'modern', budget_main: 25, budget_side: 7.5, validity_months: 6, min_main: 60, max_side: 15, side_reregister: false };
const CAM = { id: 'cam', name: 'Cambridge', ...RULES };
const LON = { id: 'lon', name: 'London', ...RULES, budget_side: 10, validity_months: 12, side_reregister: true };
const GROUPS = { cam: CAM, lon: LON };

/** A whole-deck registration in `group`, validated on `from`. */
const reg = (group, from, extra = {}) => ({
  group_id: group.id, format: group.format, main_total: 24, side_total: 6, main_count: 60, side_count: 15,
  valid_from: from, valid_until: addMonths(from, group.validity_months), illegal_cards: [], side_only: false, ...extra,
});
const status = (row, group, today = TODAY) => statusIn(row, group, GROUPS, today);

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`ok   ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`); }
}

test('addMonths: plain and across a year end', () => {
  assert.equal(addMonths('2026-01-15', 6), '2026-07-15');
  assert.equal(addMonths('2026-09-10', 6), '2027-03-10');
  assert.equal(addMonths('2026-06-15', 12), '2027-06-15');
});
test('addMonths: clamps to the end of the month', () => {
  assert.equal(addMonths('2025-08-31', 6), '2026-02-28');
  assert.equal(addMonths('2027-08-31', 6), '2028-02-29');   // leap year
  assert.equal(addMonths('2026-03-31', 1), '2026-04-30');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
});

test('native: valid, on its stored date', () => {
  const s = status(reg(CAM, '2026-03-01'), CAM);
  assert.deepEqual([s.native, s.state, s.until, s.why], [true, 'valid', '2026-09-01', []]);
  assert.equal(s.from, CAM);
});
test('native: valid on the last day, expired the day after', () => {
  const r = reg(CAM, '2026-03-01');
  assert.equal(status(r, CAM, '2026-09-01').state, 'valid');
  assert.equal(status(r, CAM, '2026-09-02').state, 'expired');
});
test('native: flagged by the legality check', () => {
  assert.equal(status(reg(CAM, '2026-03-01', { illegal_cards: ['Grief (banned)'] }), CAM).state, 'illegal');
});
test('native: expired wins over flagged', () => {
  assert.equal(status(reg(CAM, '2025-03-01', { illegal_cards: ['Grief (banned)'] }), CAM).state, 'expired');
});
test('native: stored date is used even if the group\'s rules changed since', () => {
  // Validated when Cambridge allowed more; still valid there on its stored terms.
  const s = status(reg(CAM, '2026-03-01', { main_total: 30, side_total: 9, valid_until: '2027-03-01' }), CAM);
  assert.deepEqual([s.state, s.until], ['valid', '2027-03-01']);
});

test('foreign: legal, and says where it is from', () => {
  const s = status(reg(CAM, '2026-03-01'), LON);
  assert.deepEqual([s.native, s.state, s.why], [false, 'valid', []]);
  assert.equal(s.from, CAM);
});
test('foreign: groupsById may be a Map', () => {
  assert.equal(statusIn(reg(CAM, '2026-03-01'), LON, new Map(Object.entries(GROUPS)), TODAY).from, CAM);
});
test('window: a Cambridge deck is legal in London for 12 months', () => {
  const r = reg(CAM, '2025-10-01');                       // expired in Cambridge on 2026-04-01
  assert.equal(status(r, CAM).state, 'expired');
  const s = status(r, LON);
  assert.deepEqual([s.state, s.until], ['valid', '2026-10-01']);
});
test('window: a London deck is legal in Cambridge for 6 months', () => {
  const r = reg(LON, '2025-10-01');                       // valid in London until 2026-10-01
  assert.equal(status(r, LON).state, 'valid');
  const s = status(r, CAM);
  assert.deepEqual([s.state, s.until], ['expired', '2026-04-01']);
  assert.equal(status(reg(LON, '2026-03-01'), CAM).until, '2026-09-01');
});
test('window: month-end clamping uses the viewing group\'s length', () => {
  assert.equal(status(reg(LON, '2025-08-31'), CAM, '2026-01-01').until, '2026-02-28');
  assert.equal(status(reg(CAM, '2024-02-29'), LON, '2024-03-01').until, '2025-02-28');
});
test('foreign: flagged deck is shown as no longer legal, not "not legal here"', () => {
  const s = status(reg(CAM, '2026-03-01', { illegal_cards: ['Grief (banned)'] }), LON);
  assert.deepEqual([s.state, s.why], ['illegal', []]);
});

const notLegal = (row, group, pattern) => {
  const s = status(row, group);
  assert.equal(s.state, 'notlegal');
  assert.equal(s.why.length, 1, s.why.join('; '));
  assert.match(s.why[0], pattern);
};
test('not legal: different format', () => {
  notLegal(reg(CAM, '2026-03-01'), { ...LON, format: 'pioneer' }, /validated for Modern, not Pioneer/);
});
test('not legal: main deck over the budget', () => {
  notLegal(reg(LON, '2026-03-01', { main_total: 25.01 }), CAM, /main deck \$25\.01 is over \$25\.00/);
  assert.equal(status(reg(LON, '2026-03-01', { main_total: 25 }), CAM).state, 'valid');   // exactly on budget
});
test('not legal: sideboard over the budget', () => {
  notLegal(reg(LON, '2026-03-01', { side_total: 9.2 }), CAM, /sideboard \$9\.20 is over \$7\.50/);
  assert.equal(status(reg(CAM, '2026-03-01', { side_total: 7.5 }), LON).state, 'valid');
});
test('not legal: a missing total fails', () => {
  notLegal(reg(LON, '2026-03-01', { main_total: null }), CAM, /main deck has no stored total/);
  notLegal(reg(LON, '2026-03-01', { side_total: null }), CAM, /sideboard has no stored total/);
});
test('not legal: totals stored as strings are compared as numbers', () => {
  assert.equal(status(reg(LON, '2026-03-01', { main_total: '9.50', side_total: '10.00' }), { ...CAM, budget_side: '10.00' }).state, 'valid');
});
test('not legal: too few main-deck cards', () => {
  notLegal(reg(CAM, '2026-03-01', { main_count: 40 }), LON, /main deck has 40 cards, minimum 60/);
});
test('not legal: too many sideboard cards', () => {
  notLegal(reg(LON, '2026-03-01', { side_count: 15 }), { ...CAM, max_side: 10 }, /sideboard has 15 cards, maximum 10/);
});
test('not legal: every reason is listed, and it wins over expired', () => {
  const s = status(reg(LON, '2024-03-01', { main_total: 26, side_total: 9, side_only: true }), CAM);
  assert.equal(s.state, 'notlegal');
  assert.equal(s.why.length, 3);
});

test('sideboard-only: native in the group that allows it', () => {
  assert.equal(status(reg(LON, '2026-03-01', { side_only: true }), LON).state, 'valid');
});
test('sideboard-only: not legal in a group without the rule', () => {
  notLegal(reg(LON, '2026-03-01', { side_only: true }), CAM, /without re-checking the main deck, which Cambridge doesn't allow/);
});
test('sideboard-only: legal in another group that has the rule', () => {
  const other = { ...LON, id: 'oxf', name: 'Oxford', validity_months: 3 };
  const s = status(reg(LON, '2026-04-01', { side_only: true }), other);
  assert.deepEqual([s.state, s.until], ['valid', '2026-07-01']);
});

test('base: same group, unexpired → its stored expiry', () => {
  assert.equal(baseExpiryIn(reg(LON, '2026-03-01'), LON, TODAY), '2027-03-01');
  assert.equal(baseExpiryIn(reg(LON, '2025-06-15'), LON, TODAY), '2026-06-15');   // last day
});
test('base: same group, expired → none', () => {
  assert.equal(baseExpiryIn(reg(LON, '2025-06-14'), LON, TODAY), null);
});
test('base: same group ignores today\'s budgets (it was validated there)', () => {
  assert.equal(baseExpiryIn(reg(LON, '2026-03-01', { main_total: 26 }), LON, TODAY), '2027-03-01');
});
test('base: never a sideboard-only or flagged row', () => {
  assert.equal(baseExpiryIn(reg(LON, '2026-03-01', { side_only: true }), LON, TODAY), null);
  assert.equal(baseExpiryIn(reg(LON, '2026-03-01', { illegal_cards: ['Grief (banned)'] }), LON, TODAY), null);
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01', { illegal_cards: ['Grief (banned)'] }), LON, TODAY), null);
});
test('base: another group\'s deck, on this group\'s window', () => {
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01'), LON, TODAY), '2027-03-01');
  // Expired at home (Cambridge, 6 months) but still inside London's 12.
  assert.equal(baseExpiryIn(reg(CAM, '2025-10-01'), LON, TODAY), '2026-10-01');
  assert.equal(baseExpiryIn(reg(CAM, '2025-06-14'), LON, TODAY), null);
});
test('base: another group\'s sideboard total and count don\'t matter', () => {
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01', { side_total: 99, side_count: 40 }), LON, TODAY), '2027-03-01');
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01', { side_total: null }), LON, TODAY), '2027-03-01');
});
test('base: another group\'s deck must fit this group\'s main budget, size and format', () => {
  const strict = { ...LON, budget_main: 20 };
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01'), strict, TODAY), null);
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01', { main_total: null }), LON, TODAY), null);
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01', { main_count: 40 }), LON, TODAY), null);
  assert.equal(baseExpiryIn(reg(CAM, '2026-03-01'), { ...LON, format: 'pioneer' }, TODAY), null);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
