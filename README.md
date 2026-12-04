# Game Bible

A private, git-backed design bible for games. Your design shows as a status-coloured mind map you can
drill into, and each node has a doc with history, comments and links. Every **Save** is a git commit, so
the whole bible is versioned in a GitHub repo you own.

**[Try the demo →](https://aaronhedquist.github.io/game-bible-app/)** It's a sample bible for an
invented game, and edits stay in your browser.

![The map: each branch shows how much of it is settled, coloured by status](docs/screenshots/map.png)

**Features**

- **Map and Outline views.** Colour shows what's decided, open, in conflict or unexplored.
- **Docs in Markdown.** Each doc has images, audio, video and YouTube/Spotify/SoundCloud embeds, and a
  history of every change with diffs.
- **Pillars, a glossary and decisions.** Pillars that docs say they serve; a glossary whose terms link
  themselves wherever they're used; a decision log.
- **Catalogs and playtest findings.** Catalogs with your own fields (enemies, items, letters…), and
  playtest findings linked to the parts of the design they bear on.
- **Reference boards.** A zoomable canvas of images, clips and audio, each with a caption.
- **Links between docs.** When a linked doc changes status, the doc that depends on it is flagged as
  needing review.
- **Comments and assignees**, a **Changes** page showing what's new since your last visit, and
  **scopes and priorities**.
- **Your own statuses, node types, scopes and priorities**, edited per bible.
- **Several bibles in one site**, one per game.

| | |
| --- | --- |
| ![A decision in conflict, with its status, scope, priority and pillars](docs/screenshots/doc.png) | ![The outline beside a catalog of lenses](docs/screenshots/outline-catalog.png) |
| **Docs.** Every node has a doc with status, scope, priority, the pillars it serves, links and comments. | **Outline and catalogs.** The same tree as a list you can drag to rearrange, and catalogs with your own fields. |
| ![A reference board with captioned images](docs/screenshots/board.png) | ![The Open page: everything still unresolved, by status or priority](docs/screenshots/open.png) |
| **Reference boards.** A zoomable canvas of images, clips and audio, with captions. | **What's open.** Everything unresolved or needing review, filtered and sorted. |

The site runs on free plans of Cloudflare and GitHub. Access is limited to the people you list, and
everyone who edits signs in with GitHub, so every change has a name on it.

---

## How it fits together

There are two repos:

- **This repo, the app.** You deploy it to Cloudflare once and update it now and then.
- **Your content repo.** A private GitHub repo that holds your bibles as plain files. The site reads and
  writes it live, so content changes never need a deploy.

```
Browser ──> Cloudflare Access ──> Cloudflare Worker (this app) ──> GitHub API ──> your content repo
              (who may visit)      (sign-in, serves the site)                     bibles/<game>/...
                                          └──> R2 bucket (large media, optional)
```

## Installation

Everything is on free plans. Cloudflare may ask for a payment method when you turn on Zero Trust or
R2, even on the free tier.

**You need:**

- A GitHub account.
- A Cloudflare account, with a domain on it. Adding a domain to Cloudflare is free: in the Cloudflare
  dashboard, choose **Add a domain** (not *Transfer*). Cloudflare shows you two nameservers to set
  at your registrar, such as Namecheap. Wait until Cloudflare shows the domain as active.
- [Node.js](https://nodejs.org) 18 or newer, and git.

Throughout this guide, `bible.example.com` stands for the address you choose for the site, and
`you/my-game-bibles` for your content repo. Replace them with your own.

### Quick setup (about 5 minutes)

1. On GitHub, create a **private** repository for your bibles, for example `my-game-bibles`, and tick
   **Add a README file**.
2. Get the app and run the setup script:

   ```sh
   git clone https://github.com/aaronhedquist/game-bible-app.git
   cd game-bible-app/worker
   npm install
   npm run setup
   ```

The script asks for the site's address, your content repo and who may get in. Then it does the rest,
stopping for a click where it needs one:

- **GitHub App:** opens GitHub with every setting filled in. You click **Create GitHub App**, then
  install it on your content repo. The script waits until it can see the repo.
- **Cloudflare Access:** asks for a Cloudflare API token, and lists the two permissions to give it.
  It then creates your Zero Trust team if you don't have one, turns on email-code login, and creates
  the Access application with your list of people. The token isn't kept afterwards.
- **The site:** signs you in to Cloudflare in the browser, creates the R2 bucket, fills in
  `worker/wrangler.toml`, builds, deploys and stores the secrets.

If anything stops it, fix what it says and run `npm run setup` again: finished steps are skipped. When
it's done, open your address, and commit `worker/wrangler.toml` so later deploys keep the settings.
To let people edit, invite their GitHub accounts to the content repo (step 4 below).

### Manual setup

The same steps by hand, if you'd rather see each one, or the script can't do one for you.

#### 1. Get the app

```sh
git clone https://github.com/aaronhedquist/game-bible-app.git
cd game-bible-app
cd app && npm install && cd ..
cd worker && npm install && cd ..
```

If you'd like to keep your own changes to the app in GitHub, push this checkout to a repo of your own.
To pull updates later, add this repo as `upstream` (see [Updating](#updating-the-app)).

#### 2. Create your content repo

On GitHub, create a **private** repository, for example `my-game-bibles`. Tick **Add a README file** so
the repo has a `main` branch to commit to. Leave it otherwise empty: the site creates `bibles/<game>/`
when you make your first bible.

#### 3. Create a GitHub App (sign-in and commits)

GitHub → **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field | Value |
| --- | --- |
| GitHub App name | Any unique name, e.g. `My Studio Game Bible` |
| Homepage URL | `https://bible.example.com` |
| Callback URL | `https://bible.example.com/auth/callback` |
| Request user authorization (OAuth) during installation | Unchecked |
| Webhook → Active | **Unchecked** |
| Repository permissions → Contents | **Read and write** |
| Repository permissions → Metadata | Read-only (set automatically) |
| Where can this GitHub App be installed? | **Any account** |

Create it, then on the app's page:

1. Copy the **Client ID**.
2. Click **Generate a new client secret** and copy it. GitHub shows it only once.
3. Click **Install App** in the left menu. Install it on your account, choose **Only select
   repositories**, and pick your content repo.

**Why "Any account":** GitHub only lets the owner sign in to a private app that belongs to a personal
account. Everyone else gets a 404 page. Making the app public doesn't expose anything:

- Tokens from the app only reach repos it's installed on.
- They only work for people who already have access to those repos.
- The site also checks that each person can access your content repo.

#### 4. Give your collaborators access

Content repo → **Settings → Collaborators → Add people**, with **Write** access. People who only need to
read can skip this (see step 8).

#### 5. Create the R2 bucket (large media, optional)

Files up to 10 MB are committed to git. For larger video and audio, create a bucket in the Cloudflare
dashboard: **R2 → Create bucket**, named `game-bible-media`. Leave public access off.

To skip this, delete the `[[r2_buckets]]` block in `worker/wrangler.toml`.

#### 6. Configure and deploy the Worker

Edit `worker/wrangler.toml`:

```toml
routes = [{ pattern = "bible.example.com", custom_domain = true }]   # your site's address

[vars]
REPO_OWNER = "you"               # owner of your content repo
REPO_NAME = "my-game-bibles"     # your content repo
REPO_BRANCH = "main"
```

Then, from the `worker` folder:

```sh
npx wrangler login
npx wrangler secret put GITHUB_CLIENT_ID        # paste the Client ID from step 3
npx wrangler secret put GITHUB_CLIENT_SECRET    # paste the client secret from step 3
npx wrangler secret put SESSION_SECRET          # paste a long random string, e.g. from:
#   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm run deploy                                   # builds the app and deploys it
```

Cloudflare creates the DNS record for your address. The `workers.dev` address is turned off, so the
custom domain is the only way in.

When you paste secrets, paste only the value: no quotes, no `NAME=` prefix. If you update a secret,
`wrangler secret put` takes effect immediately; there's no need to redeploy.

#### 7. Lock it down with Cloudflare Access

Cloudflare dashboard → **Zero Trust**. The first time, pick a team name and the **Free** plan.

1. **Settings → Authentication → Login methods:** add **One-time PIN**, which emails people a code.
   You can also add Google (needs a Google OAuth client) or GitHub. Without one of these, nobody can
   log in.
2. **Access → Applications → Add an application → Self-hosted.**
   - Application domain: `bible.example.com`. Session duration: e.g. 1 month.
   - Add a policy: **Action: Allow**. **Include → Emails**: your address and your collaborators'
     addresses. Or use **Emails ending in** `@yourstudio.com` for a whole domain.
3. Save. In the application's overview, copy the **Application Audience (AUD) Tag**.

Put the values in `worker/wrangler.toml`:

```toml
ACCESS_TEAM_DOMAIN = "your-team.cloudflareaccess.com"   # your team name + .cloudflareaccess.com
ACCESS_AUD = "<the AUD tag>"
```

and run `npm run deploy` again. From then on, the Worker also checks the Access token itself, so any
request that doesn't come through Access is refused.

#### 8. Optional: let people read without GitHub

People who get through Cloudflare Access but don't sign in with GitHub can still read everything: the
map, outline, docs, history and diffs. Editing, saving and commenting still need GitHub sign-in.

This needs step 7 done, and the GitHub App's private key:

1. GitHub App settings → **Private keys → Generate a private key**. A `.pem` file downloads.
2. From `worker`, store it as a secret:
   - macOS or Linux: `npx wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/key.pem`
   - Windows PowerShell:
     `Get-Content path\to\key.pem -Raw | npx wrangler secret put GITHUB_APP_PRIVATE_KEY`
3. Delete the downloaded `.pem` file.

The Worker uses the key to get short-lived, read-only tokens for your content repo. To turn reading
without GitHub off again, run `npx wrangler secret delete GITHUB_APP_PRIVATE_KEY`.

#### 9. Try it

Open `https://bible.example.com`. Access asks for your email, then the site asks you to sign in with
GitHub. Click **New bible**, give it a name, and it creates `bibles/<slug>/` in your content repo with a
standard set of branches. Edit something, click **Save**, and the commit appears in your content repo.

---

## Adding or removing people

- **Add someone who edits:** invite their GitHub account to the content repo with Write access, and
  make sure the Access policy lets in their email. They're added to the bible's members automatically
  on their first visit.
- **Add someone who only reads:** add their email to the Access policy. This needs step 8.
- **Remove someone:** remove them from the content repo and the Access policy.

## Updating the app

Content changes never need a deploy. To get a newer version of the app:

```sh
git pull                        # or, with your own copy: git pull upstream main
cd app && npm install && cd ../worker && npm install
npm run deploy                  # from worker/
```

If you pushed the app to your own repo, add this repo as `upstream` once with
`git remote add upstream https://github.com/aaronhedquist/game-bible-app.git`.

To deploy automatically on every push to your copy of the app, connect it in Cloudflare →
**Workers & Pages → game-bible → Settings → Builds**:

- Root directory: `worker`
- Build command: `npm ci && npm --prefix ../app ci && npm --prefix ../app run build`
- Deploy command: `npx wrangler deploy`

Secrets set with `wrangler secret put` carry over.

## Troubleshooting

| What you see | Likely cause |
| --- | --- |
| Deploy says it can't find the zone or route | Your domain isn't on this Cloudflare account yet, or its nameservers haven't switched over. |
| Collaborators get a **404 on GitHub** when signing in | The GitHub App is set to "Only on this account". Set it to **Any account** (step 3). |
| GitHub says `client_id and/or client_secret incorrect` | Re-copy both into the secrets. If you regenerated the client secret, the old one stops working. |
| An error mentioning `cloudflareaccess.com` or "error code: 1003" | `ACCESS_TEAM_DOMAIN` is wrong. It should be `your-team.cloudflareaccess.com`, with no `https://`. |
| Someone can't get past the Access login screen | No usable login method (step 7.1), or their email isn't in the policy. |
| After GitHub sign-in: "Your GitHub account does not have access to this design bible." | They're not a collaborator on the content repo, or the GitHub App isn't installed on it. |

---

## Demo build

`npm run build:demo` (in `app/`) builds a self-contained demo into `app/dist-demo/`. It uses a sample
bible for an invented game, and keeps saves, history and comments in the visitor's browser, with no
server, GitHub or Cloudflare needed. The output uses relative paths, so any static host can serve it.
`npm run dev:demo` runs the same thing locally.

To host it on Cloudflare, run `npm run deploy:demo` from `worker/`. It serves at
`https://game-bible-demo.<your-subdomain>.workers.dev`, or on your own domain if you set `routes` in
`demo/wrangler.toml`. Either way it's public: anyone with the address can try it. Each visitor's edits
stay in their own browser.

To host it on GitHub Pages instead, turn on Pages once (repo **Settings → Pages → Source: GitHub
Actions**). The workflow in `.github/workflows/demo-pages.yml` then builds and publishes the demo on
every push that changes `app/`. You can also run it by hand from the **Actions** tab.

## Running it locally

The app's dev server reads and writes a content repo on your disk and commits with your local git. You
can try everything without Cloudflare, then push to share.

```sh
git clone https://github.com/you/my-game-bibles.git ../my-game-bibles
cd app
BIBLE_REPO=../../my-game-bibles npm run dev      # http://localhost:5173
```

In PowerShell, first run `$env:BIBLE_REPO="..\..\my-game-bibles"`, then `npm run dev`.

`BIBLE_REPO` is relative to `app/`. Without it, the dev server uses this checkout itself as the content
repo. Large media goes to `.local-media/` in the content repo; add that folder to its `.gitignore`.

`npm test` runs the app's tests. `BIBLE_REPO=../../my-game-bibles npm test` also checks that every node
in your bibles parses, and that every parent, link and pillar it refers to exists.

## Content format

```
bibles/
  <game>/
    bible.yaml              name, tagline, logo, members, scopes, priorities, statuses, node types (edit with ⚙)
    nodes/<slug>.<id>.md    one file per node: YAML frontmatter + a Markdown doc
    comments/<id>.json      comment threads for a node
    assets/<id>/...         images and small media (≤10 MB) used in that node
```

A node's file name never changes after it's created; renaming a node changes only its `title`. Moving a
node changes only its `parent`, so `git log` on a node file is that node's full history.

```yaml
---
id: sak5ni                 # stable, unique within the bible
title: Dodge timing
type: decision             # a type key from bible.yaml (defaults: branch, decision, system, pillar, term, catalog, entry, evidence, board, character, place, note)
status: open               # a status key from bible.yaml (defaults: built, decided, conflict, open, leaning, unexplored, cut)
parent: tssrfx             # null for a top-level branch
order: 90                  # sort order among siblings
scope: launch              # a scope key from bible.yaml (optional)
priority: high             # a priority key from bible.yaml (optional; docs, catalogs and entries)
pillars: [abc123]          # ids of the pillar nodes this serves
links:                     # depends | affects | supports | contradicts | related
- rel: depends
  to: ak7t8j
items:                     # reference boards only: pieces on the canvas (x, y, w in canvas pixels)
- id: 4kjr8e
  media: https://youtu.be/xxxxxxxxxxx     # a link, or ![alt](assets/<id>/file.webp)
  caption: The tone we want for Act 1
  x: 300
  y: 150
  w: 320
needsReview:               # set by the app when a linked node changes status
- from: s4sm53
  at: 2026-11-28
  by: github-username
  reason: Status changed to decided
statusLog:                 # feeds the Decision log
- status: leaning
  at: 2026-11-28
  by: github-username
  note: Shorter window feels better in playtests
---

Markdown body. [[Another node's title]] links to it. Images: ![alt](assets/<id>/file.webp).
Large media: ![alt](media:<sha256>.mp4).
```

Type-specific fields: `aliases` and `avoid` (glossary terms), `schema` (catalogs), `fields` (catalog
entries), `date` and `session` (playtest findings), `cutReason` (cut nodes).

Editing these files directly, by hand or with a script, is fine: the site reads whatever is on the
content repo's branch.

## Contributing

To change the app, start with [AGENTS.md](AGENTS.md) (commands and rules) and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (how it works). Both are written for people and for AI
coding agents.

## What's in this repo

```
app/        React + TypeScript front end (Vite); localBackend.ts is the dev-server backend
worker/     Cloudflare Worker: serves the app, GitHub sign-in, GitHub API proxy, Access checks, R2 media
```

## License

[MIT](LICENSE). Your bibles are your own: the license covers this app's code, not the content you write with it.
