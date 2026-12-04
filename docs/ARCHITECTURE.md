# Architecture

How the Game Bible app works, for anyone changing it. For setting it up, see the
[README](../README.md).

## The big picture

The app is a single-page React app that treats a GitHub repo (the **content repo**) as its database.
Every node in a bible is one Markdown file with YAML frontmatter. Reading the bible means reading
those files; saving means making one git commit. There is no other server-side storage.

```
Browser (app/)                       Cloudflare Worker (worker/)             GitHub
┌───────────────────────────┐        ┌──────────────────────────┐            ┌──────────────┐
│ React views               │        │ /auth/*  GitHub sign-in   │            │ content repo │
│   ↕                       │  /gh/* │ /gh/*    API proxy, adds  │  REST /    │  bibles/...  │
│ store.ts (state, drafts)  │ ─────▶ │          the user's token │  GraphQL ▶ │              │
│   ↕                       │        │ /api/media  R2 (≥10 MB)   │            └──────────────┘
│ Backend interface         │        │ Access JWT check          │
│   GitHub | Local | Demo   │        │ serves app/dist           │
└───────────────────────────┘        └──────────────────────────┘
```

Three backends implement the same interface (`app/src/backend/types.ts`), and `main.tsx` picks one:

| Backend | When | Where the repo lives |
| --- | --- | --- |
| `GitHubBackend` | production build | GitHub, through the Worker's `/gh/*` proxy |
| `LocalBackend` | `npm run dev` | a checkout on disk, served by the Vite plugin in `app/localBackend.ts`, which shells out to `git` |
| `DemoBackend` | `--mode demo` builds | an in-memory repo in the browser, seeded from `app/src/demo/seed.ts`, kept in `localStorage` |

Everything above the backend is identical in all three, so any feature works in dev and the demo
without Cloudflare.

## Content model

```
bibles/<slug>/
  bible.yaml               name, tagline, members, scopes, priorities, statuses, types
  nodes/<slug>.<id>.md     one node: frontmatter + Markdown body
  comments/<id>.json       comment threads for node <id>
  assets/<id>/<file>       media under 10 MB, committed to git
```

Rules that the rest of the code relies on:

- **A node's path never changes.** The file name is fixed at creation (`<slug-of-first-title>.<id>.md`).
  Renaming changes `title`; moving changes `parent`. That keeps `git log` on one file a node's whole
  history, and keeps diffs small.
- **Folders are flat.** The tree comes from `parent` + `order` in frontmatter, not from directories.
- **Ids** are 6 characters from `model.newId()`, unique within a bible.
- **Serialisation is canonical.** `model.serializeNode()` writes keys in `META_ORDER` with fixed YAML
  options, so a round-trip doesn't change a file. Add new frontmatter keys to `NodeMeta` *and*
  `META_ORDER`, or they're dropped on save.
- **Large media** (≥10 MB) goes to R2 and is referenced as `media:<sha256>.<ext>`.

### Schema: statuses, types, scopes, priorities

These are per bible, in `bible.yaml`, edited in the ⚙ Settings dialog (`BibleSettings.tsx`).
`app/src/schema.ts` holds the defaults and the current bible's lists, set by `setSchema()` when a bible
loads.

- A **status** has a `kind`: `resolved`, `unresolved` or `parked` (parked = cut: hidden from the map
  unless filtered in). Code asks `isResolved()`, `isParked()`, `unresolvedKeys()`; never compare to a
  literal key like `'decided'`.
- A **type** has a `behavior` that decides how it works: `plain`, `branch`, `pillar`, `term`, `catalog`,
  `entry`, `evidence` or `board`. Code asks `behaviorOf(type)`; never compare to a type key.
- Status colours are injected as CSS (`injectStatusCss`), as `--st-<key>` variables and `.st-<key>` classes.

## The client

### State: `app/src/store.ts`

A small hand-written store, with no Redux:

- `state` holds the backend, user, current bible, `base` (nodes as last loaded or saved), `drafts`
  (unsaved edits by node id), blob shas, comments, and a `version` counter.
- `emit()` bumps `version` and notifies subscribers. `useStore(selector)` re-runs the selector when the
  version changes *or* the selector changes. The second condition matters: selectors that close over
  props (the open doc's id) must update when the props do.
- `getTree()` / `useTree()` return a `Tree` (`model.ts`) built from `base` with drafts applied: parent and
  child lookup, roll-ups of status counts, backlinks, search.

**Editing** never writes to the backend. `updateNode`, `setStatus`, `createNode`, `moveNode` and
`deleteNode` produce drafts, which are kept in IndexedDB (`idb.ts`) so they survive a reload.

**Saving** (`save()`) turns every draft into a `FileChange` with the blob sha it was based on and makes
**one commit** for all of them. The GitHub backend uses the Git Data API (blobs → tree → commit →
update ref). If any file changed on GitHub since it was loaded, the commit is refused and the
conflicting files are returned. The Save bar then offers keep mine / keep theirs / merge by hand.

Some writes commit straight away instead of becoming drafts:

- comments (`writeComments`)
- Settings (`saveBibleSettings`)
- adding the signed-in user to `members` (`ensureMember`)
- creating a bible (`createBible`)

Each re-reads the file and retries on a conflict.

**Status changes ripple.** `setStatus` appends to `statusLog` and calls `flagDependents`, which adds a
`needsReview` flag to nodes that `depends` on, or are `affect`ed by, the changed node. Deleting a node
strips links, pillars and review flags that point at it.

**Changes since last visit** stores the last-seen commit sha in `localStorage` and asks the backend to
`compare()` it with the current head.

### Views: `app/src/components/`

| File | What it is |
| --- | --- |
| `App.tsx` | Hash routing (`#/b/<slug>/<view>?focus=&doc=`), top bar, the list of bibles, view switching |
| `MapView.tsx` | The radial SVG map: one level at a time, status rings, hover tooltip, filters |
| `Outline.tsx` | The same tree as an indented list, with drag-and-drop to move nodes |
| `DocPanel.tsx` | The side panel for one node: fields, body, links, children, history, comments. Behaviour-specific parts branch on `behaviorOf()` |
| `Markdown.tsx` | Rendering: `marked` + DOMPurify, `[[wiki links]]`, glossary terms auto-linked, bare links turned into embeds (YouTube, Spotify, SoundCloud, Apple Music, audio/video/image files), local assets resolved through the backend |
| `Editor.tsx` | The Markdown textarea, with paste/drop of images and media (`media.ts` compresses images) |
| `Catalog.tsx` | Catalog tables and catalog-entry fields |
| `BoardCanvas.tsx` | The reference board canvas: pan/zoom, drag and resize pieces, captions. Pieces are `items` in the board's frontmatter |
| `Views.tsx` | Open, Glossary, Decisions, Playtests, Cut and Changes pages |
| `PillarsView.tsx` | The Pillars page: a column per pillar with the nodes tagged with it; nodes serving neighbouring pillars span them |
| `History.tsx` | Per-node history and the diff viewer (`diff`) |
| `SaveBar.tsx` | Unsaved-change count, commit message, conflict resolution |
| `BibleSettings.tsx` | The ⚙ dialog: name, scopes, priorities, statuses, node types |
| `Comments.tsx`, `NodePicker.tsx`, `Priority.tsx` | Comment threads, node search box, priority tag |

Styling is one file, `app/src/styles.css`, with CSS variables for the dark and light themes.

## The Worker: `worker/src/index.ts`

One file, no framework.

- **Cloudflare Access.** If `ACCESS_AUD` is set, every request must carry a valid Access JWT. It's
  verified against the team's public keys, so skipping Access by calling the Worker directly doesn't work.
- **Sign-in** (`/auth/login`, `/auth/callback`): GitHub App user-to-server OAuth. The callback checks that
  the user can access the content repo, then stores the token in an AES-GCM encrypted, HttpOnly cookie.
  New GitHub Apps issue 8-hour user tokens with a refresh token; the proxy renews them shortly before
  they expire and sets the new cookie on the response.
- **Proxy** (`/gh/*`): forwards to `api.github.com`, adding the user's token. It only allows paths
  under the configured repo, `/user`, and read-only GraphQL.
- **Readers without GitHub:** if the App's private key is set, signed-out visitors who passed Access
  get a short-lived installation token, narrowed to `contents: read` on the content repo.
- **Media** (`/api/media`): uploads to R2 keyed by sha256, and serves them back.
- **`/api/config`** tells the app the repo, branch and whether media and read-only mode are on.
- **`/api/oembed`** looks up YouTube titles for embeds.
- Everything else falls through to the built app (`[assets]` in `wrangler.toml`, SPA fallback).

## Tests and checks

- `cd app && npm test`: vitest. `model.test.ts` covers parsing/serialising, the tree, drafts, deleting,
  and board items against a small fixture bible. `embeds.test.ts` covers link → embed rules. With
  `BIBLE_REPO=<path>` it also checks every node in a real content repo.
- `cd app && npx tsc -b --noEmit` and `cd worker && npx tsc --noEmit` typecheck.
- `npm run build` (app) must pass before a deploy. `worker`'s `npm run deploy` runs it for you.

## Where to start for common changes

- **A new frontmatter field:** add it to `NodeMeta` and `META_ORDER` in `model.ts`, then edit it in
  `DocPanel.tsx`. Add a round-trip case to `model.test.ts`.
- **A new node behaviour:** add it to `Behavior` and `BEHAVIORS` in `schema.ts`, then branch on
  `behaviorOf()` where it differs (`DocPanel.tsx`, `Tree.rollup` in `model.ts`, `MapView.tsx`).
- **A new embed:** `expandBareUrls` in `Markdown.tsx`, with a case in `embeds.test.ts`.
- **A new page:** add it to `VIEWS` in `App.tsx` and write it in `Views.tsx`.
- **A new backend capability:** add it to the `Backend` interface and implement it in all three
  backends (`github.ts`, `local.ts` with a route in `app/localBackend.ts`, `demo.ts`).
