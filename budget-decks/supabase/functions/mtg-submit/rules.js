/**
 * rules.js — is a registration legal in a group, and until when?
 *
 * A registration (a row of mtg_submissions) belongs to the group it was
 * submitted to. In that group it is valid until its stored date. In any other
 * group nothing is stored: it is judged on the totals and counts it was
 * validated with against that group's rules, and its window is that group's
 * validity length from the original validation date.
 *
 * Plain ES module with no dependencies so it runs both in the Deno edge
 * function (index.ts) and in the page (js/app.js). Dates are 'YYYY-MM-DD'.
 */
'use strict';

const money = n => '$' + Number(n).toFixed(2);
const cap = s => String(s ?? '').replace(/^./, c => c.toUpperCase());
const flagged = row => (row.illegal_cards?.length ?? 0) > 0;
const over = (total, budget) => total == null || Number(total) > Number(budget) + 1e-9;
const lookup = (groupsById, id) => groupsById instanceof Map ? groupsById.get(id) : groupsById?.[id];

/** YYYY-MM-DD plus n months, clamped to the end of the month (31 Aug + 6 → 28/29 Feb). */
export function addMonths(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/**
 * Registration `row` as seen from `group`.
 * Returns { native, state, until, why, from }:
 *   native — the row belongs to this group;
 *   state  — 'valid' | 'expired' | 'illegal' (a card has since been banned) |
 *            'notlegal' (another group's deck that doesn't fit this group's rules);
 *   until  — its expiry date as seen from this group;
 *   why    — for 'notlegal', the reasons, as phrases to join with '; ';
 *   from   — the row's own group (from groupsById, a Map or plain object by id).
 */
export function statusIn(row, group, groupsById, today) {
  const native = row.group_id === group.id;
  const from = native ? group : lookup(groupsById, row.group_id) ?? null;
  const why = [];
  let until = row.valid_until;
  if (!native) {
    if (row.format !== group.format) why.push(`validated for ${cap(row.format)}, not ${cap(group.format)}`);
    if (row.main_total == null) why.push('main deck has no stored total');
    else if (over(row.main_total, group.budget_main)) why.push(`main deck ${money(row.main_total)} is over ${money(group.budget_main)}`);
    if (row.side_total == null) why.push('sideboard has no stored total');
    else if (over(row.side_total, group.budget_side)) why.push(`sideboard ${money(row.side_total)} is over ${money(group.budget_side)}`);
    if (row.main_count < group.min_main) why.push(`main deck has ${row.main_count} cards, minimum ${group.min_main}`);
    if (row.side_count > group.max_side) why.push(`sideboard has ${row.side_count} cards, maximum ${group.max_side}`);
    if (row.side_only && !group.side_reregister)
      why.push(`the sideboard was registered without re-checking the main deck, which ${group.name} doesn't allow`);
    until = addMonths(row.valid_from, group.validity_months);
  }
  const state = why.length ? 'notlegal' : until < today ? 'expired' : flagged(row) ? 'illegal' : 'valid';
  return { native, state, until, why, from };
}

/**
 * Can whole-deck registration `row` carry a sideboard-only registration in
 * `group`? Returns the date such a registration would expire (the row's own
 * expiry as seen from the group), or null if it can't. Only the main deck has
 * to fit: its own sideboard doesn't matter. Whether the submitter may see the
 * row is the caller's job.
 */
export function baseExpiryIn(row, group, today) {
  if (row.side_only || flagged(row)) return null;
  let until = row.valid_until;
  if (row.group_id !== group.id) {
    if (row.format !== group.format) return null;
    if (over(row.main_total, group.budget_main) || row.main_count < group.min_main) return null;
    until = addMonths(row.valid_from, group.validity_months);
  }
  return until >= today ? until : null;
}
