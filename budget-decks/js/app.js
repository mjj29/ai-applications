/**
 * app.js — Budget Decks UI: group tabs, public deck list, submission, group
 * admin panel and site-owner panel.
 */
'use strict';

import {
  signIn, signOut, getUser, onAuthChange,
  loadGroups, saveGroup, createGroup, loadSubmissions, deleteSubmission, submitDeck, setPublic, publishAll,
  isOwner, listOwners, addOwner, removeOwner,
  adminGroupIds, listGroupAdmins, addGroupAdmin, removeGroupAdmin,
} from './supabase.js';
// Shared with the edge function: is a listing legal in a group, and until when.
import { statusIn } from '../supabase/functions/mtg-submit/rules.js';
import { archetypes, mainCards, diff } from './archetypes.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = n => n == null ? '—' : '$' + Number(n).toFixed(2);
const todayUTC = () => new Date().toISOString().slice(0, 10);
const fmtDate = ymd => new Date(ymd + 'T00:00:00Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const daysUntil = ymd => Math.round((Date.parse(ymd + 'T00:00:00Z') - Date.parse(todayUTC() + 'T00:00:00Z')) / 86400000);
const pip = c => `<img class="pip" src="https://svgs.scryfall.io/card-symbols/${c}.svg" alt="${c}" title="${c}">`;
const cap = s => String(s ?? '').replace(/^./, c => c.toUpperCase());
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// Flagged by the admin legality check: a card in it has been banned or left the format.
// Flagged by the admin legality check: a card in it has been banned or left the format.
const flagged = d => (d.illegal_cards?.length ?? 0) > 0;
const illegalText = d => (d.illegal_cards ?? []).join(', ');
const deckName = d => d.deck_name || (d.featured ? `${d.featured.name} deck` : 'Untitled deck');
const COLORS = ['W', 'U', 'B', 'R', 'G', 'C'];
const GROUP_KEY = 'budget-decks-group';
const SIMILAR_KEY = 'budget-decks-group-similar';
const MINE_KEY = 'budget-decks-mine-collapsed';

const state = {
  user: null, owner: false, adminGroups: new Set(),   // site owner / ids of groups this user is an admin of
  groups: [], groupId: null,                          // every group; the one being viewed
  scope: 'own',                                       // own | legal | all: which groups' decks to list
  decks: [],                                          // every listing this user may see, in every group
  colorFilter: new Set(),
  mineColors: new Set(),       // colour filter of "My decks"
  open: new Set(),             // deck-list cards whose other builds and sideboards are expanded
};

const G = () => state.groups.find(g => g.id === state.groupId);
const groupById = id => state.groups.find(g => g.id === id);
const groupsById = () => Object.fromEntries(state.groups.map(g => [g.id, g]));
// Admin of a group: a site owner, or one of that group's admins.
const adminOf = groupId => !!state.user && (state.owner || state.adminGroups.has(groupId));

// ─── Flash ────────────────────────────────────────────────────────────────────

let flashTimer;
function flash(msg, kind = 'ok') {
  const el = $('flash');
  el.textContent = msg;
  el.className = `show ${kind}`;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.className = ''; }, 4000);
}

// ─── Auth bar ─────────────────────────────────────────────────────────────────

async function refreshUser() {
  state.user = await getUser();
  [state.owner, state.adminGroups] = await Promise.all([
    isOwner(state.user?.id).catch(() => false),
    adminGroupIds(state.user?.id).then(ids => new Set(ids)).catch(() => new Set()),
  ]);
  $('btn-submit').disabled = !state.user;
  $('signin-hint').classList.toggle('hidden', !!state.user);
  render();
}

function renderAuthBar() {
  const bar = $('auth-bar');
  if (!state.user) {
    bar.innerHTML = `
      <span class="muted">Sign in:</span>
      <button class="btn btn-sm" data-provider="google">Google</button>
      <button class="btn btn-sm" data-provider="github">GitHub</button>`;
    bar.querySelectorAll('[data-provider]').forEach(b => b.addEventListener('click', async () => {
      try { await signIn(b.dataset.provider); } catch (e) { flash(`Sign-in failed: ${e.message}`, 'err'); }
    }));
    return;
  }
  const m = state.user.user_metadata ?? {};
  const name = m.full_name ?? m.name ?? m.preferred_username ?? state.user.email;
  const roles = [...(state.owner ? ['site owner'] : []), ...state.groups.filter(g => state.adminGroups.has(g.id)).map(g => `${g.name} admin`)];
  bar.innerHTML = `
    <span class="auth-user">
      ${m.avatar_url ? `<img class="auth-avatar" src="${esc(m.avatar_url)}" alt="">` : ''}
      <span>${esc(name)}</span>${roles.map(r => ` <span class="badge">${esc(r)}</span>`).join('')}
    </span>
    <button class="btn btn-sm" id="btn-signout">Sign out</button>`;
  $('btn-signout').addEventListener('click', async () => {
    await signOut().catch(e => flash(e.message, 'err'));
    // Don't rely on onAuthChange alone with the no-op lock.
    await refreshUser();
    await refreshDecks();                              // private decks are no longer visible
  });
}

// ─── Groups ───────────────────────────────────────────────────────────────────

// ?g=<slug>, else the group chosen last time, else the earliest-created group.
function pickGroup() {
  const want = new URLSearchParams(location.search).get('g') ?? localStorage.getItem(GROUP_KEY);
  state.groupId = (state.groups.find(g => g.slug === want) ?? state.groups[0])?.id ?? null;
}

function setGroup(slug) {
  const g = state.groups.find(x => x.slug === slug);
  if (!g) return;
  state.groupId = g.id;
  localStorage.setItem(GROUP_KEY, g.slug);
  const url = new URL(location.href);
  url.searchParams.set('g', g.slug);
  history.replaceState(null, '', url);
  render();
}

/** Everything that follows the selected group or the signed-in user. */
function render() {
  if (!G()) return;
  renderAuthBar();
  renderChrome();
  renderDecks();
  renderAdmin();
}

function renderChrome() {
  const g = G();
  $('groups').innerHTML = state.groups.map(x =>
    `<button class="tab${x.id === g.id ? ' on' : ''}" data-g="${esc(x.slug)}">${esc(x.name)}</button>`).join('');
  $('groups').querySelectorAll('[data-g]').forEach(b => b.addEventListener('click', () => setGroup(b.dataset.g)));

  $('rules').textContent =
    `${money(g.budget_main)} main · ${money(g.budget_side)} side · ${cap(g.format)} · valid ${g.validity_months} months` +
    (g.side_reregister ? ' · sideboards can be re-registered on their own' : '') +
    (g.private_by_default ? ' · new decks private until published' : '');
  document.querySelectorAll('.validity-months').forEach(el => { el.textContent = g.validity_months; });
  document.querySelectorAll('.group-name').forEach(el => { el.textContent = g.name; });

  $('submit-blurb').textContent =
    `Checked against ${g.name}'s rules: ${money(g.budget_main)} main, ${money(g.budget_side)} sideboard, ${cap(g.format)}. ` +
    `The deck joins ${g.name}'s list; a main deck that's already listed gains another sideboard row. ` +
    (g.side_reregister
      ? 'To register only a new sideboard, use "New sideboard" on a deck below and submit as usual: if the main deck has gone over budget since it was listed, it isn\'t re-checked and the new sideboard expires with the original listing.'
      : 'A new sideboard for a listed main deck is a fresh registration: the whole 75 is re-checked at today\'s prices.');

  $('scope').innerHTML = [['own', `${g.name} only`], ['legal', 'All legal here'], ['all', 'Every group']].map(([v, label]) =>
    `<button type="button" class="${state.scope === v ? 'on' : ''}" data-scope="${v}" role="radio" aria-checked="${state.scope === v}">${esc(label)}</button>`).join('');
  $('scope').querySelectorAll('[data-scope]').forEach(b => b.addEventListener('click', () => {
    state.scope = b.dataset.scope; renderChrome(); renderDecks();
  }));
}

// ─── Group admin panel ────────────────────────────────────────────────────────

const rulesText = g =>
  `${money(g.budget_main)} / ${money(g.budget_side)} · ${cap(g.format)} · ${g.validity_months} months` +
  (g.side_reregister ? ' · sideboard-only registration' : '') + (g.private_by_default ? ' · private until published' : '');

function renderAdmin() {
  const g = G(), admin = adminOf(g.id);
  document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', !admin));
  document.querySelectorAll('.owner-only').forEach(el => el.classList.toggle('hidden', !state.owner));
  if (admin) {
    $('s-name').value = g.name;
    $('s-bm').value = g.budget_main; $('s-bs').value = g.budget_side; $('s-fmt').value = g.format;
    $('s-vm').value = g.validity_months; $('s-min').value = g.min_main; $('s-max').value = g.max_side;
    $('s-sidereg').checked = !!g.side_reregister; $('s-private').checked = !!g.private_by_default;
    renderAdmins();
    renderPublishHint();
  }
  if (state.owner) { renderGroupTable(); renderOwners(); }
}

function renderPublishHint() {
  const g = G(), hidden = state.decks.filter(d => d.group_id === g.id && d.is_public === false).length;
  $('publish-hint').textContent = `Makes ${g.name}'s ${plural(hidden, 'private deck')} public, e.g. after its event. Other groups' decks are untouched.`;
}

$('settings-form').addEventListener('submit', async e => {
  e.preventDefault();
  const g = G();
  try {
    const saved = await saveGroup(g.id, {
      name: $('s-name').value.trim(),
      budget_main: Number($('s-bm').value), budget_side: Number($('s-bs').value), format: $('s-fmt').value,
      validity_months: Number($('s-vm').value), min_main: Number($('s-min').value), max_side: Number($('s-max').value),
      side_reregister: $('s-sidereg').checked, private_by_default: $('s-private').checked,
    });
    state.groups = state.groups.map(x => x.id === saved.id ? saved : x);
    render();
    flash(`${saved.name} settings saved`);
  } catch (err) { flash(`Could not save: ${err.message}`, 'err'); }
});

// A list of people with Remove buttons: used for a group's admins and for the site owners.
function adminItems(people, what, remove, rerender) {
  return ul => {
    ul.innerHTML = people.map(a => `
      <li>${esc(a.display_name || a.email || a.user_id)} ${a.email ? `<span class="muted">${esc(a.email)}</span>` : ''}
        ${a.user_id === state.user?.id ? '<span class="muted">(you)</span>' :
          `<button class="btn btn-sm btn-danger" data-remove="${esc(a.user_id)}">Remove</button>`}</li>`).join('');
    ul.querySelectorAll('[data-remove]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm(`Remove this ${what}?`)) return;
      try { await remove(b.dataset.remove); rerender(); }
      catch (err) { flash(err.message, 'err'); }
    }));
  };
}

async function renderAdmins() {
  const ul = $('admins'), g = G();
  try {
    const admins = await listGroupAdmins(g.id);
    if (G()?.id !== g.id) return;                     // switched group meanwhile
    adminItems(admins, 'admin', id => removeGroupAdmin(g.id, id), () => { renderAdmins(); if (state.owner) renderGroupTable(); })(ul);
    ul.insertAdjacentHTML('beforeend', admins.length
      ? '<li class="muted">Site owners are admins of every group as well.</li>'
      : '<li class="muted">None yet. The site owners manage this group meanwhile.</li>');
  } catch (err) { ul.innerHTML = `<li class="err">${esc(err.message)}</li>`; }
}

$('admin-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await addGroupAdmin(G().id, $('a-email').value);
    $('a-email').value = '';
    renderAdmins();
    if (state.owner) renderGroupTable();
    flash(`${G().name} admin added`);
  } catch (err) { flash(err.message, 'err'); }
});

// ─── Site-owner panel ─────────────────────────────────────────────────────────

async function renderGroupTable() {
  const groups = state.groups;
  const admins = await Promise.all(groups.map(g => listGroupAdmins(g.id).catch(() => null)));
  $('group-rows').innerHTML = groups.map((g, i) => `<tr>
    <td><b>${esc(g.name)}</b> <span class="muted">?g=${esc(g.slug)}</span></td>
    <td>${esc(rulesText(g))}</td>
    <td>${admins[i] == null ? '<span class="err">unavailable</span>'
      : admins[i].map(a => esc(a.display_name || a.email || a.user_id)).join(', ') || '<span class="muted">none</span>'}</td>
    <td>${state.decks.filter(d => d.group_id === g.id).length}</td></tr>`).join('');
}

$('group-form').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('g-name').value.trim();
  const slug = $('g-slug').value.trim() || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  try {
    const g = await createGroup(name, slug);
    state.groups = await loadGroups();
    e.target.reset();
    setGroup(g.slug);
    flash(`${g.name} created`);
  } catch (err) { flash(err.message, 'err'); }
});

async function renderOwners() {
  const ul = $('owners');
  try { adminItems(await listOwners(), 'site owner', removeOwner, renderOwners)(ul); }
  catch (err) { ul.innerHTML = `<li class="err">${esc(err.message)}</li>`; }
}

$('owner-form').addEventListener('submit', async e => {
  e.preventDefault();
  try { await addOwner($('o-email').value); $('o-email').value = ''; renderOwners(); flash('Site owner added'); }
  catch (err) { flash(err.message, 'err'); }
});

// ─── Maintenance (this group's listings only) ─────────────────────────────────

$('btn-recolor').addEventListener('click', async () => {
  const btn = $('btn-recolor');
  btn.disabled = true;
  btn.textContent = 'Recomputing…';
  try {
    const res = await submitDeck({ action: 'recolor', group: G().slug });
    const parts = [];
    if (res.changed.length)
      parts.push(`colours updated on ${res.changed.length}: ` + res.changed.map(c => `${c.deck_name || 'untitled'} ${c.from || 'C'}→${c.to || 'C'}`).join(', '));
    if (res.rehashed) parts.push(`fingerprints updated on ${res.rehashed}`);
    if (res.failed?.length) parts.push(`couldn't reach Scryfall for ${res.failed.join(', ')} (left unchanged; try again)`);
    flash(parts.length ? `Checked ${res.checked} decks — ${parts.join('; ')}` : `All ${res.checked} ${G().name} decks already correct`,
      res.failed?.length ? 'err' : 'ok');
    await refreshDecks();
  } catch (err) { flash(err.message, 'err'); }
  btn.disabled = false;
  btn.textContent = 'Recompute colours & fingerprints';
});

$('btn-legality').addEventListener('click', async () => {
  const btn = $('btn-legality');
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const res = await submitDeck({ action: 'legality', group: G().slug });
    const fresh = res.flagged.filter(f => f.isNew);
    const parts = [];
    if (fresh.length)
      parts.push(`${fresh.length} newly not legal: ` + fresh.map(f => `${f.deck_name || 'untitled'} — ${f.cards.join(', ')}`).join('; '));
    if (res.flagged.length > fresh.length) parts.push(`${res.flagged.length - fresh.length} still not legal`);
    if (res.cleared) parts.push(`${res.cleared} legal again`);
    if (res.failed?.length) parts.push(`couldn't check ${res.failed.join(', ')} (left unchanged; try again)`);
    flash(parts.length ? `Checked ${res.checked} decks — ${parts.join('; ')}` : `All ${res.checked} unexpired ${G().name} decks are legal`,
      res.failed?.length ? 'err' : 'ok');
    await refreshDecks();
  } catch (err) { flash(err.message, 'err'); }
  btn.disabled = false;
  btn.textContent = 'Check legality of listed decks';
});

// ─── Submit ───────────────────────────────────────────────────────────────────

$('f-import').addEventListener('change', () => {
  $('import-detail').classList.toggle('hidden', !$('f-import').checked);
});
const importWhen = () => document.querySelector('[name=f-when]:checked')?.value ?? 'link';
document.querySelectorAll('[name=f-when]').forEach(r => r.addEventListener('change', () => {
  $('f-date').disabled = importWhen() !== 'date';
}));

const submitMode = () => document.querySelector('[name=f-mode]:checked')?.value ?? 'link';
function showSubmitMode() {
  const list = submitMode() === 'list';
  $('f-link').classList.toggle('hidden', list);
  $('list-fields').classList.toggle('hidden', !list);
}
document.querySelectorAll('[name=f-mode]').forEach(r => r.addEventListener('change', showSubmitMode));

// "New sideboard" on a deck: the ordinary decklist form with that deck's main
// filled in and the sideboard left to type. The server decides whether it is a
// whole-deck registration or (where the group allows it) a sideboard-only one.
function newSideboard(d) {
  document.querySelector('[name=f-mode][value=list]').checked = true;
  showSubmitMode();
  $('f-main').value = (d.cards?.main ?? []).map(([qty, name]) => `${qty} ${name}`).join('\n');
  $('f-side').value = '';
  $('f-name').value = d.deck_name ?? '';
  $('result').className = 'hidden';
  $('submit').scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('f-side').focus({ preventScroll: true });
}

async function send(dryRun) {
  const importing = adminOf(G().id) && $('f-import').checked;
  const fromLink = importWhen() === 'link';
  const pasting = submitMode() === 'list';
  if (pasting ? !$('f-main').value.trim() : !$('f-link').value.trim()) {
    flash(pasting ? 'Paste a decklist first' : 'Paste a share link first', 'err'); return;
  }
  if (importing && !fromLink && !$('f-date').value) { flash('Choose the date it was approved on', 'err'); return; }
  if (importing && fromLink && pasting) { flash('A pasted decklist has no export date — choose the approval date', 'err'); return; }
  const box = $('result');
  box.className = 'result pending';
  box.innerHTML = 'Checking against today\'s prices…';
  $('btn-check').disabled = $('btn-submit').disabled = true;
  try {
    const res = await submitDeck({
      group: G().slug,
      link: pasting ? undefined : $('f-link').value.trim(),
      decklist: pasting ? { main: $('f-main').value, side: $('f-side').value } : undefined,
      deckName: $('f-name').value.trim() || undefined,
      dryRun,
      approvedOn: importing ? (fromLink ? 'link' : $('f-date').value) : undefined,
      notes: importing ? $('f-notes').value.trim() || undefined : undefined,
    });
    renderResult($('result'), res);
    if (res.status === 'accepted' || res.status === 'refreshed') {
      $('submit-form').reset();
      $('import-detail').classList.add('hidden');
      showSubmitMode();
      await refreshDecks();
    }
  } catch (err) {
    box.className = 'result bad';
    box.textContent = err.message;
  } finally {
    $('btn-check').disabled = false;
    $('btn-submit').disabled = !state.user;
  }
}

$('btn-check').addEventListener('click', () => send(true));
$('submit-form').addEventListener('submit', e => { e.preventDefault(); send(false); });

function boardSummary(label, b, note = '') {
  if (!b) return '';
  const over = b.total > b.budget;
  return `<div class="board"><b>${label}</b> ${b.count} cards ·
    <span class="${over ? 'over' : 'under'}">${money(b.total)}</span> of ${money(b.budget)}${note ? ` <span class="muted">· ${note}</span>` : ''}</div>`;
}

function cardTable(rows) {
  if (!rows?.length) return '';
  return `<table class="cards"><tbody>${rows.map(r => `
    <tr class="${r.legal && r.legal !== 'legal' ? 'illegal' : ''}">
      <td class="num">${r.qty}</td><td>${esc(r.name)}</td>
      <td class="muted">${r.free ? 'basic' : r.set ? esc(r.set) + (r.foil ? ' foil' : '') : ''}</td>
      <td class="num">${r.free ? '$0' : money(r.unit)}</td><td class="num">${money(r.lineT)}</td>
    </tr>`).join('')}</tbody></table>`;
}

function renderResult(box, res) {
  const list = (items, cls) => items?.length ? `<ul class="${cls}">${items.map(p => `<li>${esc(p.text)}</li>`).join('')}</ul>` : '';
  // Sideboard only: the main deck is over budget today, so the listing rides on an
  // earlier validation of the same main deck (res.sideOnly.base) and expires with it.
  const so = res.sideOnly, as = so ? ' as a sideboard only' : '';
  const where = res.group?.name ? `${res.group.name}'s` : 'the';
  const heads = {
    accepted:  ['ok',   `Accepted${as} — valid until ${res.submission ? fmtDate(res.submission.valid_until) : ''}.` +
                        (res.submission?.is_public === false ? ` It's private: only you and ${esc(where)} admins can see it until you publish it (under My decks).` : '')],
    refreshed: ['ok',   `${so ? 'Extended' : 'Refreshed'}${res.submission?.deck_name ? ` “${esc(res.submission.deck_name)}”` : ''}${as} — now valid until ${res.submission ? fmtDate(res.submission.valid_until) : ''}` +
                        (res.previousUntil ? ` (was ${fmtDate(res.previousUntil)}).` : '.')],
    ok:        ['ok',   res.wouldRefresh
                        ? `Passes${as}. It's already listed${res.wouldRefresh.deck_name ? ` as “${esc(res.wouldRefresh.deck_name)}”` : ''}; submitting would extend it from ${fmtDate(res.wouldRefresh.valid_until)} to ${fmtDate(res.validUntil)}.`
                        : `Passes${as}. If submitted now it would be valid until ${res.validUntil ? fmtDate(res.validUntil) : ''}.`],
    duplicate: ['warn', res.existing ? `This exact 75 is already listed${res.existing.deck_name ? ` as “${esc(res.existing.deck_name)}”` : ''}, valid until ${fmtDate(res.existing.valid_until)} — nothing to extend yet.` : 'Already listed.'],
    rejected:  ['bad',  'Not accepted:'],
  };
  const [cls, head] = heads[res.status] ?? ['bad', esc(res.status)];
  const base = so && `“${esc(so.base.deck_name || 'Untitled deck')}”${so.base.group ? ` (${esc(so.base.group)})` : ''} from ${fmtDate(so.base.valid_from)}`;
  const soNote = !so ? '' : `<p>The main deck is ${money(so.mainToday)} at today's prices against a ${money(res.main?.budget)} budget, so it wasn't re-checked: ` +
    (res.status === 'duplicate'
      ? `it could only keep the validation of ${base}, which runs no longer than the listing already has.</p>`
      : `it keeps the validation of ${base}, and expires with it on ${fmtDate(res.validUntil)}.</p>`);
  const priced = res.priceDate ? `<p class="muted">Priced with data from ${new Date(res.priceDate).toLocaleString()} · ${esc(res.format ?? '')}${res.group?.name ? ` · ${esc(res.group.name)} rules` : ''}</p>` : '';
  box.className = `result ${cls}`;
  box.innerHTML = `
    <p><b>${head}</b></p>
    ${soNote}
    ${list(res.problems, 'problems')}
    ${res.warnings?.length ? `<p class="muted">Overridden for import:</p>${list(res.warnings, 'warnings')}` : ''}
    ${boardSummary('Main', res.main, so ? 'not re-checked' : '')}${boardSummary('Sideboard', res.side)}
    ${priced}
    ${res.link ? `<p><a href="${esc(res.link)}" target="_blank" rel="noopener">Open in the Budget Deckbuilder</a></p>` : ''}
    ${res.main ? `<details><summary>Card prices</summary>
      <h4>Main</h4>${cardTable(res.main.rows)}<h4>Sideboard</h4>${cardTable(res.side.rows)}</details>` : ''}`;
}

// ─── Deck list ────────────────────────────────────────────────────────────────

async function refreshDecks() {
  try { state.decks = await loadSubmissions(); }
  catch (err) { $('decks').innerHTML = `<p class="err">Could not load decks: ${esc(err.message)}</p>`; return; }
  renderDecks();
  if (adminOf(G().id)) renderPublishHint();
  if (state.owner) renderGroupTable();
}

// A row of colour pips toggling membership of `set`: the deck list's and the one in "My decks".
function colourFilter(elId, set, rerender) {
  const el = $(elId);
  const draw = () => {
    el.innerHTML = COLORS.map(c =>
      `<button type="button" class="pipbtn${set.has(c) ? ' on' : ''}" data-c="${c}">${pip(c)}</button>`).join('');
    el.querySelectorAll('[data-c]').forEach(b => b.addEventListener('click', () => {
      const c = b.dataset.c;
      set.has(c) ? set.delete(c) : set.add(c);
      draw(); rerender();
    }));
  };
  draw();
}
function renderColorFilter() {
  colourFilter('color-filter', state.colorFilter, renderDecks);
  colourFilter('mine-color-filter', state.mineColors, () => renderMine(todayUTC()));
}

function matches(d, q) {
  if (!q) return true;
  const hay = [d.deck_name, d.submitter_name, d.notes, ...(d.cards?.main ?? []).map(c => c[1]), ...(d.cards?.side ?? []).map(c => c[1])]
    .join('\n').toLowerCase();
  return q.split(/\s+/).every(w => hay.includes(w));
}

const stale = s => s.state === 'expired' || s.state === 'illegal';
// Shown by the scope control: this group's own, plus (per scope) other groups' legal here, or all.
const inScope = s => state.scope === 'all' || s.native || (state.scope === 'legal' && s.state !== 'notlegal');

/**
 * Listings grouped into main decks (same main_hash; one without a fingerprint is
 * its own main deck), each seen from group g. Per main deck: `all` its listings,
 * best for this group first (own valid, valid from elsewhere, then the rest;
 * latest expiry first), and `shown`, those passing the scope and expired filters.
 * `colors`, `cards` and `since` are what archetypes() compares.
 */
const rank = s => (s.state === 'valid' ? 0 : 2) + (s.native ? 0 : 1);
const bestFirst = (a, b) => rank(a.s) - rank(b.s) || b.s.until.localeCompare(a.s.until);

function mainDecks(g, today, showExpired) {
  const byId = groupsById(), mains = new Map();
  for (const d of state.decks) {
    const key = d.main_hash ?? `id:${d.id}`;
    if (!mains.has(key)) mains.set(key, { key, all: [] });
    mains.get(key).all.push({ d, s: statusIn(d, g, byId, today) });
  }
  const list = [...mains.values()];
  for (const m of list) {
    m.all.sort(bestFirst);
    m.shown = m.all.filter(x => inScope(x.s) && (showExpired || !stale(x.s)));
    m.colors = m.all[0].d.colors ?? '';
    m.cards = mainCards(m.all[0].d);
    m.since = m.all.reduce((t, x) => x.d.created_at < t ? x.d.created_at : t, m.all[0].d.created_at);
  }
  return list;
}

/**
 * Main decks gathered into the cards of the list: one per archetype (similar
 * main decks, see archetypes.js), or one per main deck when grouping is off.
 * `builds` are all its main decks; `shown`, those with something to show, the
 * best for this group first. The first of those heads the card.
 */
function deckCards(mains, grouped) {
  return (grouped ? archetypes(mains) : mains.map(m => [m])).map(builds => ({
    key: builds[0].key,          // the earliest build: stable while the card is open
    builds,
    shown: builds.filter(m => m.shown.length).sort((a, b) => bestFirst(a.shown[0], b.shown[0])),
  }));
}

function renderDecks() {
  const g = G();
  if (!g) return;
  const today = todayUTC();
  const showExpired = $('show-expired').checked;
  const q = $('q').value.trim().toLowerCase();
  const want = state.colorFilter;
  const mains = mainDecks(g, today, showExpired);
  const grouped = $('group-similar').checked;
  const allCards = deckCards(mains, grouped);
  const top = a => a.shown[0].shown[0];
  // Search and colours apply to the card as a whole: any of its builds and sideboards may match the search.
  const cards = allCards.filter(a => a.shown.length &&
    [...want].every(c => c === 'C' ? top(a).d.colors === '' : top(a).d.colors.includes(c)) &&
    a.builds.some(m => m.all.some(x => matches(x.d, q))));

  const total = d => Number(d.main_total) + Number(d.side_total);
  const sorts = {
    expiry:   (a, b) => top(b).s.until.localeCompare(top(a).s.until),
    newest:   (a, b) => top(b).d.created_at.localeCompare(top(a).d.created_at),
    cheapest: (a, b) => total(top(a).d) - total(top(b).d),
    name:     (a, b) => (top(a).d.deck_name || '').localeCompare(top(b).d.deck_name || ''),
  };
  // This group's own decks first, then guests.
  cards.sort((a, b) => (top(b).s.native - top(a).s.native) || sorts[$('sort').value](a, b));

  renderMine(today);
  // Count main decks, each by the best listing it has for this group.
  const best = mains.map(m => m.all[0].s);
  const n = f => best.filter(f).length;
  const own = n(s => s.native && s.state === 'valid'), guests = n(s => !s.native && s.state === 'valid');
  const sides = mains.reduce((t, m) => t + m.all.filter(x => x.s.native && x.s.state === 'valid').length, 0);
  const expired = n(s => s.native && s.state === 'expired'), illegal = n(s => s.native && s.state === 'illegal');
  const notLegal = n(s => s.state === 'notlegal');
  const hidden = state.decks.filter(d => d.group_id === g.id && d.is_public === false).length;
  const kinds = allCards.filter(a => a.builds.some(m => m.all[0].s.native && m.all[0].s.state === 'valid')).length;
  const detail = [grouped && kinds < own ? plural(own, 'main deck') : '', sides > own ? `${sides} sideboards` : ''].filter(Boolean).join(', ');
  $('count').textContent = `${grouped && kinds < own ? plural(kinds, 'archetype') : plural(own, 'main deck')} valid in ${g.name}` + (detail ? ` (${detail})` : '') +
    (expired ? ` · ${expired} expired` : '') + (illegal ? ` · ${illegal} no longer legal` : '') + (hidden ? ` · ${hidden} private` : '') +
    (guests ? ` · ${guests} more from other groups legal here` : '') +
    (notLegal ? ` · ${notLegal} from other groups not legal here` : '');

  if (!cards.length) {
    const none = !state.decks.length ? 'No decks submitted yet.'
      : !state.decks.some(d => d.group_id === g.id) && state.scope === 'own' ? `No decks submitted to ${g.name} yet.`
      : 'No decks match.';
    $('decks').innerHTML = `<p class="muted">${esc(none)}</p>`;
    return;
  }
  $('decks').innerHTML = cards.map(a => deckCard(a, g)).join('');
  bindVisibility($('decks'));
  $('decks').querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('Delete this submission permanently?')) return;
    try { await deleteSubmission(b.dataset.del); await refreshDecks(); flash('Deleted'); }
    catch (err) { flash(err.message, 'err'); }
  }));
  // A card with more builds or sideboards opens from its bar, or from a click
  // anywhere on it that isn't a link, a button or one of the opened rows.
  $('decks').querySelectorAll('[data-card]').forEach(card => card.addEventListener('click', e => {
    if (e.target.closest('a, .menu, .extra, button:not(.more-bar)')) return;
    const key = card.dataset.card;
    state.open.has(key) ? state.open.delete(key) : state.open.add(key);
    renderDecks();
  }));
  $('decks').querySelectorAll('[data-side]').forEach(b => b.addEventListener('click', () => {
    const d = state.decks.find(x => x.id === b.dataset.side);
    if (d) newSideboard(d);
  }));
}

// One listing in "My decks", judged in its own group. `sub` rows are further sideboards of the main deck above.
function mineRow(d, today, byId, sub, sides = 0) {
  const home = byId[d.group_id];
  const expired = d.valid_until < today;
  const illegal = !expired && flagged(d);
  const also = state.groups.filter(x => x.id !== d.group_id && statusIn(d, x, byId, today).state === 'valid').map(x => x.name);
  const elsewhere = also.length ? ` · legal in ${also.join(', ')} too`
    : !expired && !illegal && state.groups.length > 1 ? ' · not legal in other groups' : '';
  return `
    <div class="mine-row${sub ? ' sub' : ''}${expired || illegal ? ' expired' : ''}">
      <span class="mine-info">
      ${sub ? `<span>↳ <a href="${esc(d.link)}" target="_blank" rel="noopener">Sideboard</a></span>`
        : `<span class="pips">${d.colors ? [...d.colors].map(pip).join('') : pip('C')}</span>
           <a class="name" href="${esc(d.link)}" target="_blank" rel="noopener">${esc(deckName(d))}</a>
           ${sides > 1 ? `<span class="badge" title="Your registrations sharing this main deck">${plural(sides, 'sideboard')}</span>` : ''}`}
      <span class="badge origin" title="Submitted to and managed by this group">${esc(home?.name ?? 'Unknown group')}</span>
      ${d.side_only ? `<span class="badge" title="${esc(sideOnlyTitle(d))}">sideboard only</span>` : ''}
      <span class="muted small">${money(d.main_total)} / ${money(d.side_total)} · ${expired ? 'expired' : 'valid until'} ${fmtDate(d.valid_until)}${d.refreshed_at ? ` · refreshed ${fmtDate(d.refreshed_at.slice(0, 10))}` : ''}${esc(elsewhere)}</span>
      ${illegal ? `<span class="badge bad" title="Hidden from the deck list until you submit an updated list">not valid: ${esc(illegalText(d))}</span>` : ''}
      ${d.is_public !== false ? '' : '<span class="badge warn" title="Only you and this group\'s admins can see this deck">private</span>'}
      </span>
      ${menu(`
        ${sub ? '' : `<button class="btn btn-sm" data-side="${esc(d.id)}" title="Keep this main deck, register a different sideboard in ${esc(G()?.name ?? '')}">New sideboard</button>`}
        ${visibilityButton(d)}
        ${expired ? '' : `<button class="btn btn-sm" data-refresh="${esc(d.id)}">Refresh</button>`}
        ${d.is_public !== false ? '' : `<button class="btn btn-sm btn-danger" data-mine-del="${esc(d.id)}" title="Delete this deck. Only possible while it's private">Delete</button>`}`)}
      <div class="mine-result hidden" id="mr-${esc(d.id)}"></div>
    </div>`;
}

// Every listing of the signed-in user, in whichever group, judged in its own
// group, one block per main deck with its other sideboards beneath. Has its own
// search, colour filter, sort and expired switch.
function renderMine(today) {
  const mine = state.user ? state.decks.filter(d => d.submitted_by === state.user.id) : [];
  $('mine').classList.toggle('hidden', !mine.length);
  if (!mine.length) return;
  $('mine-count').textContent = `${mine.length} across all groups`;
  const byId = groupsById();
  const q = $('mine-q').value.trim().toLowerCase(), want = state.mineColors, showExpired = $('mine-show-expired').checked;
  const live = d => d.valid_until >= today && !flagged(d);

  const mains = new Map();
  for (const d of mine) {
    const key = d.main_hash ?? `id:${d.id}`;
    if (!mains.has(key)) mains.set(key, []);
    mains.get(key).push(d);
  }
  // Within a main deck: valid sideboards first, latest expiry first.
  const blocks = [...mains.values()].map(all => {
    all.sort((a, b) => live(b) - live(a) || b.valid_until.localeCompare(a.valid_until));
    return { all, shown: all.filter(d => showExpired || live(d)) };
  }).filter(m => m.shown.length &&
    [...want].every(c => c === 'C' ? m.shown[0].colors === '' : m.shown[0].colors.includes(c)) &&
    m.all.some(d => matches(d, q)));

  const top = m => m.shown[0];
  const sorts = {
    expiry: (a, b) => top(b).valid_until.localeCompare(top(a).valid_until),
    newest: (a, b) => top(b).created_at.localeCompare(top(a).created_at),
    name:   (a, b) => deckName(top(a)).localeCompare(deckName(top(b))),
  };
  blocks.sort(sorts[$('mine-sort').value]);

  const hiddenSides = m => m.all.length - m.shown.length;
  $('mine-list').innerHTML = blocks.length ? blocks.map(m => `
    <div class="mine-deck">
      ${m.shown.map((d, i) => mineRow(d, today, byId, i > 0, m.all.length)).join('')}
      ${hiddenSides(m) ? `<div class="mine-row sub muted small"><span class="mine-info">${plural(hiddenSides(m), 'more sideboard')} expired or no longer legal</span></div>` : ''}
    </div>`).join('') : '<p class="muted">No decks match.</p>';

  $('mine-list').querySelectorAll('[data-refresh]').forEach(b => b.addEventListener('click', () => refreshMine(b)));
  $('mine-list').querySelectorAll('[data-side]').forEach(b => b.addEventListener('click', () => {
    const d = state.decks.find(x => x.id === b.dataset.side);
    if (d) newSideboard(d);
  }));
  bindVisibility($('mine-list'));
  // Submitters can delete their own decks until they're published (a database policy enforces this).
  $('mine-list').querySelectorAll('[data-mine-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('Delete this private deck permanently?')) return;
    b.disabled = true;
    try { await deleteSubmission(b.dataset.mineDel); await refreshDecks(); flash('Deleted'); }
    catch (err) { flash(err.message, 'err'); b.disabled = false; }
  }));
}

// Publish / Hide: owners can publish their own decks, one-way; admins of the
// deck's group can publish or hide it. The database function mtg_set_public enforces this.
function visibilityButton(d) {
  const mine = state.user && d.submitted_by === state.user.id, admin = adminOf(d.group_id);
  if (d.is_public === false && (admin || mine))
    return `<button class="btn btn-sm" data-vis="${esc(d.id)}" data-pub="1" title="Make this deck visible to everyone">Publish</button>`;
  if (d.is_public !== false && admin)
    return `<button class="btn btn-sm" data-vis="${esc(d.id)}" data-pub="0" title="Hide this deck from everyone but its submitter and its group's admins">Hide</button>`;
  return '';
}

function bindVisibility(root) {
  root.querySelectorAll('[data-vis]').forEach(b => b.addEventListener('click', async () => {
    const pub = b.dataset.pub === '1';
    const admin = adminOf(state.decks.find(d => d.id === b.dataset.vis)?.group_id);
    if (pub && !admin && !confirm('Publish this deck? Everyone will be able to see it, and you won’t be able to hide it again.')) return;
    b.disabled = true;
    try { await setPublic(b.dataset.vis, pub); flash(pub ? 'Published' : 'Hidden'); await refreshDecks(); }
    catch (err) { flash(err.message, 'err'); b.disabled = false; }
  }));
}

$('btn-publish-all').addEventListener('click', async () => {
  const g = G(), n = state.decks.filter(d => d.group_id === g.id && d.is_public === false).length;
  if (!n) { flash(`${g.name} has no hidden decks`); return; }
  if (!confirm(`Publish ${plural(n, 'hidden deck')} in ${g.name}? Everyone will be able to see them.`)) return;
  try { const done = await publishAll(g.id); flash(`Published ${plural(done, 'deck')} in ${g.name}`); await refreshDecks(); }
  catch (err) { flash(err.message, 'err'); }
});

async function refreshMine(btn) {
  const id = btn.dataset.refresh;
  const box = $(`mr-${id}`);
  btn.disabled = true;
  btn.textContent = 'Checking…';
  try {
    const res = await submitDeck({ refreshId: id });
    if (res.status === 'refreshed') { flash(`Valid until ${fmtDate(res.submission.valid_until)}`); await refreshDecks(); return; }
    renderResult(box, res);
    box.classList.add('mine-result');
  } catch (err) {
    box.className = 'mine-result result bad';
    box.textContent = err.message;
  }
  btn.disabled = false;
  btn.textContent = 'Refresh';
}

function statusBadge(d, s, g) {
  if (s.state === 'notlegal') return `<span class="badge warn" title="${esc(s.why.join('; '))}">not legal in ${esc(g.name)}</span>`;
  if (s.state === 'expired') return `<span class="badge bad">expired ${fmtDate(s.until)}</span>`;
  if (s.state === 'illegal') return `<span class="badge bad" title="${esc(illegalText(d))}">no longer legal</span>`;
  return `<span class="badge ${daysUntil(s.until) <= 30 ? 'warn' : 'ok'}" title="Valid ${fmtDate(d.valid_from)} – ${fmtDate(s.until)}${s.native ? '' : ` in ${esc(g.name)}`}">valid until ${fmtDate(s.until)}</span>`;
}
const originBadge = s => s.native ? '' :
  `<span class="badge origin" title="Submitted to and managed by ${esc(s.from?.name ?? 'another group')}">from ${esc(s.from?.name ?? 'another group')}</span>`;
const privateBadge = d => d.is_public !== false ? '' :
  '<span class="badge warn" title="Only the submitter and this deck\'s group admins can see it">private</span>';
const importedBadge = d => d.imported ? '<span class="badge" title="Imported by an admin from an earlier approval">imported</span>' : '';
const sideOnlyTitle = d => `Only the sideboard was priced; the main deck keeps its validation from ${fmtDate(d.valid_from)}`;
// Hide / Publish / Delete, for admins of the listing's own group.
const adminButtons = d => visibilityButton(d) +
  (adminOf(d.group_id) ? `<button class="btn btn-sm btn-danger" data-del="${esc(d.id)}">Delete</button>` : '');

// Only what differs from the group being viewed is spelt out on a row: its
// format, the budgets it was validated under, and an unusual deck size.
const oddBudget = (d, g) => Number(d.budget_main) !== Number(g.budget_main) || Number(d.budget_side) !== Number(g.budget_side);
const oddSize = (d, g) => d.main_count !== g.min_main || d.side_count !== g.max_side;

/** Another sideboard registered for the same main deck. */
function sideRow({ d, s }, g) {
  return `<div class="variant${s.state === 'valid' ? '' : ' off'}">
    <span>↳ <a href="${esc(d.link)}" target="_blank" rel="noopener">Sideboard</a> by <b>${esc(d.submitter_name || 'Anonymous')}</b></span>
    <span class="muted">${d.side_count !== g.max_side ? `${d.side_count} cards · ` : ''}${money(d.side_total)}${oddBudget(d, g) ? ` of ${money(d.budget_side)}` : ''} ·
      ${d.side_only ? `<span title="${esc(sideOnlyTitle(d))}">sideboard only, ${fmtDate((d.refreshed_at ?? d.created_at).slice(0, 10))}</span>`
        : `whole deck checked ${fmtDate(d.valid_from)}, main ${money(d.main_total)}`}</span>
    ${originBadge(s)}${importedBadge(d)}${privateBadge(d)}
    ${statusBadge(d, s, g)}
    ${s.state === 'notlegal' ? `<span class="why">${esc(cap(s.why.join('; ')))}</span>` : ''}
    ${menu(adminButtons(d))}
  </div>`;
}

// One muted line for the sideboards of this main deck that the scope or the expired filter hides.
function hiddenLine(m, g) {
  const hidden = m.all.filter(x => !m.shown.includes(x));
  if (!hidden.length) return '';
  const count = f => hidden.filter(x => f(x.s)).length;
  const elsewhere = count(s => !inScope(s) && s.state !== 'notlegal'), notLegal = count(s => !inScope(s) && s.state === 'notlegal');
  const parts = [
    elsewhere ? `${elsewhere} from other groups` : '',
    notLegal ? `${notLegal} from other groups not legal in ${g.name}` : '',
    hidden.length - elsewhere - notLegal ? `${hidden.length - elsewhere - notLegal} expired or no longer legal` : '',
  ].filter(Boolean);
  return `<div class="muted">${plural(hidden.length, 'more sideboard')} for this main deck not shown: ${esc(parts.join(', '))}</div>`;
}

// A row's buttons, folded into a "⋯" that opens on hover, focus or tap. Nothing if there are none.
const menu = buttons => !buttons.trim() ? '' : `<span class="menu">
  <button type="button" class="btn btn-sm menu-btn" aria-label="Actions" aria-haspopup="true">⋯</button>
  <span class="menu-items">${buttons}</span></span>`;

const sideButton = (d, g) => state.user
  ? `<button class="btn btn-sm" data-side="${esc(d.id)}" title="Keep this main deck, register a different sideboard in ${esc(g.name)}">New sideboard</button>` : '';

// How far a build is from the one heading its card: "3 cards different", with the cards in the tooltip.
function diffNote(m, head) {
  const df = diff(head.cards, m.cards);
  const items = [...df.plus.map(([n, name]) => `+${n} ${name}`), ...df.minus.map(([n, name]) => `−${n} ${name}`)];
  if (!items.length) return '<span class="diff">only basic lands differ</span>';
  // The cards themselves are in the tooltip.
  return `<span class="diff" title="${esc(`Compared with ${deckName(head.shown[0].d)}: ${items.join(', ')}`)}">${plural(Math.ceil(df.count), 'card')} different</span>`;
}

/** Another build of the archetype: a similar main deck, with its own sideboards beneath. */
function buildBlock(m, head, g) {
  const [{ d, s }, ...rest] = m.shown;
  return `<div class="build">
    <div class="variant${s.state === 'valid' ? '' : ' off'}">
      <span>◆ <a href="${esc(d.link)}" target="_blank" rel="noopener">${esc(deckName(d))}</a> by <b>${esc(d.submitter_name || 'Anonymous')}</b></span>
      <span class="muted">${money(d.main_total)} / ${money(d.side_total)} · ${diffNote(m, head)}${m.all.length > 1 ? ` · ${plural(m.all.length, 'sideboard')}` : ''}${d.side_only ? ` · <span title="${esc(sideOnlyTitle(d))}">sideboard only</span>` : ''}</span>
      ${originBadge(s)}${importedBadge(d)}${privateBadge(d)}
      ${statusBadge(d, s, g)}
      ${menu(sideButton(d, g) + adminButtons(d))}
      ${s.state === 'notlegal' ? `<span class="why">${esc(cap(s.why.join('; ')))}</span>` : ''}
    </div>
    ${rest.map(x => sideRow(x, g)).join('')}
    ${hiddenLine(m, g)}
  </div>`;
}

/**
 * One card of the list: an archetype, or a single main deck. The best listing
 * for this group heads it, with that main deck's other sideboards beneath, then
 * the archetype's other builds.
 */
function deckCard(a, g) {
  const [m, ...others] = a.shown;
  const unseen = a.builds.length - a.shown.length;
  const [{ d, s }, ...rest] = m.shown;
  const pips = d.colors ? [...d.colors].map(pip).join('') : pip('C');
  const art = d.featured?.art ? `style="background-image:url('${esc(d.featured.art)}')"` : '';
  // Other sideboards and builds stay folded away until the card's expander is used.
  const more = [
    rest.map(x => sideRow(x, g)).join(''),
    hiddenLine(m, g),
    others.map(x => buildBlock(x, m, g)).join(''),
    unseen ? `<div class="muted">${plural(unseen, 'more build')} of this archetype not shown (expired, no longer legal or from other groups)</div>` : '',
  ].join('').trim();
  const open = state.open.has(a.key);
  const sides = a.builds.reduce((t, b) => t + b.all.length, 0);
  const counts = [a.builds.length > 1 ? plural(a.builds.length, 'build') : '', sides > 1 ? plural(sides, 'sideboard') : ''].filter(Boolean).join(' · ');
  // A slim bar under the card opens them.
  const expander = !more ? '' : `<button type="button" class="more-bar" data-open="${esc(a.key)}" aria-expanded="${open}"
    title="${open ? 'Hide' : 'Show'} the other builds and sideboards of this deck">${open ? '▾' : '▸'} ${esc(counts || 'more')}</button>`;
  const why = s.state === 'notlegal' ? `<div class="extra why">Not legal in ${esc(g.name)}: ${esc(s.why.join('; '))}.</div>` : '';
  const meta = [
    esc(d.submitter_name || 'Anonymous'),
    d.format !== g.format ? esc(d.format) : '',
    oddSize(d, g) ? `${d.main_count}+${d.side_count} cards` : '',
    `${money(d.main_total)} / ${money(d.side_total)}` +
      (oddBudget(d, g) ? ` <span title="Budget when validated">(of ${money(d.budget_main)} / ${money(d.budget_side)})</span>` : ''),
    d.side_only ? `<span title="${esc(sideOnlyTitle(d))}">sideboard only</span>` : '',
  ].filter(Boolean).join(' · ');
  return `
    <article class="deck${s.state === 'valid' ? '' : ' expired'}${s.native ? '' : ' foreign'}${more ? ' expandable' : ''}"${more ? ` data-card="${esc(a.key)}"` : ''}>
      <a class="art" href="${esc(d.link)}" target="_blank" rel="noopener" ${art} title="${esc(d.featured?.name ?? '')}"></a>
      <div class="body">
        <div class="title">
          <span class="pips">${pips}</span>
          <a href="${esc(d.link)}" target="_blank" rel="noopener">${esc(deckName(d))}</a>
          ${originBadge(s)}${importedBadge(d)}${privateBadge(d)}
        </div>
        <div class="muted small">${meta}</div>
        ${d.key_cards?.length ? `<div class="small key">${d.key_cards.map(esc).join(' · ')}</div>` : ''}
        ${d.notes ? `<div class="small muted">${esc(d.notes)}</div>` : ''}
      </div>
      <div class="side">
        ${statusBadge(d, s, g)}
        ${menu(sideButton(d, g) + adminButtons(d))}
      </div>
      ${why}${expander}${open && more ? `<div class="extra">${more}</div>` : ''}
    </article>`;
}

['q', 'sort', 'show-expired'].forEach(id => $(id).addEventListener('input', renderDecks));
// "My decks" folds away to its heading; the choice is remembered.
function foldMine(collapsed) {
  $('mine').classList.toggle('collapsed', collapsed);
  $('mine-toggle').setAttribute('aria-expanded', String(!collapsed));
}
foldMine(localStorage.getItem(MINE_KEY) === 'yes');
$('mine-toggle').addEventListener('click', () => {
  const collapsed = !$('mine').classList.contains('collapsed');
  localStorage.setItem(MINE_KEY, collapsed ? 'yes' : 'no');
  foldMine(collapsed);
});
['mine-q', 'mine-sort', 'mine-show-expired'].forEach(id => $(id).addEventListener('input', () => renderMine(todayUTC())));
$('group-similar').checked = localStorage.getItem(SIMILAR_KEY) !== 'off';
$('group-similar').addEventListener('input', () => {
  localStorage.setItem(SIMILAR_KEY, $('group-similar').checked ? 'on' : 'off');
  renderDecks();
});

// ─── Boot ─────────────────────────────────────────────────────────────────────

async function boot() {
  renderColorFilter();
  try { state.groups = await loadGroups(); }
  catch (err) { $('rules').textContent = `Groups unavailable: ${err.message}`; }
  if (!state.groups.length) {
    $('decks').innerHTML = '<p class="err">No groups found — has the latest mtg-setup.sql been run?</p>';
    return;
  }
  pickGroup();
  await refreshUser();
  await refreshDecks();
  // What's visible (private decks) depends on who is signed in, so reload the list too.
  onAuthChange(event => { if (event === 'SIGNED_IN' || event === 'SIGNED_OUT') refreshUser().then(refreshDecks); });
}

boot();
