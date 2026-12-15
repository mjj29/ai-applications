/**
 * archetypes.js — which main decks are builds of the same archetype.
 *
 * Display only: nothing here is stored or affects legality. Two main decks are
 * the same archetype when few enough of their non-basic cards differ and one
 * deck's colours contain the other's (so a splash still matches, but two ramp
 * decks in different colours that share a package don't).
 */
'use strict';

/** At most this many main-deck cards may differ (basic lands not counted). */
export const MAX_DIFF = 20;

const BASIC = /^(snow-covered )?(plains|island|swamp|mountain|forest|wastes)$/;
// "Bloomvine Regent // Claim Territory" and "Bloomvine Regent" are one card.
const key = name => String(name).split(' // ')[0].trim().toLowerCase();

/** Non-basic main-deck cards of a listing: Map of key → { qty, name }. */
export function mainCards(d) {
  const out = new Map();
  for (const [qty, name] of d.cards?.main ?? []) {
    const k = key(name);
    if (BASIC.test(k)) continue;
    out.set(k, { qty: (out.get(k)?.qty ?? 0) + Number(qty), name: String(name).split(' // ')[0].trim() });
  }
  return out;
}

/**
 * What turns main deck `a` into `b`: `count` cards differ (half a card when a
 * basic was swapped for a non-basic), `plus` are in b but not a, `minus` the
 * reverse, each [qty, name] with the biggest changes first.
 */
export function diff(a, b) {
  const plus = [], minus = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    const n = (b.get(k)?.qty ?? 0) - (a.get(k)?.qty ?? 0);
    if (n > 0) plus.push([n, b.get(k).name]);
    if (n < 0) minus.push([-n, a.get(k).name]);
  }
  const big = (x, y) => y[0] - x[0] || x[1].localeCompare(y[1]);
  const sum = list => list.reduce((t, [n]) => t + n, 0);
  return { count: (sum(plus) + sum(minus)) / 2, plus: plus.sort(big), minus: minus.sort(big) };
}

const within = (x, y) => [...x].every(c => y.includes(c));
const coloursFit = (x, y) => within(x ?? '', y ?? '') || within(y ?? '', x ?? '');

export function sameArchetype(a, b) {
  return coloursFit(a.colors, b.colors) && diff(a.cards, b.cards).count <= MAX_DIFF;
}

/**
 * Sort main decks into archetypes. `mains` are [{ colors, cards: mainCards(…),
 * since: ISO date }, …]; returns arrays of them. Each deck is compared with the
 * earliest build of an archetype, not with every member, so a run of small
 * changes can't chain two different decks together.
 */
export function archetypes(mains) {
  const out = [];
  for (const m of [...mains].sort((a, b) => String(a.since).localeCompare(String(b.since)))) {
    const home = out.find(a => sameArchetype(a[0], m));
    if (home) home.push(m); else out.push([m]);
  }
  return out;
}
