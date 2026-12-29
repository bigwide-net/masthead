# Masthead: Plan

Dec 18, 2026 · How to build what [CONCEPT.md](CONCEPT.md) describes.

## Overview

| Phase | Result | Depends on |
| --- | --- | --- |
| 0. Groundwork ✓ | Shared code extracted. pups-inbox can deliver somewhere other than an inbox | — |
| 1. Skeleton ✓ | The Worker serves the four files from R2, with setup, login and safe takeover | 0 |
| 2. Profile editor ✓ | Profile, about, contact, blog roll, feeds, pages, links, history, preview | 1 |
| 3. Images ✓ | Avatar and banner with the cropper | 1 |
| 4. People ✓ | Several members, permissions, invitations, audit log | 1 |
| 5. Mentions ✓ | Endpoint, rules, email and webhook recipients | 0, 1 |
| 6. Forwarded mentions ✓ | `via` in the RFCs and in every Big Wide receiver; Big Wide recipients in Masthead | 0, 5 |
| 7. SSO ✓ | Cloudflare Access | 4 |
| 8. Release | READMEs, Deploy button, page on bigwide.net | all |

**First usable version: phases 0–5.** An organization can then run its profile with several editors, and get mentions by email or webhook. Phase 6 touches the RFCs and four other servers, and can start right after phase 0, in parallel with 1–5.

## Repository layout

```
masthead/
  CONCEPT.md, PLAN.md, README.md
  wrangler.jsonc                 routes for the four files, custom domain, R2 "FILES", DO "Site", alarm
  package.json                   like pups-cloudflare: wrangler, vitest + @cloudflare/vitest-plugin, local lib packages
  src/
    index.ts                     router: site host (four files) vs. Masthead host
    env.ts                       configuration (SITE_HOST, MASTHEAD_HOST, secrets)
    site.ts                      the Durable Object: SQLite schema, migrations, alarm
    files.ts                     R2 reads and writes, serving headers, origin passthrough, history
    hostmeta.ts                  read-modify-write of host-meta.json: properties, links, order
    checks.ts                    feed and page checks (fetch, type, CORS, _mentions), daily check
    images.ts                    header parsing (type, size), originals, replacing old files
    members.ts                   members, permissions, invitations, audit log
    auth/passkey.ts, auth/session.ts, auth/access.ts (phase 7)
    editor/                      one module per editor page, server-rendered HTML
    mentions/endpoint.ts         cheap checks, rules, queueing
    mentions/relay.ts            unchecked forwards with via, to Big Wide accounts
    mentions/verify.ts           pups-inbox receiver with Masthead's delivery hook, for email and webhooks
    mentions/rules.ts, mentions/email.ts, mentions/webhook.ts, mentions/probe.ts
  client/                        browser code, bundled into one script: cropper.ts, reorder.ts, preview.ts
  public/                        stylesheet and the bundled script
  test/
```

Masthead uses local packages, as pups-cloudflare does (`"pups-inbox": "file:../PUPS/lib/pups-inbox"`): `pups-core` (new, phase 0), `pups-inbox`, `pups-ui` (stylesheet baseline), and from `lib/`, `socialspec` (parsers, `profileCard`) and `postviewer` (Markdown renderer for the preview).

## Phase 0: Groundwork ✓ (Dec 18, 2026)

**`PUPS/lib/pups-core`**, extracted from pups-cloudflare and pups-bunny, which both use it now:

- `crypto.ts`: tokens, hashes, signed values, constant-time comparison, password hashes. The two copies differed only in portability, and the portable one is kept;
- `passkeys.ts`: the ceremonies, for any number of users, with a `ChallengeStore` that each server implements. pups-cloudflare stores random challenges in its Durable Object; pups-bunny signs them and remembers used nonces. Masthead can do either;
- `filetypes.ts`: the allowlist (the copies were identical), plus `dataHeaders()`, the headers that keep uploads data;
- `http.ts`: `HttpError`, `json`, `methodNotAllowed`, `readLimited`.

Not extracted, contrary to the first plan: the **SSRF-safe fetch** and the **rate limiter**. The fetch differs per runtime: Workers use the `global_fetch_strictly_public` flag, and Bunny checks hosts with DNS over HTTPS. The rate limiter is SQL in each server's store. Masthead runs on Workers and gets both from the flag and its own Durable Object.

New tests: passkey round-trips with a software authenticator (`test/authenticator.ts`) for both kinds of challenge store. Before this, no test ran a real ceremony.

**`pups-inbox`: delivery is pluggable.** `Receiver.delivery` (`deliver(mention)`, `withdraw(id)`) gets the verified mentions, replies and shares; the default, `inboxDelivery(r)`, writes the inbox as before. `Receiver.ownsFeed(feed)` lets a server count feeds on other hosts as the owner's, so Masthead can accept replies to the feeds its `host-meta.json` lists. Comments still always go into the inbox. Masthead still has to pass an `InboxStore`, which it would never use; phase 5 makes it optional.

**Result:** pups-core 20 tests, pups-inbox 58 (4 new), pups-cloudflare 247, pups-bunny 288, id-server 38, all passing, typechecks clean. Both servers build (`wrangler deploy --dry-run`, `npm run build`).

## Phase 1: Skeleton ✓ (Dec 18, 2026)

In `masthead/`: `src/index.ts` (the two hosts), `env.ts`, `site.ts` (the Durable Object), `files.ts`, `hostmeta.ts`, `auth.ts`, `editor.ts`, `pages.ts`, `http.ts`, and `public/assets/` (stylesheet, passkey script).

- **`wrangler.jsonc`:** R2 `FILES`, the `Site` Durable Object with SQLite, `global_fetch_strictly_public`, static assets, and the routes as a commented example to fill in.
- **The website's domain:** the four files from R2 with `dataHeaders()`, CORS, ETags, `304`, `HEAD`, ranges, `OPTIONS`; `405` for other methods; `403` for service-worker requests. While R2 has no copy of a file, and for every other path, the request goes to the origin unchanged, without HSTS or other headers added.
- **The Masthead host:** `/images/<name>` (only `.png`, `.jpg`, `.webp`), the editor, HSTS, HTTPS only.
- **Files:** `writeFile()` writes only if the file is still at the ETag it names, and keeps the version it replaces in `history/<key>/` (50 per file, with who wrote it). `modifyText()` is read-modify-write that tries again on a conflict, after a random, growing wait. **Changed from the plan:** writes don't go through the Durable Object; R2's conditional writes make them safe, and a test with 8 concurrent changes of `host-meta.json` loses none.
- **`host-meta.json`:** `updateHostMeta()` keeps everything it doesn't touch and refuses to change a file that isn't a valid JRD (`409`). A missing file starts as `{"links": []}`; the mention link comes with the endpoint in phase 5.
- **People, so far:** members with a permission list (`ROLES.admin`, `ROLES.editor`), passkeys only (no passwords), `__Host-` session cookie for 30 days, rate-limited failures. Forms check `Origin`. `/setup` with `BOOTSTRAP_SECRET` makes the first admin, once. `/recover` with `RECOVERY_SECRET`: choose an admin, register a new passkey, which replaces theirs and ends their sessions; each secret value works once. The passkeys belong to the site's domain when the Masthead host is under it (`rpId`), and every ceremony is checked against the Masthead origin.
- **Overview and import:** `/` shows the state of the four files: Masthead's copy, or what the website serves, or why it can't be imported (missing, an HTML page, a redirect, invalid `host-meta.json`, over 1 MB, not UTF-8). `/import` (permission `settings`) takes over what the website serves.
- **pups-core:** `registrationOptions` takes a stable user id; `verifyAssertion` is generic over the passkey type; the software authenticator is exported as `pups-core/testing`.

**Tests:** 26, all passing (serving, `host-meta.json` and history, setup, sign-in and out, recovery, overview and import), with real passkey ceremonies. Storage is reset after each test (`test/setup.ts`).

**To check on a real deployment:** that a subrequest from the Masthead host to the site's domain reaches the origin (Masthead would pass it on anyway while R2 has no copy, so the import works either way); passkeys with the site's domain as `rpId` in the main browsers. The overview fetches the origin for every file Masthead has no copy of, on every view; that is fine for four files, but could be cached later.

## Phase 2: Profile editor ✓ (Dec 18, 2026)

In `masthead/`: `src/editor/` (one module per page, and `common.ts` with the session check), `about.ts`, `profile.ts`, `vcard.ts`, `xml.ts`, `opml.ts`, `links.ts`, `fetching.ts`, `discover.ts`, `checks.ts`, and `client/masthead.ts`.

- **Profile:** the Site Profiles site properties, with checks: the profile type is one of the five, the theme color is a hex color, the language a BCP 47 tag, all one line. Only the fields the member changed are written (the page sends what it showed), so concurrent edits of different fields both survive. `about.md`: the Markdown is edited, the front matter is kept verbatim; a live preview with postviewer's `renderMarkdown`.
- **Contact:** a form for name, organization, email addresses, phone numbers, web addresses and one address. **Changed from the plan:** an own lossless vCard model instead of socialspec's parser, which drops properties. Unchanged lines stay byte for byte, with their groups and parameters (Apple's `item1.EMAIL` and `X-ABLabel`); a new line takes the place of the one it replaces; a 3.0 file stays 3.0; a new card is `KIND:org`.
- **Blog roll:** list (in folders too), add by the address of a feed or a website (the first feed the page links to, its title), remove, up and down. **Changed from the plan:** an own lossless XML parser, since socialspec's OPML parser needs `DOMParser`: everything Masthead doesn't change is written back exactly, and `dateModified` is updated.
- **Feeds:** add by feed URL, or by website URL (the first feed link, whatever its format). Type and title from the feed; access from a `401` with `WWW-Authenticate: Bearer identity=…` (Restricted Feeds); posting from `_submissions` (Feed Submissions); layout and orientation from `_cards` (Card Feeds). Warnings: redirects, plain HTTP, missing CORS, a `_mentions` endpoint other than Masthead's, link properties that disagree with the feed. Titles in several languages. Edit keeps the link properties Masthead doesn't know. Order by drag and drop (`action=order` with every URL; refused if the list changed meanwhile) or up and down; only the positions of feed links change.
- **Pages:** only Markdown: asked for with `Accept: text/markdown`, the answer must be `text/markdown`, or `text/plain` at a `.md` address. HTML is refused with an explanation. The first heading is suggested as the title. Hidden and home page (only one: setting it removes it elsewhere). A former `webpup-pages` link is renamed on the first change.
- **Links** (added to Site Profiles during phase 2): `/links` edits web links and profile links as one list, with labels in several languages, order, edit and remove. Profile links are stored as `https://<domain>/` (IDNs in ASCII form); duplicates, the site's own domain, and its own feeds and pages are refused. The preview shows the first 20 `http(s)` links below the summary. Not fetched or checked: a link is the site's word.
- **Daily check:** the Durable Object's alarm, started by the overview, checks every feed and page once a day, four at a time, into the `link_checks` table. **Check now** on the Feeds and Pages pages; adding or editing a link checks it at once.
- **History:** `/history` lists the versions of the four files with who wrote them, `/history/version` shows one, and restore writes it as a new version (the replaced one goes into the history). Restore needs the permission of the file; for `host-meta.json`, `settings`. A `host-meta.json` that can't be parsed leads every page that needs it to the History page.
- **Preview:** **changed from the plan:** Masthead's own, server-rendered, since socialspec's `profileCard` lacks the Site Profiles properties. It reads the stored files; `about.md` is rendered in the browser with postviewer. Feeds with `access` are marked as not shown to visitors. Only `http(s)` URLs become links, anywhere in the editor.
- **Client:** `client/masthead.ts`, bundled by esbuild into `public/assets/masthead.js` (`npm run build`, run by wrangler before deploy and dev): the passkey ceremonies, the Markdown preview, drag and drop.

**Tests:** 67, all passing: 20 unit tests (XML, OPML, vCard, links, profile, feed and page detection) and 21 for the editor pages (links, field-level profile writes, front matter kept, conflicts in `about.md` and `contact.vcf`, feed discovery with prefilled hints, disagreement warnings, unknown link properties kept, order only changes the order, Markdown accepted and HTML refused, blog roll, restore as a new version, key checks, broken `host-meta.json`, preview escaping, the alarm), plus phase 1's 26.

**Open:** the alarm starts when someone opens the overview; it could also start on deploy. Drag and drop has no keyboard equivalent besides Up and Down. The contact form has one address.

## Phase 3: Images ✓ (Dec 18, 2026)

In `masthead/`: `src/imageinfo.ts`, `src/images.ts`, `src/editor/images.ts`, `client/crop-math.ts`, `client/cropper.ts`.

- **Cropper**, without dependencies, following Downread's:
  - `client/crop-math.ts` is Downread's `image-crop.ts` (`centerCrop`, `moveCrop`, `resizeCrop`, `croppedImageType`, `square`), unchanged; the canvas part (`croppedImages`) moved into `cropper.ts`, so the math can be tested in the Workers runtime. Downread's tests came along (`test/crop.test.ts`), plus one for 5:1;
  - `ImageCropDialog.tsx` rebuilt without React in a `<dialog>`: the image with a frame of the target's aspect ratio, moved by dragging and resized by its corners (pointer events, so touch works too); arrow keys move it (Shift: bigger steps), + and − resize it;
  - avatar: 1:1 with a round mask; banner: 5:1, with the current avatar laid over its lower left;
  - output 800 × 800 or 2500 × 500, JPEG for photos and PNG otherwise.
- **Upload:** one `multipart/form-data` POST to `/images` with the cropped image, the original and the crop region. The original goes to `originals/<slot>-<random>.<ext>`, the cropped image to `images/<slot>-<random>.<jpg or png>`, with the original's key and the crop region in its metadata. Then the property is set, then the old image (and its original, if replaced) is deleted. If the property can't be set, the new files are deleted and the old ones stay.
- **Server checks** from the file headers, never trusting the browser: PNG, JPEG or WebP for the original (at most 20 MB, 12,000 px a side), PNG or JPEG for the cropped image (at most 5 MB), its aspect ratio (2 % tolerance), at least Site Profiles' 400 × 400 or 2500 × 500, a crop region inside the original with the right ratio and at least 400 (avatar) or 800 (banner) pixels wide, so that nothing is scaled up into a blur. The browser refuses too-small images before it uploads, and the cropper warns while a banner's part is narrower than 2500 pixels.
- **Change the crop** fetches the original from `/image-original?slot=…` (members only) and opens the cropper at the stored region; the upload then has no original, and the stored one is kept.
- **Remove** deletes the property, then the image and its original. An image elsewhere (e.g. imported with `host-meta.json`) is never deleted, only replaced.
- **Serving:** images get new names, so they are served with `Cache-Control: public, max-age=31536000, immutable`. The editor's CSP allows `blob:` images for the cropper.

**Tests:** 82, all passing; new: header parsing of PNG, JPEG and WebP (VP8, VP8L, VP8X) and broken headers; upload, serving and the original; ten kinds of refused uploads with nothing stored; replacing (a new crop keeps the original, a new original replaces both), and nothing deleted when the property can't change; remove; external images left alone; Downread's crop tests.

**Open:** restoring an earlier `host-meta.json` can bring back an image URL whose file is deleted; the History page could warn, or deleted images could be kept for a while. The cropper is untested in real browsers so far.

## Phase 4: People ✓ (Dec 18, 2026)

In `masthead/`: `src/site.ts` (members, sign-in methods, invitations, audit log), `src/auth.ts` (confirmations), `src/editor/people.ts`, `src/editor/account.ts`.

- **Members** with a permission list; *Admin* and *Editor* are presets, and any other list shows as its permissions. Every editor route checks its permission (as since phase 1), and the navigation shows only the pages a member may use. Every member sees the People page; only members with `people` change it. A role change applies at once, since sessions read the member on every request.
- **Sign-in methods** are rows of `sign_ins (provider, subject, member, data)`. A passkey is (`passkey`, credential id), with its key and counter as data. An existing `passkeys` table is moved over on start. Phase 7 adds providers without a migration.
- **Invitations:** a 32-byte token in a link `/invite?t=…`, shown once to the admin; only its hash is stored. It works once, for 7 days, and can be revoked. The invitee makes a passkey there and is signed in. The same link for an existing member is a **passkey link**: it adds a passkey for someone who lost theirs, without removing them.
- **Confirmations:** a button `data-passkey-confirm` fetches options from `/confirm-options` (the member's own passkeys, challenges kept apart from sign-in's) and sends the assertion with the form. Needed for: invitations and passkey links, role changes, removing a member, adding or removing one's own passkey (so that a stolen session can't add its own). Revoking a link and ending one's other sessions only take access away and need none. `confirmed()` is ready for settings and mentions.
- **Protections:** a change that would leave no member with `people` is refused, checked inside the Durable Object, so two admins demoting each other at once can't both succeed. Removing a member deletes their sessions, sign-in methods and passkey links. Nobody can remove their only passkey.
- **Account page** (`/account`, the name in the header): name, passkeys (made, last used; add, remove), and "Sign out everywhere else".
- **Audit log:** member (with the name at the time, so it stays readable after removal), time, action and object, kept for a year. Masthead logs every file write (`changed`, `restored`, `imported`), and also setup, recovery, invitations, joining, role changes, removals, passkeys and renames. It is shown under "Activity" on the History page, 100 entries at a time.

**Tests:** 96, all passing. The 14 new ones cover:
- permissions per route, and the navigation;
- an invitation works once, also with two pages open;
- links expire after 7 days and can be revoked;
- passkey links;
- role changes apply at once;
- changes without a confirmation are refused, as are a sign-in challenge, another member's passkey, and a confirmation used twice;
- adding or removing a passkey needs a confirmation, and the only passkey can't be removed;
- the last admin is kept;
- removal ends sessions and passkeys, also when members remove themselves;
- renaming, ending other sessions, and the audit log.

**Open:** the confirm button is untested in real browsers so far.

## Phase 5: Mentions ✓ (Dec 18, 2026)

Mentions take two paths (CONCEPT, "Mentions and forwarding"): relayed unchecked to Big Wide accounts, verified first for email and webhooks. Phase 5 built the endpoint, the rules and the verified path. The relay needs `via` in the receivers, so it comes in phase 6.

**pups-inbox: the inbox is optional.**
- `InboxContext.inbox` and `key` are optional. Without an inbox:
  - the comment endpoints answer as if comments were off;
  - the inbox actions and the dismiss page answer `404`;
  - processing a mention throws unless the receiver has a `delivery`.
- `webmentionParams` (now also returning `via`, unchecked) and `enqueue` are exported, so a server can apply its own checks before queueing.
- pups-cloudflare and pups-bunny pass unchanged. id-server needed one non-null assertion (`r.inbox!`) where it reads its inbox directly, a type-only change.
- Tests: pups-inbox 61, pups-cloudflare 247, pups-bunny 288, id-server 38, all passing. The new ones cover a receiver without an inbox, and `via` from form and JSON bodies.

**Masthead** (`src/mentions.ts`, `src/mentionstore.ts`, `src/mail.ts`, `src/editor/mentions.ts`)

- **Endpoint** `POST /mention`:
  - pups-inbox's cheap checks of `source` and `target`;
  - the target must be `https://<site>/` or a feed item;
  - `400` for a request with `via`, then `202`.
- **The mention link:** the Mentions page writes `https://bigwide.net/ns/mention` → `/mention` into `host-meta.json` ("Receive mentions"), replaces another endpoint on request, and removes it again ("Stop receiving mentions").
- **Recipients and rules** live in the Durable Object.
  - Conditions need only the target: all, by name, responses to posts, responses to posts of one of the site's feeds.
  - A mention goes to the union of the matching rules' recipients.
  - Removing a recipient takes it out of the rules, deletes rules left empty, and cancels what waits for it.
  - Rules are matched again when the mention is verified, so they apply as they are then.
- **Verified path:** a verification job is queued only if a confirmed email address or a webhook matches; otherwise nothing is fetched. The job runs in pups-inbox's receiver, inside the Durable Object.
  - Masthead's delivery hook queues one delivery per recipient, once per mention id.
  - `withdraw` cancels what still waits, and sends webhooks that got the mention a `withdrawn` event.
  - `ownsFeed` answers from the feed links in `host-meta.json`, including archives whose `_archive.updates_url` is a listed feed.
- **Email** through Cloudflare Email Service (`send_email` binding `EMAIL`, sender `MAIL_FROM`), plain text only.
  - An address confirms first: the email's link shows a button, and only pressing it confirms, so mail scanners that open links don't. The link works once, for 7 days, and can be sent again.
  - The mail says who wrote (name and account), the kind, the title, an excerpt of 280 characters, and the link.
  - Without the binding, the page says email isn't set up.
- **Webhook:** a JSON `POST` with `event` (`mention` or `withdrawn`), `kind`, `id`, `site`, `source`, `target`, `url`, `author`, `account`, `title` and `excerpt`.
  - Presets for Slack (`text`) and Discord (`content`, with no pings).
  - Only `https` URLs are accepted. The URL is the hook's key, so the page shows only its host.
  - "Send a test" posts a sample at once.
- **Queue and retries** in the alarm, which now also runs the daily link check when it is due. It comes back at the next due time.
  - Network errors, `429` and `5xx` are retried after 1, 5, 15, 60, 180, 360 and 720 minutes (about 22 hours).
  - Other answers fail at once, and so does the end of the retries; both mark the recipient as failing in the editor until a delivery succeeds.
- **Log:** 30 days of source, target, kind, result and each recipient's delivery status. The content is dropped once a message is sent.
- **Limits:** 30 an hour per source host (Masthead); 5 waiting per host and 100 waiting in all (pups-inbox's queue). Above them, `429` with `Retry-After`.
- **Confirmations:** every change on the Mentions page asks for the passkey (phase 4). Recipients and rules are also logged in the activity.

**Tests:** 112 in Masthead, all passing. The 16 new ones cover:
- the cheap checks, and `via` refused;
- rule matching and deduplication;
- no fetch when no confirmed email address or webhook matches;
- a mention by name, and a reply to a listed feed on another host, reaching email and webhook once, also when the webmention is repeated;
- a reply to a feed that isn't the site's reaching nobody;
- `withdrawn` for webhooks;
- retries and their end, and no retry after a `404`;
- the Slack and Discord formats;
- the three limits answering `429`;
- the Mentions page: the endpoint link, recipients, rules, the email confirmation, and a confirmation for every change.

**Open:**
- Emails have no unsubscribe link yet: an address stops getting mail only when a member removes it.
- A mention withdrawn and later verified again isn't sent again.
- Rules can't be edited or reordered; remove one and add another.
- The real Email Service is untested; the tests replace the transport.

## Phase 6: Forwarded mentions ✓ (Dec 18, 2026; pups-php and Downread open)

**RFCs**
- **The Mentions RFC** has a section "Forwarded mentions" with these parts:
  - the request with `via`;
  - allowed senders;
  - receiving: a synchronous `403 sender_not_allowed`, verification as `via`'s receiver would do it, delivery with `via`, and one hop only;
  - forwarding: answers, the probe and limits.

  It also has conformance rules for receivers and forwarders, a paragraph in the security considerations, and a summary line. The open question "Mentions of groups" points to the new section.
- **PUPS** lists `/pups/private/mention-senders.json` among the well-known paths. "Built-in receiver" has a bullet for it: a missing file is an empty list, and every `PUT` is checked (an array of at most 100 distinct lowercase host names without ports, else `400`).
- **PUPS Inbox:** `_inbox.via`, and how readers show it.

**Receivers**
- **pups-inbox:**
  - `Receiver.senders?()`. Without it, `via` gets `400`; a host not in the list gets `403 sender_not_allowed` before anything is queued.
  - `via` must be `https://<host>/`, and a target without a fragment must be `via`.
  - Jobs and mention ids include `via`, so the same mention forwarded and sent directly are two items.
  - Verification runs as `via`'s owner: its handle, its host, and the feeds its `host-meta.json` lists, including their archives. Share counts are left alone.
  - Items carry `_inbox.via` and "…, via acme.example.org."
  - `isSenderHost` is exported.
- **pups-ui, pups-cloudflare, pups-bunny:**
  - the file is declared while mentions are on, with the consent text "the sites that may forward mentions to you";
  - every `PUT` to it is checked;
  - the receiver reads it;
  - a new owner page *Mentions → Allowed senders* (`/pups/mention-settings`) adds and removes sites, accepts pasted URLs, and refuses the own domain.
- **id-server:** the list per id, in the user's Durable Object, kept when the id is renamed, and `GET`/`PUT /users/<userId>/mention-senders` in the API.
- **Not done:**
  - **pups-php:** another session was editing its receiver at the time.
  - **Downread:** it is outside this repository.
  - The `dist/` bundles of pups-cloudflare and pups-bunny weren't rebuilt.

**Masthead** (`src/relay.ts`, additions to `src/mentionstore.ts`, `src/mentions.ts`, `src/editor/mentions.ts`)
- **Big Wide accounts** are a third kind of recipient, added by domain (`@alice.example.net` or a URL work too; IDNs become ASCII).
- **Relay:** for every webmention whose rules match a confirmed account, one delivery per account, with the same `source` and `target` and `via=https://<site host>/`, also when the same webmention comes again. The source is never fetched. The endpoint comes from the account's `host-meta.json`, is remembered for a day, and is looked up again after any failure.
- **Answers:**
  - `2xx` is done.
  - Network errors, `429` and `5xx` are retried with the schedule of phase 5.
  - `403 sender_not_allowed` marks the account *not confirmed*, cancels what waits for it, and is logged in the activity.
  - Anything else fails, and the account is flagged.
- **Probe:** `/probe/<random>` serves an empty JSON Feed for 10 minutes. Adding an account discovers its endpoint and sends the probe. The page explains each failure (no endpoint; not in the list yet, with what to ask the owner; no support; unreachable) and offers "Add anyway", which adds the account as *not confirmed*. "Test again" probes at once.
- **Daily repeat:** the daily check probes unconfirmed accounts; relaying resumes when the probe succeeds.

**Tests:**
- pups-inbox: 69, including 8 new ones:
  - `403` at once with nothing queued, and `400` without a list;
  - malformed `via` or target;
  - verification and delivery with `via`, and removal after an edit;
  - a forged `via` dropped;
  - replies to feeds listed in `via`'s `host-meta.json`;
  - a probe leaves the inbox alone;
  - forwarded and direct mentions kept apart.
- Masthead: 121, including 9 new ones:
  - relaying without fetching the source, also again;
  - stopping after `403`, and resuming after the daily probe;
  - retries with a new endpoint lookup;
  - the probe URL and its expiry;
  - adding an account with each failure message and the override;
  - refused inputs;
  - end to end: a mention, its edit and its delete reach the recipient's inbox, and a forged mention doesn't;
  - a receiver without the site in its list refuses at once.
- Elsewhere:

| Package | Tests | New |
| --- | --- | --- |
| pups-ui | 32 | 4 |
| pups-cloudflare | 251 | 4 |
| pups-bunny | 292 | 4 |
| id-server | 44 | 5 |

**Different from the plan:**
- The end-to-end test runs Masthead against pups-inbox's receiver, the code pups-cloudflare runs, with storage in memory, inside Masthead's vitest run. pups-cloudflare's own Worker needs its own bindings and can't run in Masthead's test pool.
- The limit of 5 waiting webmentions per source host applies to the verified path only. Relays are limited by the 30 an hour per source host.

## Phase 7: SSO ✓ (Dec 19, 2026)

Sign-in with Cloudflare Access (`src/access.ts`), as planned: confirmations stay with passkeys, and no member is made automatically.

- **The JWT** in `Cf-Access-Jwt-Assertion` is checked against:
  - the team's keys from `https://<team>/cdn-cgi/access/certs`, RS256 only. They are cached per isolate for an hour; an unknown key id fetches them again, at most once a minute;
  - the issuer `https://<team>` and the `aud` of the application;
  - `exp` and `nbf`, with a minute of leeway;
  - an email, so service tokens can't sign in.
- **Settings:** `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, environment variables rather than a page, so that a stolen session can't point Masthead at another team. Set both or neither. The README lists the paths that need a Bypass application: `/images/*`, `/mention`, `/probe/*`, `/confirm-email` and `/assets/*`.
- **Addresses are sign-in methods:** rows (`access`, email) in `sign_ins`, as planned in phase 4, so there is no migration. An address belongs to one member.
  - Admins add a member by address on the People page, without a link, or add and remove addresses on a member's page.
  - Members link the address the current request passed Access with, from their account page. They can't link any other address.
  - Every one of these changes needs a confirmation and is in the audit log.
- **Sign-in:** `/login` signs a member in at once when the request passed Access with their address. After signing out (`/login?signed-out`), a button "Continue as …" does it instead, so that signing out doesn't loop. An unknown address gets a message to ask an admin. Passkey sign-in stays on the page.
- **Sessions** remember how they started (a new `method` column). Removing an address ends the sessions it started. The only way a member signs in can't be removed: neither the last passkey nor the last address.
- **The first passkey:** for a member without one, `/confirm-options` returns `{ create }`, and the confirm button makes the passkey as the confirmation. This works only while the request itself carries a valid Access JWT for that member, so a session cookie alone can't add a passkey. On the account page, "Make a passkey" does it in one step.

**Tests:** 135, all passing. The 14 new ones (`test/access.test.ts`) cover:
- tokens that are forged, for another application or team, expired, early, without an email, or with the alg `HS256` or `none`;
- the key cache and key rotation;
- the settings;
- sign-in, also after signing out, for unknown addresses, and without Access configured;
- duplicate and invalid addresses;
- the first passkey, refused without Access and only once;
- linking from the account page;
- removing an address ends its sessions, but not the last way to sign in.

**Later, not planned here:** OIDC, and sign-in with your own domain through PUPS.

## Phase 8: Release

- **`masthead/README.md`:** deploy with Wrangler and with the Deploy button, routes and custom domain, setup, the proxy recipe for sites that aren't on Cloudflare, and the configuration.
- **bigwide.net:** a page for organizations and publications in `site/content`, and Masthead in the software list.
- **Site Profiles:** mention Masthead under "Who writes the file".
- **Optionally:** add Masthead to `setup/deploy-all.sh`.

## Risks

| Risk | Mitigation |
| --- | --- |
| Most CMSs can't serve Markdown, so few pages can be registered | The page check explains the reason. A bigwide.net page lists CMSs and plugins that serve Markdown |
| Feeds on other hosts declare their own `_mentions`, so replies never reach Masthead | The feed check shows the snippet, and replies republished by Feed Submissions servers arrive anyway |
| Recipients don't update their servers, so forwarding to Big Wide accounts stays rare | Email and webhooks work from phase 5. Big Wide recipients can be added unconfirmed |
| Unchecked relaying amplifies junk webmentions to every recipient | Limits per source host and in total; the recipients' receivers drop what doesn't verify and have their own limits |
| The `pups-core` extraction breaks pups-cloudflare | It is done in phase 0, before anything depends on it, and pups-cloudflare's test suite has to pass |
| Taking over the routes breaks an existing `host-meta.json` | Origin passthrough until the first write, and the import on the welcome page |

## Open points

- **The name of the host** in the docs: `masthead.<domain>` is the example. Any subdomain works.
- **Webhook payload:** is a Masthead format plus Slack and Discord presets enough, or are signed webhooks needed (an HMAC header)?
