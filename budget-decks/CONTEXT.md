# Budget Decks — context for future work

Public registry of Magic decklists validated against a budget (default $25 main /
$7.50 side, Modern, valid 6 months; all admin-configurable), shared by several
play groups (Cambridge, London), each with its own rules, admins and deck list.
Decks are built in
Toskicologist's [Budget Deckbuilder](https://toskicologist.github.io/MTG-draft-sets-infographics/budgetdeckbuilder.html);
we store their share links and link back out rather than rendering decks here.

## Pieces

| File | Role |
|---|---|
| `index.html`, `css/style.css`, `js/app.js` | The page: group tabs, deck list (public), submit form (signed in), group admin panel, site-owner panel |
| `js/supabase.js`, `js/config.js` | Supabase client, auth, table access, call to the edge function |
| `supabase/functions/mtg-submit/deck.js` | Decodes share links and prices decks. Plain JS so the browser test page can import it too |
| `supabase/functions/mtg-submit/rules.js` | Is a listing legal in a group, and until when (`statusIn`, `baseExpiryIn`, `addMonths`). Plain JS shared by the edge function and the page |
| `supabase/functions/mtg-submit/index.ts` | Edge function: auth, the group's rules, validity dates, duplicate check, sideboard-only registration, insert |
| `mtg-setup.sql` | Tables `mtg_groups`, `mtg_group_admins`, `mtg_admins` (site owners), `mtg_submissions`, plus RLS. `mtg_settings` is left over from before groups and unused |
| `test/deck-test.html` | Manual harness: price a link with `deck.js` in the browser |
| `test/rules-test.mjs` | Checks for `rules.js`: `node test/rules-test.mjs` |
| `SPEC-groups.md`, `demo/` | The spec for groups and the clickable mock it was built from |

## Groups

- **Group** (`mtg_groups`): a play group with its own rules (budgets, format,
  validity length, deck sizes, private-by-default, sideboard-only registration),
  admins and deck list. The page shows one group at a time (`?g=<slug>`,
  remembered in `localStorage`, default the earliest-created group).
- **A listing belongs to one group** (`group_id`): the one it was submitted to
  and validated under. Only that group's admins manage it. The same 75 can be
  registered separately in two groups.
- **Roles:** `mtg_admins` lists the site owners, who create groups and are
  admins of every group. `mtg_group_admins` lists each group's own admins.
  `is_mtg_group_admin(gid)` is "site owner, or admin of that group", and is what
  RLS and the edge function mean by admin.
- **Legal in another group** is worked out on the fly by `statusIn` in rules.js,
  never stored: same format, stored totals within the viewing group's budgets,
  counts within its limits, not sideboard-only (unless the viewing group allows
  that), and within the viewing group's validity length from the listing's
  `valid_from`. So a Cambridge deck is legal in London for 12 months from its
  validation date, a London deck in Cambridge for 6, and a group changing its
  rules takes effect straight away for decks from elsewhere. When the rules
  don't fit, the page says why ("not legal in Cambridge: sideboard $9.20 is over
  $7.50"); an expired or flagged deck is shown as such.
- **Main decks:** `main_hash` fingerprints the main deck alone. Listings sharing
  it are one card on the page, headed by the best listing for the viewing group,
  with a row per other sideboard. Rows without a `main_hash` (from before it
  existed, until "Recompute colours & fingerprints" is run) are a card each.
- **Sideboard-only registration** (groups with `side_reregister`, i.e. London):
  the whole 75 is always priced first. If the only problem is the main deck
  being over budget, the edge function looks for a *base*: a whole-deck listing
  of the same main deck that the submitter can see, isn't flagged, and is still
  valid as seen from this group (`baseExpiryIn`; it may be another group's
  listing if its main deck fits this group's budget, size and format). With a
  base, the deck is saved with `side_only = true`: sideboard priced today, main
  total and `valid_from` copied from the base, expiring when the base does in
  this group. `base_id` is provenance only: the row stands on its own if the
  base is deleted. Without a base it is rejected as usual, with a line saying
  why. There is no separate form: "New sideboard" on a card fills the ordinary
  decklist form with that main deck. Refreshing a sideboard-only listing makes
  it a whole-deck one again if the main deck is back within budget, or extends
  it if a base that runs longer now exists. Admin imports are never
  sideboard-only.

## Rules

- **Trust:** the totals inside a share link (`x.mt`/`x.sd`) are plain base64 JSON and
  can be edited, so they're ignored. The edge function re-prices every deck.
  Only the service role writes `mtg_submissions`. The public can read it, and
  a group's admins can delete that group's listings.
- **Pricing** is ported from the builder and uses its daily data
  (`price-data` branch via jsDelivr: `tcg-prices.json`, `cards-index.json`, `data-meta.json`):
  - Each card's price is its cheapest printing: the lower of the non-foil and foil
    TCGplayer Mid across every printing.
  - Cards the index doesn't know about fall back to a Scryfall prints search.
  - **Differs from the builder:** snow-covered basics are *not* free. The builder
    counts them as basics.
  - **Also differs from the builder:** the daily index is keyed by Scryfall name,
    which splits some cards. Reversible printings are named "A // A" or
    "A // B // A" (e.g. Bloomvine Regent TDM #381), and a front-face key can point
    only at that printing. `cardLookup` in deck.js merges these into one card, so
    every printing counts for "cheapest". The builder still shows the higher price
    for these cards. Deck fingerprints use the merged name, so "Bloomvine Regent"
    and "Bloomvine Regent // Claim Territory" are the same 75.
  - Budgets, format and options stored in the link are ignored. The group's apply.
- **Share links:** v2 links encode cards as `#tcgplayerId` or `*SET CN` tokens,
  which are decoded through a reverse index. Tokens the index doesn't contain are
  looked up on Scryfall. `#c=` confirmation links are rejected.
- **Pasted decklists** (`decklist: {main, side}` in the request) are turned into a
  v1 builder link (plain text, no tokens) by `buildShareLink`, carrying the
  group's budgets/format and any name found in the text, then checked exactly like a
  pasted link. The builder opens these links as-is.
- **ManaBox links** (`manabox.app/decks/<id>`): the edge function fetches the page
  (no CORS, so server-side only) and reads the deck from the `<astro-island>`
  props (Astro `[type, value]` serialization; `parseManaBoxPage` in deck.js).
  Board categories: 0–2 commander/oathbreaker/signature spell and 3 main → main
  deck, 4 → sideboard, 5 maybeboard → ignored. It's then handled like a pasted
  decklist and the *builder* link is stored. ManaBox's `editDate` stands in for
  the export date for admin imports. ManaBox's displayed TCGplayer prices are
  lower than TCG Mid, so its totals don't match ours. This relies on ManaBox's
  page structure, which may change.
- **Private lists:** a group's `private_by_default` makes new submissions to it
  `is_public = false`. RLS lets a row be read only if it's public, it's yours, or
  you're an admin of its group, so a private deck's existence and contents are
  hidden from everyone else (including other groups' admins). Changing visibility
  goes through `mtg_set_public`: owners can publish their own deck but never hide
  it again (one-way); the group's admins can do either. Owners can also delete
  their own deck from "My decks" while it is still private (RLS delete policy);
  once published, only the group's admins can delete it. `mtg_publish_all(gid)`
  lets a group's admins publish all of that group's decks (e.g. after an event). Duplicate/refresh matching only considers listings the
  submitter can see (and, for refreshing, only ones in the same group), so submitting the same 75 as someone's private deck makes
  a separate listing rather than revealing or refreshing theirs. Turning the
  setting on or off doesn't change existing decks.
- **Validity:** a deck that is legal and within budget on the day it is submitted
  is valid from that day for its group's `validity_months`, clamped to month end. It stays
  valid even if prices rise later.
- **No longer legal:** the admin "Check legality" action (`action: 'legality'`)
  re-checks every unexpired listing of one group against today's legality data, in the format
  the listing was validated under, and stores the offending cards in
  `illegal_cards` (empty = fine). It only flags definite banned / not legal /
  restricted-over-1 answers, and clears the flag on decks that are legal again.
  The page treats a flagged deck like an expired one (hidden unless "Show
  expired and no longer legal" is ticked) and shows it as not valid, with the
  cards, under "My decks". It isn't scheduled: an admin runs it after a ban.
  Every row stores its full card list, so a sideboard-only listing is flagged
  along with the main deck it builds on.
  A successful refresh clears the flag. Admin imports that overrode a legality
  problem get flagged by the next check.
- **Admin import:** a group's admin enters an approved-on date, or uses the date the link was exported (`x.t` in the link; editable by whoever made it, so admin-only). The budget, legality and
  unpriced checks are skipped, validity runs from that date, and the deck is
  flagged `imported`.
- **Same 75:** `deck_hash` is the SHA-256 of the sorted, lower-cased
  `qty name` lines for main and side (`main_hash`: the main lines alone). The
  admin "Recompute colours & fingerprints" action re-derives both, and colours,
  for one group's listings.
  - Resubmitting a deck that is still valid in the same group and passes today refreshes the
    existing entry (new window from today, totals re-priced, `refresh_count`
    bumped) rather than adding a row. Submitters can do this in one click from
    "My decks" (`refreshId` in the request).
  - Once that entry expires, the deck can be submitted again and gets a new row.
    Old rows are kept as history.
- **Colours:** `deckColours` in deck.js, from main-deck mana costs (hybrid only adds a colour the deck can't already pay; Phyrexian ignored; colours no land/mana source makes are dropped; any-colour sources ignored). Card data from
  Scryfall `/cards/collection`, looked up by front-face name.
- **Featured card:** the priciest non-land card, with its Scryfall art crop.
- **Key cards:** the most-played non-land cards.

## Archetypes (display only)

The deck list shows one card per archetype: main decks that differ by at most
20 non-basic cards and where one deck's colours contain the other's (a splash
matches; two shells in different colour pairs don't). Each main deck is compared
with the archetype's earliest build, so small changes can't chain unrelated
decks together. It's worked out in the page from the stored card lists
(`js/archetypes.js`, checked by `node test/archetypes-test.mjs`): nothing is
stored, and legality and expiry stay per listing. The card is headed by the best
listing for the viewing group; other builds are listed beneath with what differs
from it, each with its own sideboards. "Group similar decks" turns it off.

`demo/` runs the real page against dummy data (`demo/stub-supabase.js` replaces
`js/supabase.js` through an import map): serve the folder and open `/demo/`.

## Not done (possible follow-ups)

- There is no 4-copy-limit check, matching the builder.
- Admins can only delete submissions, not edit them.
