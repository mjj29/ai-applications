/**
 * supabase.js — Supabase client, auth helpers and data access.
 */
'use strict';

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    detectSessionInUrl: true,
    // The default Web Locks implementation can deadlock in non-React ESM apps.
    lock: (_name, _acquireTimeout, fn) => fn(),
  },
});

// ─── Auth ─────────────────────────────────────────────────────────────────────

/** OAuth redirect back to this page — localhost in dev, GitHub Pages in prod (both allowlisted). */
export async function signIn(provider) {
  const redirectTo = window.location.href.split(/[#?]/)[0];
  const { error } = await supabase.auth.signInWithOAuth({ provider, options: { redirectTo } });
  if (error) throw error;
}

export async function signOut() {
  const { error } = await supabase.auth.signOut();
  if (error) throw error;
}

export async function getUser() {
  const { data } = await supabase.auth.getSession();
  return data.session?.user ?? null;
}

export function onAuthChange(callback) {
  const { data: { subscription } } = supabase.auth.onAuthStateChange(callback);
  return () => subscription.unsubscribe();
}

// ─── Data ─────────────────────────────────────────────────────────────────────

const check = ({ data, error }) => { if (error) throw error; return data; };

/** Every group with its rules, earliest-created (the default) first. */
export async function loadGroups() {
  return check(await supabase.from('mtg_groups').select('*').order('created_at'));
}

/** Group admins: change a group's name or rules (the database allows nothing else). */
export async function saveGroup(groupId, fields) {
  return check(await supabase.from('mtg_groups').update(fields).eq('id', groupId).select().single());
}

/** Site owners: create a group with the default rules. */
export async function createGroup(name, slug) {
  return check(await supabase.rpc('mtg_create_group', { group_name: name, group_slug: slug }));
}

/** Every listing this person may see, in every group. */
export async function loadSubmissions() {
  return check(await supabase.from('mtg_submissions').select('*').order('valid_until', { ascending: false }));
}

export async function setPublic(id, makePublic) {
  return check(await supabase.rpc('mtg_set_public', { submission_id: id, make_public: makePublic }));
}

export async function publishAll(groupId) {
  return check(await supabase.rpc('mtg_publish_all', { gid: groupId }));
}

export async function deleteSubmission(id) {
  check(await supabase.from('mtg_submissions').delete().eq('id', id));
}

// Site owners (table mtg_admins): admins of every group, and the only ones who can create groups.

export async function isOwner(userId) {
  if (!userId) return false;
  const rows = check(await supabase.from('mtg_admins').select('user_id').eq('user_id', userId));
  return rows.length > 0;
}

export async function listOwners() {
  return check(await supabase.rpc('mtg_admin_list'));
}

export async function addOwner(email) {
  return check(await supabase.rpc('mtg_add_admin', { admin_email: email }));
}

export async function removeOwner(userId) {
  check(await supabase.from('mtg_admins').delete().eq('user_id', userId));
}

// Group admins (table mtg_group_admins).

/** Ids of the groups this person is listed as an admin of (site owners aside). */
export async function adminGroupIds(userId) {
  if (!userId) return [];
  const rows = check(await supabase.from('mtg_group_admins').select('group_id').eq('user_id', userId));
  return rows.map(r => r.group_id);
}

export async function listGroupAdmins(groupId) {
  return check(await supabase.rpc('mtg_group_admin_list', { gid: groupId }));
}

export async function addGroupAdmin(groupId, email) {
  return check(await supabase.rpc('mtg_add_group_admin', { gid: groupId, admin_email: email }));
}

export async function removeGroupAdmin(groupId, userId) {
  check(await supabase.from('mtg_group_admins').delete().eq('group_id', groupId).eq('user_id', userId));
}

/**
 * Call the mtg-submit edge function. Returns its JSON body for both success
 * and rejection; throws only when there's an error message and no status.
 */
export async function submitDeck(payload) {
  const { data: { session } } = await supabase.auth.getSession();
  const r = await fetch(`${SUPABASE_URL}/functions/v1/mtg-submit`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${session?.access_token ?? SUPABASE_ANON_KEY}`,
    },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({ error: `Server returned ${r.status}` }));
  if (!body.status) throw new Error(body.error || `Server returned ${r.status}`);
  return body;
}
