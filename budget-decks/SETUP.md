# Budget Decks — one-time setup

Uses the same Supabase project as `bridge-system` (`nltiszypgoidzsgsqjdi`), so
Google/GitHub sign-in and the `profiles` table are already there.

## 1. Database

Supabase Dashboard → SQL Editor → paste and run [`mtg-setup.sql`](mtg-setup.sql).
It's safe to re-run.

## 2. Edge function

Install the [Supabase CLI](https://supabase.com/docs/guides/cli), then from this folder:

```bash
supabase login
supabase functions deploy mtg-submit --no-verify-jwt --project-ref nltiszypgoidzsgsqjdi
```

`--no-verify-jwt` is deliberate: anyone may run a "Check only", and the function
checks the user's token itself before saving. No secrets are needed.

## 3. Auth redirect

Supabase Dashboard → Authentication → URL Configuration → Redirect URLs, add:

- `https://mjj29.github.io/ai-applications/budget-decks/`
- `http://localhost:7433/` (local testing)

Leave the Site URL as it is (bridge-system).

## 4. Site owner

Sign in on the site once, then in the SQL Editor:

```sql
insert into public.mtg_admins (user_id)
select id from auth.users where email = 'you@example.com';
```

That makes you a site owner: you can create groups and are an admin of every
group. Each group's own admins are added from that group's Admin panel on the
site, and further site owners from the Groups panel (they must have signed in
once).

## 5. Publish

Commit and push: GitHub Pages serves the repo root, so the app appears at
https://mjj29.github.io/ai-applications/budget-decks/.

## Upgrading to groups

For an installation from before groups (Cambridge, London, …) existed. Nothing
is lost: the old settings become Cambridge's rules, and every listing and every
admin becomes Cambridge's.

Do steps 1 to 3 together. Between running the SQL and deploying the new
function, the old function can't save decks (its inserts have no `group_id`),
and until the new page is published the old page's "Publish all hidden decks"
button fails.

1. **Database.** Run [`mtg-setup.sql`](mtg-setup.sql) in the SQL Editor. It
   creates the Cambridge group from the settings row and London with its own
   rules, moves every listing to Cambridge, and makes every existing admin a
   Cambridge admin. Re-running it later changes nothing.
2. **Site owner.** Every existing admin is still a site owner at this point.
   Keep only yourself, with your own email filled in:

   ```sql
   do $$
   declare me uuid;
   begin
     select a.user_id into me
     from public.mtg_admins a join auth.users u on u.id = a.user_id
     where lower(u.email) = lower('you@example.com');
     if me is null then
       raise exception 'No site owner has that email: nothing changed';
     end if;
     delete from public.mtg_admins where user_id <> me;
   end $$;
   ```

   It refuses to do anything unless that email belongs to someone already in
   `mtg_admins`, so it can't empty the table. The others stay Cambridge admins.
3. **Edge function and page.** Deploy the function (section 2), then commit and
   push the page (section 5).
4. **Fingerprints.** On the site, as an admin, press "Recompute colours &
   fingerprints" in each group's Admin panel. This fills in `main_hash` on the
   existing listings, which is what groups listings of the same main deck into
   one card and lets a main deck be found as the base of a sideboard-only
   registration. Until then each older listing is a card of its own.
5. **London's admins.** Once they have signed in on the site, add them from
   London's Admin panel. Until then the site owner manages London.

`mtg_settings` is left in place, unused, so the change can be reversed.

## Local run

```bash
python -m http.server 7433 --directory budget-decks
```

`test/deck-test.html?link=<share link>` prices a link in the browser with the
same code the edge function uses, without touching the database.
`node budget-decks/test/rules-test.mjs` runs the checks for the cross-group
legality rules.
`node budget-decks/test/archetypes-test.mjs` does the same for archetype grouping.

`http://localhost:7433/demo/` is the real page running on dummy data, with no
backend: use it to check layout changes. `?as=sam` (or `jo`, `tariq`, `priya`,
`morgan`) picks who is signed in.
