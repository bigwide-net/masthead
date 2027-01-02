# Masthead

A Big Wide profile for an organization's or a publication's existing website, edited by several people. Masthead serves the domain's `/.well-known/host-meta.json` ([Site Profiles](https://github.com/bigwide-net/RFCs/blob/main/Identity-and-Access/Site-Profiles.md)) and its SocialSpec files (`about.md`, `contact.vcf`, `following.opml`) from its own storage, and leaves the rest of the website alone. The editor, the profile images and the mention endpoint run on a host of their own. See [CONCEPT.md](CONCEPT.md) for the idea and [PLAN.md](PLAN.md) for what is built so far.

> **Beta.** Masthead is in use on Big Wide's own infrastructure, but updates can still bring incompatible changes.

## How it fits in

| Host | What Masthead does there |
| --- | --- |
| Your website, e.g. `acme.example.org` | Answers for exactly four paths (Workers routes): `/.well-known/host-meta.json`, `about.md`, `contact.vcf`, `following.opml`. While Masthead has no copy of one of them, it answers `404`, even if your website has the file. |
| The Masthead host, e.g. `masthead.acme.example.org` | The editor, the profile images (`/images/…`) and the mention endpoint (`/mention`). A custom domain of the Worker. |

Your domain's DNS must be on Cloudflare, with the website proxied, because Workers routes need it.

## Deploy

Masthead uses libraries from the PUPS and lib repositories, which have to sit next to it:

```sh
git clone https://github.com/bigwide-net/PUPS.git
git clone https://github.com/bigwide-net/lib.git
git clone https://github.com/bigwide-net/masthead.git
(cd PUPS/lib/pups-core && npm install) && (cd PUPS/lib/pups-inbox && npm install)
cd masthead
npm install                      # links ../PUPS/lib/pups-core and pups-inbox
cp wrangler.jsonc wrangler.local.jsonc
# in wrangler.local.jsonc: set SITE_HOST and MASTHEAD_HOST, and uncomment and fill in "routes"
npx wrangler r2 bucket create masthead-files    # another name: put it into bucket_name of FILES
npx wrangler secret put BOOTSTRAP_SECRET -c wrangler.local.jsonc   # e.g. from `openssl rand -base64 32`
npx wrangler deploy -c wrangler.local.jsonc
```

Always pass `-c wrangler.local.jsonc`; git ignores the file, so updates never overwrite your settings.

Then open `https://<MASTHEAD_HOST>/setup`, enter the bootstrap secret and your name, and create a passkey. You are the first admin. The overview shows the four files: what your website serves now, and whether Masthead has taken it over. **Import from your website** copies what your website serves, so you can edit it in Masthead. It works only before the four routes on your website's domain are active: if your website already has some of these files, deploy with only the `MASTHEAD_HOST` route first, import, then add the four routes and deploy again.

## The editor

| Page | What it changes |
| --- | --- |
| **Profile** | The site properties of `host-meta.json` (kind of site, name, title, summary, theme color, language), and the text of `about.md` with a live preview. The front matter of `about.md` stays as it is. Only the fields you changed are written, so two people editing different fields don't overwrite each other. |
| **Images** | The avatar (square) and the banner (5:1), cropped in the browser: drag the frame and its corners, or use the arrow keys and + and −. Masthead keeps the original, so you can change the crop later. The avatar's shape (Site Profiles: circle, rounded or as it is) tells readers how to show it. |
| **Feeds** | The feed links. Paste a feed's address, or a website's: Masthead takes the first feed the page links to, whatever its format; add further feeds by their own address. Type, title and the link properties (access, posting, card layout) come prefilled from the feed. Order by drag and drop or Up and Down. |
| **Pages** | Links to Markdown pages your CMS publishes. Masthead asks for `text/markdown` and refuses HTML. Titles in several languages, hidden, home page. |
| **Links** | Web links (a shop, a donation page) and profile links to other domains (e.g. "Run by: club.example.org"), which readers show below the summary. One list, with labels in several languages. |
| **Blog roll** | `following.opml`: add a site by its feed's or website's address, remove, reorder. Outlines and attributes Masthead doesn't know stay. |
| **Contact** | `contact.vcf` as a form. Properties the form doesn't show stay, and so do unchanged lines, exactly. |
| **Mentions** | The site's mention endpoint (`/mention`, linked from `host-meta.json`), recipients (Big Wide accounts, which get each webmention relayed with `via` and verify it themselves, after a test that they accept mentions forwarded by the site; email addresses, which confirm first; webhooks with Slack and Discord formats), rules (all mentions, by name, responses to posts, responses to one feed), and the log of 30 days. Masthead checks each mention before it sends anything to an email address or webhook. Each change asks for your passkey again. |
| **People** | The members and their roles (*Admin*, *Editor*, or a list of permissions). Admins invite people with a link that works once, for 7 days, make passkey links for members who lost theirs, change roles and remove members. Each change asks for the admin's passkey again. |
| **Backup** | Links to backup files on other hosts, which lead readers to a new domain if the site ever loses its own (Site Profiles, "Moving to another domain"), and a generator for their content. Also the redirect to a new domain, the former domains, and the former addresses of the feeds, for a move. Needs the `settings` permission, and each change your passkey. |
| **History** | The last 50 versions of each file, to view and restore. Restoring is a new version, so nothing is lost. Restoring `host-meta.json` needs the `settings` permission. Below: the activity of the last year, who did what. |
| **Preview** | The profile as readers show it, from the files in Masthead. |
| **Your account** (your name in the header) | Your name and passkeys, and signing out your other sessions. |

Masthead checks every feed and page before it links it, and once a day afterwards (or on **Check now**): whether it is still there, whether browsers may read it (CORS), whether it is Markdown, and whether the link properties agree with what the feed says itself. The Feeds and Pages pages show the results. Masthead never writes the feeds or pages themselves.

Files that someone else changed while you edited (`about.md`, `contact.vcf`) are not overwritten: the page keeps your input and asks you to merge.

## Signing in

Members sign in with passkeys: the device's screen lock, a password manager or a security key. There are no passwords. With Cloudflare Access in front of the editor, they can also sign in with your organization's accounts (below). The session lasts 30 days.

Changes to people, recipients and rules, and to one's own sign-in methods, ask for a passkey again, also for members who sign in with Access.

### Single sign-on with Cloudflare Access

Cloudflare Access puts your identity provider (Google Workspace, Microsoft Entra ID, Okta, GitHub, one-time PINs, …) in front of the editor. Masthead checks the JWT that Access adds to every request, and signs in the member with its email address. It never makes a member by itself: an admin adds each address.

1. In Cloudflare Zero Trust, add a **self-hosted application** for `<MASTHEAD_HOST>`, with a policy that allows your people.
2. Add a second self-hosted application for the paths that have to stay public, with a **Bypass** policy for Everyone:
   - `/images/*`: the profile images, linked from `host-meta.json`;
   - `/mention`: the mention endpoint;
   - `/probe/*`: the test feed for Big Wide recipients;
   - `/confirm-email`: where email recipients of mentions confirm their address;
   - `/assets/*`: the stylesheet of that page.
3. Set `ACCESS_TEAM_DOMAIN` (e.g. `acme.cloudflareaccess.com`, under Settings in Zero Trust) and `ACCESS_AUD` (the *Application Audience (AUD) Tag* of the first application) and deploy.
4. On the People page, add members with their address ("Add someone who signs in with Cloudflare Access"), or add an address to an existing member. Members can also link the address they are signed in to Access with on their account page.

A member who signs in with Access only makes a passkey with their first change that needs a confirmation: Access can't confirm on demand. That works only through Access, never with the session cookie alone. Removing an address ends the sessions it started. The files on `SITE_HOST` are not affected: they are served on your website's domain, outside the Access application.

Invitation links still work for people outside your identity provider, as long as Access lets them reach the page; with Access in front of the whole editor, they need an Access account too.

### Lost passkey

An admin who lost their passkeys gets a new one with a recovery secret, which proves control of the Worker:

```sh
npx wrangler secret put RECOVERY_SECRET -c wrangler.local.jsonc
# open https://<MASTHEAD_HOST>/recover, choose the admin, create a passkey
npx wrangler secret delete RECOVERY_SECRET -c wrangler.local.jsonc
```

The new passkey replaces all of the admin's passkeys and ends their sessions. A value of the secret works once.

## Configuration

| Name | Meaning |
| --- | --- |
| `SITE_HOST` | Your website's domain, e.g. `acme.example.org`. |
| `MASTHEAD_HOST` | The editor's host, e.g. `masthead.acme.example.org`. If it is under `SITE_HOST`, passkeys belong to `SITE_HOST` and keep working when you rename the Masthead host. |
| `BOOTSTRAP_SECRET` (secret) | Protects `/setup` until the first admin exists. At least 16 characters. |
| `RECOVERY_SECRET` (secret) | Set only to recover a lost passkey. |
| `MAIL_FROM` | The sender of mention emails, e.g. `masthead@acme.example.org`, on a domain onboarded for Cloudflare Email Sending (`npx wrangler email sending enable acme.example.org`). Needs the `send_email` binding `EMAIL` (commented out in `wrangler.jsonc`). Without both, there are no email recipients. |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` | Optional: sign-in with Cloudflare Access (see above). Set both or neither. |
| `DEV_ALLOW_HTTP` | Local development only. |

## Development

```sh
npm test            # vitest in the Workers runtime; storage is reset after each test
npm run typecheck   # the Worker and the editor's script
npm run build       # bundles client/ into public/assets/masthead.js; deploy and dev run it themselves
```

The editor's script (`client/`: passkeys, the Markdown preview with postviewer from `../lib`, drag and drop, the image cropper) is bundled with esbuild. Every page works without it, except signing in.

Tests sign in with real passkey ceremonies, using the software authenticator of pups-core (`pups-core/testing`).
