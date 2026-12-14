/**
 * mtg-submit — Supabase Edge Function
 *
 * Validates a Budget Deckbuilder share link against today's prices and the
 * rules of one group, and (if it passes) records it in mtg_submissions.
 * This is the only writer of that table: it uses the service role, so users
 * can't insert decks the server hasn't priced itself.
 *
 * POST /functions/v1/mtg-submit
 * Body: { group?: string,            // slug of the group to check against and submit to;
 *                                    //   required except with refreshId (the deck's own group is used)
 *         link?: string,             // a builder share link or manabox.app/decks/… link, or
 *         decklist?: { main, side? }, // pasted decklist text (built into a share link), or
 *         refreshId?: uuid,          // re-check one of your listed decks and bump its validity
 *         action?: 'recolor' | 'legality',  // group admins only: maintenance sweeps over the group's listings
 *         deckName?: string, dryRun?: boolean,
 *         approvedOn?: 'YYYY-MM-DD' | 'link',  // group admins only: import a past approval
 *         notes?: string }                     //   (skips budget/legality); 'link' = the link's export date
 *
 * "Admin" below always means admin of the group in question: a site owner
 * (mtg_admins) or one of that group's admins (mtg_group_admins).
 *
 * Submitting the same 75 as a still-valid listing in the group refreshes that
 * listing (new validity window from today) instead of adding a second one.
 * In a group with side_reregister on, a deck whose only problem is a main deck
 * over budget is accepted as a sideboard only when that main deck is already
 * listed and still valid (the "base"): it keeps the base's main total and dates.
 * dryRun just checks the deck and needs no login; saving needs a signed-in user.
 *
 * Deploy (from the budget-decks folder):
 *   supabase functions deploy mtg-submit --no-verify-jwt --project-ref nltiszypgoidzsgsqjdi
 * SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY are provided automatically.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { analyseLink, buildShareLink, describeDeck, fetchManaBoxDeck, illegalCards, isManaBoxLink, storedHashes, DeckError } from './deck.js';
import { addMonths, baseExpiryIn } from './rules.js';

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

const rejected = (text: string, kind = 'link', extra = {}) =>
  json({ status: 'rejected', problems: [{ kind, text }], ...extra });

// Problems an admin import may override (it was approved under the prices of the day).
const IMPORT_OVERRIDABLE = new Set(['budget', 'legality', 'unpriced']);

const todayUTC = () => new Date().toISOString().slice(0, 10);

type Row = Record<string, any>;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
  if (req.method !== 'POST')    return json({ error: 'Method not allowed' }, 405);

  let body: { group?: string; link?: string; decklist?: { main?: string; side?: string }; refreshId?: string;
              deckName?: string; dryRun?: boolean; approvedOn?: string; notes?: string; action?: string };
  try { body = await req.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
  const pasted = !body.link && body.decklist && String(body.decklist.main ?? '').trim();
  if (!body.link && !pasted && !body.refreshId && !body.action)
    return json({ error: 'Paste a share link or a decklist first.' }, 400);
  if (pasted && String(body.decklist!.main ?? '').length + String(body.decklist!.side ?? '').length > 20000)
    return json({ error: 'That decklist is too long.' }, 400);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const today = todayUTC();

  // ── Who is asking ──────────────────────────────────────────────────────────
  const authHeader = req.headers.get('Authorization') ?? '';
  const asUser = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } } });
  const { data: { user } } = await asUser.auth.getUser();
  if ((!body.dryRun || body.refreshId) && !user) return json({ error: 'Please sign in to submit a deck.' }, 401);

  // Site owners are admins of every group; everyone else only of the groups they're listed for.
  let isOwner = false;
  const adminGroups = new Set<string>();
  if (user) {
    const [{ data: own }, { data: mine }] = await Promise.all([
      admin.from('mtg_admins').select('user_id').eq('user_id', user.id).maybeSingle(),
      admin.from('mtg_group_admins').select('group_id').eq('user_id', user.id),
    ]);
    isOwner = !!own;
    for (const r of mine ?? []) adminGroups.add(r.group_id);
  }
  const adminOf = (groupId: string) => isOwner || adminGroups.has(groupId);
  // What row-level security would show this person: public decks, their own, and those of groups they admin.
  const canSee = (r: Row) => r.is_public || (!!user && r.submitted_by === user.id) || adminOf(r.group_id);

  // ── Which group ────────────────────────────────────────────────────────────
  const { data: groups, error: grpErr } = await admin.from('mtg_groups').select('*').order('created_at');
  if (grpErr || !groups?.length) return json({ error: 'Groups missing — has the latest mtg-setup.sql been run?' }, 500);
  const groupName = (id: string) => groups.find((g: Row) => g.id === id)?.name ?? null;

  // Refreshing a listed deck: it must be yours (or you admin its group) and still valid.
  // It is checked under the rules of its own group, whatever the request says.
  let target: Row | null = null;
  if (body.refreshId && !body.action) {
    const { data } = await admin.from('mtg_submissions').select('*').eq('id', body.refreshId).maybeSingle();
    if (!data) return json({ error: 'That deck is not in the list.' }, 404);
    if (data.submitted_by !== user!.id && !adminOf(data.group_id)) return json({ error: 'You can only refresh decks you submitted.' }, 403);
    if (data.valid_until < today) return rejected('This listing has expired — submit the link again instead.', 'expired');
    target = data;
  }
  const group: Row | undefined = target
    ? groups.find((g: Row) => g.id === target!.group_id)
    : groups.find((g: Row) => g.slug === String(body.group ?? '').trim().toLowerCase());
  if (!group) return json({ error: body.group ? `There is no group called "${body.group}".` : 'Choose a group first.' }, 400);
  const isAdmin = adminOf(group.id);

  // ── Admin: recompute colours and deck fingerprints of the group's listings
  //    (after a change to deckColours or to how card names are matched; also
  //    fills in main_hash on listings from before it existed)
  if (body.action === 'recolor') {
    if (!isAdmin) return json({ error: `Only ${group.name}'s admins can recompute colours.` }, 403);
    const { data: rows, error } = await admin.from('mtg_submissions')
      .select('id, deck_name, colors, deck_hash, main_hash, cards').eq('group_id', group.id);
    if (error) return json({ error: `${error.message} — has the latest mtg-setup.sql been run?` }, 500);
    const changed: Row[] = [], failed: string[] = [];
    let rehashed = 0;
    for (const r of rows ?? []) {
      const main = (r.cards?.main ?? []).map(([qty, name, unit]: [number, string, number | null]) =>
        ({ qty, name, unit, found: true }));
      // A Scryfall failure leaves the stored colours alone (never "colourless").
      const d = await describeDeck(main).catch(e => { failed.push(r.deck_name || r.id); console.error(e); return null; });
      await new Promise(s => setTimeout(s, 500));            // Scryfall limits /cards/collection to ~2 requests/s
      const h = await storedHashes(r.cards).catch(() => ({ hash: r.deck_hash, mainHash: r.main_hash }));
      const update: Record<string, string> = {};
      if (d && d.colors !== r.colors) update.colors = d.colors;
      if (h.hash !== r.deck_hash) update.deck_hash = h.hash;
      if (h.mainHash !== r.main_hash) update.main_hash = h.mainHash;
      if (!Object.keys(update).length) continue;
      await admin.from('mtg_submissions').update(update).eq('id', r.id);
      if (update.colors !== undefined) changed.push({ deck_name: r.deck_name, from: r.colors, to: d!.colors });
      if (update.deck_hash || update.main_hash) rehashed++;
    }
    return json({ status: 'recolored', checked: rows?.length ?? 0, changed, rehashed, failed });
  }

  // ── Admin: flag the group's listings containing cards that are no longer legal
  //    (bans, rotation) in the format they were validated under, and clear the flag
  //    on ones that are legal again. The site hides flagged decks like expired ones.
  //    Every row stores its full card list, so a sideboard-only listing is flagged
  //    along with the main deck it builds on.
  if (body.action === 'legality') {
    if (!isAdmin) return json({ error: `Only ${group.name}'s admins can run the legality check.` }, 403);
    const { data: rows, error } = await admin.from('mtg_submissions')
      .select('id, deck_name, format, cards, illegal_cards').eq('group_id', group.id).gte('valid_until', today);
    if (error) return json({ error: `${error.message} — has the latest mtg-setup.sql been run?` }, 500);
    const flagged: Row[] = [], failed: string[] = [];
    let cleared = 0;
    for (const r of rows ?? []) {
      let bad: string[];
      try { bad = await illegalCards(r.cards, r.format); }
      catch (e) { console.error(e); failed.push(r.deck_name || r.id); continue; }
      const was: string[] = r.illegal_cards ?? [];
      if (bad.length) flagged.push({ deck_name: r.deck_name, cards: bad, isNew: !was.length });
      else if (was.length) cleared++;
      const { error: updErr } = await admin.from('mtg_submissions')
        .update({ illegal_cards: bad, legality_checked_at: new Date().toISOString() }).eq('id', r.id);
      if (updErr) return json({ error: `Could not save: ${updErr.message}` }, 500);
    }
    return json({ status: 'legality', checked: rows?.length ?? 0, flagged, cleared, failed });
  }

  const importing = !!body.approvedOn && !body.refreshId;
  if (importing && !isAdmin) return json({ error: `Only ${group.name}'s admins can import past approvals.` }, 403);

  // ── Price it ───────────────────────────────────────────────────────────────
  // A pasted decklist or a ManaBox deck becomes a builder link (carrying the
  // group's budgets), then goes through exactly the same check; the builder
  // link is what gets stored.
  let a;
  try {
    let list: { main: string; side: string; name: string; editedAt?: string | null } | null = null;
    if (!target && pasted) list = { main: body.decklist!.main!, side: body.decklist!.side ?? '', name: body.deckName ?? '' };
    if (!target && !pasted && isManaBoxLink(body.link)) {
      const mb = await fetchManaBoxDeck(body.link!);
      list = { main: mb.main, side: mb.side, name: body.deckName || mb.name, editedAt: mb.editedAt };
    }
    const link = target ? target.link : list ? buildShareLink(list, group) : body.link;
    a = await analyseLink(link, group);
    if (list) {
      // Carry a name found in the text ("Name …" / title line) into the link the builder opens.
      if (!list.name && a.deckName) a.link = buildShareLink({ ...list, name: a.deckName }, group);
      // ManaBox's last-edited time stands in for the builder's export time (admin "date from link").
      if (list.editedAt) a.exportedAt = list.editedAt;
    }
  }
  catch (e) {
    if (e instanceof DeckError) return rejected(e.message);
    console.error(e);
    return json({ error: `Could not check the deck: ${(e as Error).message}` }, 502);
  }

  const blocking = a.problems.filter(p => !(importing && IMPORT_OVERRIDABLE.has(p.kind)));
  const warnings = a.problems.filter(p => importing && IMPORT_OVERRIDABLE.has(p.kind));
  const summary = {
    group: { slug: group.slug, name: group.name },
    deckName: a.deckName, format: a.format, priceDate: a.priceDate, link: a.link, exportedAt: a.exportedAt,
    main: { total: a.main.total, count: a.main.count, budget: Number(group.budget_main), rows: a.main.rows },
    side: { total: a.side.total, count: a.side.count, budget: Number(group.budget_side), rows: a.side.rows },
  };

  // ── Sideboard only? ────────────────────────────────────────────────────────
  // In a group that allows it, a deck whose only problem is its main deck being
  // over budget today can ride on an earlier whole-deck listing of the same main
  // deck (the base): one the submitter can see, still valid as seen from this
  // group. With several, the one that runs longest.
  let base: Row | null = null, baseUntil = '';
  if (blocking.length) {
    const onlyMainOver = blocking.length === 1 && blocking[0].kind === 'budget' && blocking[0].board === 'main';
    if (!(onlyMainOver && group.side_reregister && !importing))
      return json({ status: 'rejected', problems: blocking, warnings, ...summary });
    const { data: candidates } = await admin.from('mtg_submissions').select('*')
      .eq('main_hash', a.mainHash).eq('side_only', false);
    for (const c of (candidates ?? []).filter(canSee)) {
      const until = baseExpiryIn(c, group, today);
      if (until && until > baseUntil) { base = c; baseUntil = until; }
    }
    if (!base) {
      const problems = [...blocking, { kind: 'base', text: `A new sideboard on its own needs this main deck to be already listed and still valid in ${group.name}. It isn't, so the whole deck has to pass.` }];
      return json({ status: 'rejected', problems, warnings, ...summary });
    }
  }
  const sideOnly = base && {
    base: { id: base.id, deck_name: base.deck_name, group: groupName(base.group_id), valid_from: base.valid_from },
    mainToday: a.main.total,
  };

  // ── Dates ──────────────────────────────────────────────────────────────────
  // A sideboard-only listing takes the base's validation date and its expiry here.
  let validFrom = today;
  if (importing) {
    let approved = body.approvedOn!;
    if (approved === 'link') {
      if (!a.exportedAt) return rejected('This link has no export date in it — enter the approval date instead.', 'link', summary);
      approved = a.exportedAt.slice(0, 10);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(approved) || isNaN(Date.parse(approved)))
      return json({ error: 'Approved-on date must be YYYY-MM-DD.' }, 400);
    if (approved > today) return json({ error: 'Approved-on date is in the future.' }, 400);
    validFrom = approved;
  }
  if (base) validFrom = base.valid_from;
  const validUntil = base ? baseUntil : addMonths(validFrom, group.validity_months);
  if (validUntil < today)
    return rejected(`An approval from ${validFrom} would have expired on ${validUntil}.`, 'expired', summary);

  // ── Same 75 already listed and valid in this group? Refresh it rather than duplicate it ──
  // Only match listings this person can see: someone else's private deck must not
  // be revealed (or refreshed) because you happen to submit the same 75.
  let existing = target;
  if (!existing) {
    const { data } = await admin.from('mtg_submissions').select('*')
      .eq('group_id', group.id).eq('deck_hash', a.hash).gte('valid_until', today)
      .order('valid_until', { ascending: false });
    existing = (data ?? []).find(canSee) ?? null;
  }
  const result = { validFrom, validUntil, warnings, ...(sideOnly ? { sideOnly } : {}), ...summary };

  // What a (re)validation stores. Whole deck: today's totals. Sideboard only: the
  // sideboard as priced today, the main deck as the base was validated.
  const validated = {
    main_total:  base ? base.main_total : a.main.total,
    side_total:  a.side.total,
    budget_main: group.budget_main,
    budget_side: group.budget_side,
    format:      a.format,
    price_date:  a.priceDate,
    valid_from:  validFrom,
    valid_until: validUntil,
    main_hash:   a.mainHash,
    side_only:   !!base,
    base_id:     base ? base.id : null,
  };

  if (existing) {
    const pick = ({ id, deck_name, submitter_name, valid_from, valid_until }: Row) =>
      ({ id, deck_name, submitter_name, valid_from, valid_until });
    if (validUntil <= existing.valid_until)
      return json({ status: 'duplicate', existing: pick(existing), ...result });
    if (body.dryRun) return json({ status: 'ok', dryRun: true, wouldRefresh: pick(existing), ...result });
    // A sideboard-only listing that passes as a whole deck becomes a whole-deck one here.
    const { data: saved, error: updErr } = await admin.from('mtg_submissions').update({
      ...validated,
      refreshed_at:  new Date().toISOString(),
      refresh_count: (existing.refresh_count ?? 0) + 1,
      // It just passed the legality check, so any "no longer legal" flag is stale
      // (an admin import skips that check, so it leaves the flag alone).
      ...(importing ? {} : { illegal_cards: [], legality_checked_at: new Date().toISOString() }),
    }).eq('id', existing.id).select().single();
    if (updErr) { console.error(updErr); return json({ error: `Could not save: ${updErr.message}` }, 500); }
    return json({ status: 'refreshed', submission: saved, previousUntil: existing.valid_until, ...result });
  }

  if (body.dryRun) return json({ status: 'ok', dryRun: true, ...result });

  // ── Save a new listing ─────────────────────────────────────────────────────
  // If Scryfall is down, save the deck anyway; "Recompute colours" fills these in later.
  const d = await describeDeck(a.main.rows)
    .catch(e => { console.error('describeDeck', e); return { colors: '', featured: null, keyCards: [] }; });
  const meta = user!.user_metadata ?? {};
  const row = {
    ...validated,
    group_id:       group.id,
    submitted_by:   user!.id,
    submitter_name: meta.full_name ?? meta.name ?? meta.preferred_username ?? 'Anonymous',
    deck_name:      String(body.deckName ?? '').trim().slice(0, 80) || a.deckName || null,
    link:           a.link,
    deck_hash:      a.hash,
    colors:         d.colors,
    featured:       d.featured,
    key_cards:      d.keyCards,
    cards: {
      main: a.main.rows.map(r => [r.qty, r.name, r.unit]),
      side: a.side.rows.map(r => [r.qty, r.name, r.unit]),
    },
    main_count:  a.main.count,
    side_count:  a.side.count,
    imported:    importing,
    is_public:   !group.private_by_default,
    notes:       body.notes ? String(body.notes).slice(0, 500) : null,
  };
  const { data: saved, error: insErr } = await admin.from('mtg_submissions').insert(row).select().single();
  if (insErr) { console.error(insErr); return json({ error: `Could not save: ${insErr.message}` }, 500); }
  return json({ status: 'accepted', submission: saved, ...result });
});
