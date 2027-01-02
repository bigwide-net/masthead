# Masthead: Concept

Dec 18, 2026 · Status: phase 1 implemented, see [PLAN.md](PLAN.md)

## Summary

Masthead gives an organization or a publication a Big Wide profile on its existing website, without changing the website. In print, the masthead is where a publication names itself and the people behind it. That is the job here: an organization is not a person, so several people edit its profile.

Masthead is a Cloudflare Worker. It takes over four files under `/.well-known/` on the organization's domain and serves them from its own R2 bucket. Everything else is on a subdomain: the editor, the profile images and the mention endpoint.

It manages:

- **`host-meta.json`** ([Site Profiles](../RFCs/Identity-and-Access/Site-Profiles.md)): profile type, name, title, summary, theme color, language, avatar, banner, and **the links to the site's feeds and pages**;
- **`about.md`**, **`contact.vcf`** and **`following.opml`** (the blog roll), the SocialSpec files;
- **profile images**, cropped in the editor;
- **a mention endpoint** ([Mentions](../RFCs/Interactions/Mentions.md)) that forwards mentions of the domain to Big Wide accounts, email addresses and webhooks.

**Out of scope:** writing feeds or pages. The organization publishes them with its own CMS, and Masthead registers them. Masthead also has no inbox, no identity service and no API for apps. Its editor is its only client.

Masthead is a system of its own, not a PUPS server, and isn't bound by PUPS. What it writes follows Site Profiles, so readers see the same profile as from any other site.

## Hosts

| Host | Paths | What |
| --- | --- | --- |
| `acme.example.org`, the website, **Workers routes** | `/.well-known/host-meta.json`, `/.well-known/about.md`, `/.well-known/contact.vcf`, `/.well-known/following.opml` | Served from R2. Nothing else on the site is touched. |
| `masthead.acme.example.org`, **custom domain** (any name) | everything else | Editor, images, mention endpoint |

- **Only `host-meta.json` must be on the domain itself** (Site Profiles). Images and the mention endpoint may be anywhere. The SocialSpec files have fixed locations on the domain, so they are the other three routes.
- **The editor gets its own origin.** Scripts on the website (a CMS, comment forms) can't reach it, and it may keep a cookie session.
- **Requirement:** the zone is on Cloudflare and proxied. Without Cloudflare, the website's server reverse-proxies the four paths to the subdomain.
- **Taking over safely.** As long as R2 has no copy of one of the four files, the Worker answers `404`. It can't pass the request on to the origin, because `global_fetch_strictly_public` would send it back to the Worker. The overview offers to import the files the origin serves, as long as the four routes aren't active yet.

```
acme.example.org/.well-known/{host-meta.json,about.md,contact.vcf,following.opml} ─┐
masthead.acme.example.org/*  (editor, /images/…, /mention, /probe/…) ─────────────┤
                                                                                     │
   Worker ── R2: the four files, images (cropped and originals), version history
          └─ Durable Object "Site" (SQLite): members, passkeys, sessions, invitations,
             recipients, rules, mention queue and log, audit log, settings; its alarm
```

## What it stores

| R2 key | Served at | Notes |
| --- | --- | --- |
| `host-meta.json` | `https://acme.example.org/.well-known/host-meta.json` | Written with read-modify-write, conditional on the version read. Unknown links and properties are kept |
| `about.md`, `contact.vcf`, `following.opml` | `https://acme.example.org/.well-known/…` | |
| `images/<name>-<random>.<jpg or png>` | `https://masthead.acme.example.org/images/…` | The cropped image. Each upload gets a new name, and the old one is deleted after the property points to the new one |
| `originals/<id>` | not served | The uploaded original and its crop, so that the crop can be changed later without uploading again |
| `history/<file>/<timestamp>` | not served | The last 50 versions of each file, for undo |

- **File types:** `.md`, `.vcf`, `.opml`, `.jpg`, `.png`, and `.webp` for originals. No SVG, HTML, XML, JSON (except `host-meta.json`), audio or video.
- **Headers:** the type comes from the extension, plus `nosniff`, `Content-Security-Policy: sandbox`, `Access-Control-Allow-Origin: *`, ETags and `Cache-Control: no-cache`. Every request is read from R2, so a change shows at once.
- **Writes are conditional:** every write names the version it replaces, and R2 refuses it if the file has changed since. A change of `host-meta.json` then runs again on the new version, after a short random wait. No change is lost, and nothing needs a lock.
- **The Durable Object** keeps what isn't a file and must be consistent: members, passkeys, sessions, challenges.

## host-meta.json

Masthead writes the site properties of Site Profiles, the feed links, page links and site links (web and profile links), and, from phase 5, the mention link (`https://bigwide.net/ns/mention`) to its endpoint. A file that doesn't exist yet starts as `{"links": []}`. It writes no PUPS link and no `identity-keys`. Anything else in the file is kept.

**Links to other hosts are allowed.** Site Profiles says that "the files it links to may be anywhere", that a feed's `href` may be "on the domain or on another server", and that readers treat linked URLs as untrusted. So a feed on `podcasts.example.net` or a page on `cms.acme.example.org` is fine. Masthead adds no restriction of its own.

### Feeds

- **Adding:** paste a feed URL, or a website URL. For a website, Masthead takes the first feed the page links to (`<link rel="alternate">`), whatever its format; further feeds of the site are added by their URL. Masthead fetches the feed, with SSRF limits, and checks that it is RSS, Atom or JSON Feed. It sets the link's `type` and suggests the feed's title.
- **Link properties** (`access`, `posting`, `posting-via`, `layout`, `orientation`) are a form. Masthead fills them in from the feed (`_cards`, `_submissions`) and warns when the link and the feed disagree.
- **Order** by drag and drop. The first feed is the main feed.
- **CORS check:** a feed without `Access-Control-Allow-Origin` can't be read by readers that run in the browser. Masthead warns.
- **Mentions check:** if the feed declares a `_mentions` endpoint other than Masthead's, replies to its items don't reach Masthead. Masthead shows the snippet to put into the feed.
- **Daily check** by the alarm: feeds that fail to load are flagged in the editor, never removed automatically.

### Pages

Pages are **Markdown only**. The CMS publishes them as Markdown, and Masthead registers them.

- **Adding:** Masthead fetches the URL with `Accept: text/markdown` and accepts it only if the answer is `text/markdown` (or `text/plain` with a `.md` URL). It refuses HTML with an error that explains why: Site Profiles pages are Markdown.
- **CORS** is checked as for feeds, since browser renderers fetch the pages themselves.
- **Titles** in several languages, hidden pages and the home page (Site Profiles' link properties for both). Pages are ordered like feeds.
- **Daily check** as for feeds, including that the page still answers with Markdown.

### Links

Site Profiles' links: **web links** (`https://bigwide.net/ns/web-link`) to other web pages of the organization, such as a shop or a donation page, and **profile links** (`https://bigwide.net/ns/profile-link`) to the profiles of other domains, such as the club that runs a forum. Readers show them below the summary.

- **One list** of both kinds, ordered like feeds.
- **Labels** in several languages (`titles`). A profile link's label is shown in front of the domain, e.g. "Run by".
- **Normalized:** a web link is an absolute `http(s)` URL; a profile link is entered as a domain or any URL of it and stored as `https://<domain>/`, with IDNs in ASCII form.
- **Refused:** duplicates, the site's own domain as a profile link, and the site's own feeds and pages, which readers list already.
- **Not fetched:** a link is the site's word; Masthead doesn't check that it exists.

## The editor

The editor is server-rendered HTML in the style of pups-ui, plus one script bundle for the cropper, drag and drop and the Markdown preview. Its Content-Security-Policy allows scripts from its own origin only.

| Page | What |
| --- | --- |
| Profile | Profile type, name, title, summary, theme color, language; `about.md` with a live preview |
| Images | Avatar and banner, cropped (below) |
| Feeds, Pages, Links | As above |
| Blog roll | `following.opml`: add a site by URL, which finds its feed and title; remove; reorder |
| Contact | `contact.vcf` as a form: email, phone, address, links |
| Mentions | Recipients, rules, the log of the last 30 days |
| People | Members, permissions, invitations |
| Backup | Links to backup files on other hosts (Site Profiles, "Moving to another domain"), and a generator for their content; the redirect to a new domain, the former domains and the former addresses of the feeds. Whoever controls these can lead followers away, so this needs `settings` and a passkey |
| History | Every change, with who made it and when. Restore an earlier version |
| Preview | The profile as readers show it, rendered from the stored files |

### Cropping images

As in Downread (`frontend/src/components/ImageCropDialog.tsx` and `frontend/src/utils/image-crop.ts`): the picked image is shown with a crop frame of the target's aspect ratio, which starts as the largest centered part of the image. The frame is moved by dragging and resized by its corners, keeping its aspect ratio.

- **Avatar:** a 1:1 frame with a round preview mask, since most readers show avatars as circles. Output 800 × 800. The chosen part must be at least 400 × 400 (Site Profiles' minimum).
- **Banner:** a 5:1 frame, previewed with the avatar laid over it as the profile card shows it. Output 2500 × 500. A chosen part from 800 pixels wide is allowed and scaled up, but the cropper warns below Site Profiles' minimum of 2500 × 500.
- **In the browser:** the crop is rendered with a canvas, as JPEG for photos and PNG otherwise, which keeps transparency (Downread's `croppedImageType`). The canvas drops metadata such as GPS.
- **Masthead checks** the image's type, size and aspect from its header before storing it.
- **The original is kept** with its crop region, so "Change crop" reopens the cropper without a new upload.

## People

**The site is not a person.** The domain is the organization's identity. People are members who edit it, and every change is logged under the name of the person who made it.

- **Permissions:** `profile` (properties, about, contact, images), `feeds`, `pages`, `blogroll`, `mentions` (recipients and rules), `people`, `settings`. **Roles are presets:** *Admin* has all permissions, *Editor* has `profile`, `feeds`, `pages` and `blogroll`. Permissions are stored as a list, so finer roles need no migration.
- **First admin:** set up with `BOOTSTRAP_SECRET`. **Recovery:** with `RECOVERY_SECRET`. Both work as in pups-cloudflare.
- **Invitations:** an admin creates a link that works once, for 7 days. The invitee registers a passkey with it. The same kind of link for an existing member adds a passkey, for someone who lost theirs.
- **Sessions:** a `__Host-` cookie, `HttpOnly; Secure; SameSite=Lax`, for at most 30 days.
- **Confirmations:** changes to people, settings, recipients and rules, and adding or removing one's own passkeys, need a fresh passkey confirmation. Content edits need only the session, because every content edit can be undone in the history.
- **The last admin** can't be removed. **Removing a member** ends their sessions.
- **Audit log:** who, when, and what, kept for a year.

### SSO later

A member has one or more sign-in methods, each a pair of provider and subject. So adding SSO needs no migration.

1. **Passkey**: from the start.
2. **Cloudflare Access** in front of the editor (phase 7). Masthead checks the `Cf-Access-Jwt-Assertion` JWT and maps its email to a member. This brings Google Workspace, Entra ID, Okta and GitHub sign-in with little code. The public paths (`/images/`, `/mention`, `/probe/`, `/confirm-email`, `/assets/`) stay outside the Access application.
3. **OIDC**, for sites that don't use Access.
4. **Sign in with your domain**: a member logs in through their own PUPS server (PUPS `identify`). The member is then the same domain their forwarded mentions go to.

Confirmations always use a passkey, also for members who sign in with SSO, because SSO providers can't confirm on demand.

## Mentions and forwarding

Masthead receives mentions for the domain at `https://masthead.acme.example.org/mention`, linked from `host-meta.json`. It stores no inbox. Each mention takes one of two paths, depending on who receives it:

- **Big Wide accounts verify for themselves.** Masthead relays the webmention to them unchecked: the same `source` and `target`, plus `via` (see [Forwarded mentions](#forwarded-mentions)). The recipient's receiver fetches the source and checks it, as it would for a mention of its own domain.
- **Email addresses and webhooks can't verify anything.** Masthead verifies the mention itself before it sends anything, so that nobody can use it to send mail or chat messages with any content they like.

Masthead fetches the source only when the mention has an email or webhook recipient.

### The endpoint

Masthead checks synchronously, as the Mentions RFC allows:

- `source` and `target` are absolute `http(s)` URLs, at most 2,048 characters long, and not the same;
- the target is `https://acme.example.org/` (a **mention by name**), or a feed URL with `#id` (a **response to a post**: a reply, share, quote or link);
- the request has no `via`. Masthead never forwards a forwarded mention, so forwarding is one hop.

Otherwise it answers `400`. Then it answers `202`, matches the rules and queues the forwards. A response to a post isn't checked further at this point: only fetching shows whose post it is, and that is the recipient's job, or Masthead's on the email and webhook path.

### Recipients and rules

| Recipient | Example | Path | How |
| --- | --- | --- | --- |
| Big Wide account | `alice.example.net`, `bob.downread.net` | Relayed | A forwarded mention (below) |
| Email | `press@acme.example.org` | Verified first | Cloudflare Email Service: who, what, link. The address confirms first, with a link to a page where a button confirms (so mail scanners don't) |
| Webhook | A Slack, Discord or Matrix incoming webhook | Verified first | JSON `POST` |

- **Rules:** each rule has a condition and recipients. The conditions need no fetch, only the target: all mentions, mentions by name, responses to posts, or responses to posts of feed X (the target's feed URL is X). A mention goes to the recipients of all matching rules, each recipient once. The rules are matched when a mention arrives, to decide whether to verify it, and again once it is verified, to decide who gets it.
- **Relaying** happens on every webmention, including a repeated one for the same source and target. That is how edits and deletes reach the recipients: an author's server sends the webmention again, and the recipient's receiver updates or removes its item.
- **Verifying** uses pups-inbox's receiver, with Masthead's delivery hook. Replies count if their feed is listed in `host-meta.json` (`ownsFeed`), or if a Feed Submissions server republished the item with the account `@acme.example.org`. A verified mention is sent to each email and webhook recipient once; a repeated webmention sends nothing new. When a mention no longer verifies, webhooks get a `withdrawn` event. Emails can't be taken back.
- **Queue:** forwards wait in the Durable Object and go out from its alarm, with retries for about a day on network errors, `429` and `5xx`.
- **Amplification:** relaying turns one webmention into one per recipient, and each recipient fetches the source. Masthead limits webmentions per source host (at most 5 waiting and 30 an hour) and in total (at most 100 waiting), and answers `429` above that. The recipients' receivers have their own limits.
- **Log:** for 30 days, source, target, kind, the path, each recipient's status, and for verified mentions the result. No copy of the content.

### Forwarded mentions

If Masthead simply resent a webmention to Alice, her receiver would reject it: it accepts only targets on its own domain. So the forward carries one more parameter, `via`:

```
POST https://alice.example.net/pups/mention
source=https://bob.example/feed.json%23p17&target=https://acme.example.org/&via=https://acme.example.org/
```

**The recipient keeps a list of allowed senders**: the domains whose forwarded mentions it accepts. On a PUPS server, that list is a private JSON file that the owner's apps `GET` and `PUT`, and the owner pages edit:

```
/pups/private/mention-senders.json
["acme.example.org", "twowaves.example"]
```

The receiver handles a webmention with `via` like this:

1. **`via` is `https://<host>/`, and `<host>` is in the list.** Otherwise it answers `403` with `{"error": "sender_not_allowed"}` at once, before anything is queued. This is a cheap check, done synchronously as the Mentions RFC allows, and it is what Masthead's test relies on.
2. **The target belongs to `via`:** its root URL, or an item of a feed.
3. **It verifies the mention as `via`'s own receiver would:** the source names `@acme.example.org`, or replies to an item of a feed that `https://acme.example.org/.well-known/host-meta.json` lists.
4. **The inbox item** shows "Bob mentioned @acme.example.org", with `via` on the PUPS Inbox item.

No trust in Masthead is needed, which is why it may relay without checking. The recipient fetches the source itself, so a sender can't inject mentions, and the list decides who may forward at all. Forwarding is one hop: Masthead never forwards a mention that arrived with `via`.

When a relayed mention gets `403 sender_not_allowed`, Alice has removed acme.example.org from her list. Masthead marks her as *not confirmed* and stops relaying to her until the probe succeeds again (below).

### Adding a Big Wide recipient

When an admin adds `alice.example.net`, Masthead tests it right away:

1. It fetches `https://alice.example.net/.well-known/host-meta.json` and looks for the mention link. Without one: *"alice.example.net has no mention endpoint, so it can't receive mentions."*
2. It sends a probe: a forwarded mention with `via=https://acme.example.org/`, `target=https://acme.example.org/` and `source=https://masthead.acme.example.org/probe/<random>`. The source is an empty JSON Feed, so verification fails quietly and nothing shows up in Alice's inbox.
3. It reads the answer:
   - `202`: the recipient is added.
   - `403 sender_not_allowed`: *"alice.example.net doesn't accept mentions forwarded by acme.example.org yet. Ask Alice to add acme.example.org to the allowed senders: in PUPS under Settings → Mentions, in Downread under …"*
   - `400` or anything else: *"alice.example.net's server doesn't support forwarded mentions."*

An admin can override a failed test and add the recipient anyway, e.g. before Alice has changed her settings. Such a recipient is marked *not confirmed*. The daily check repeats the probe, and the mark goes away once the probe succeeds. When forwards fail, the recipient is flagged in the editor.
