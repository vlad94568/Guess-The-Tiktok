# Whose TikTok?

A local party game. Everyone is in the same room. One host shares their screen; 2–10 players
join from their phones. Each round plays one TikTok from one player's likes or reposts, and
everyone else votes on whose it is.

- **Host screen** (`host.html`) — big display. Shows the room code, the embedded TikTok, the
  countdown and the leaderboard. The host does not play and does not connect an account.
- **Player screen** (`play.html`) — phone. Voting buttons and your score. Never shows the video.

## Host a game in 3 steps (Windows)

1. Go to this repo's **[Releases](https://github.com/vlad94568/Guess-The-Tiktok/releases/latest)**
   page and download **`GuessTheTikTok-Setup-<version>.exe`**.
2. Run it. It installs in a few seconds, with no questions, and puts **Guess The TikTok** on your
   Desktop and Start menu.
   - Windows may show **"Windows protected your PC"** because the app isn't code-signed.
     Click **More info → Run anyway**. You only have to do this once.
3. Open **Guess The TikTok**. Your friends scan the QR code on screen with their phones and play.

There is nothing else to install and nothing to set up: no Node.js, no Firebase, no commands.
**Closing the app ends the game** and deletes everything it scraped.

If something goes wrong, **Game → Open log folder** in the app's menu (press `Alt` if the menu
is hidden) has `last-session.log`, which describes what happened.

The rest of this README is for people working on the game itself.

---

## Read this first: what actually works

The game depends on reading a public TikTok profile's Liked and Reposted videos. That was
probed empirically before any code was written (2026-08-01), against live TikTok:

| Capability | Status |
|---|---|
| Load a public profile headless | Works — no login wall, no captcha |
| **Reposts** | **Works.** `/api/repost/item_list/`, ~120 ids in ~4s |
| **Likes** | **Works only if the player enabled public likes** — see below |
| Detect "likes are private" | Works, via the `openFavorite` flag |

### The likes caveat — read this before choosing a mode

TikTok defaults **Liked videos to private**. In a scan of 31 public accounts, exactly **one**
had them public. So `likes` and `both` modes will report `likes_private` for most players
unless each of them first goes to
**TikTok → Profile → ☰ → Settings and privacy → Privacy → Liked videos → Everyone**.

`reposts` mode needs no setup from anyone and is the reliable default. **Use `reposts` unless
your group has explicitly turned public likes on.**

There is a nasty detail the scraper handles for you: when likes are private the TikTok endpoint
returns HTTP 200 with an empty list and no error — identical to a user with no likes. The only
reliable signal is the `openFavorite` flag on the profile, which is why the scraper reads it
before ever calling the likes endpoint.

### This scrapes undocumented endpoints

The scraper reads endpoints TikTok does not publish or support. **It will break when TikTok
changes their site.** Everything version-fragile is isolated at the top of `scraper/tiktok.mjs`
so it can be fixed in one place. Only run it against accounts whose owners are in the room and
have agreed to it.

---

## Setup

### 1. Install prerequisites

- **Node.js 18+** (built and tested on 24.18.1)
- **Chrome or Edge** on the host machine. **Safari will not work** — see "Browser support".

### 2. Create the Firebase project

Do these in order. Enabling Anonymous auth (3) and adding your Authorized domains (5) are the
two everybody skips, and both fail with unhelpful, generic errors.

Firebase reorganises its console navigation fairly often, so the sidebar paths below may not
match what you see. The **"Search for products"** box at the top of the sidebar is stable — type
the product name and go straight there rather than hunting through categories.

1. Go to <https://console.firebase.google.com> and **Add project**. Analytics is not needed.
   Use a dedicated project; do not bolt this onto an unrelated existing one.
2. **Realtime Database → Create Database.** (Currently under *Databases & Storage → NoSQL*.)
   **Pick Realtime Database, not Firestore** — they sit next to each other in the menu and this
   game will not work on Firestore. Choose a location and start in **locked mode**; the rules in
   this repo replace the defaults anyway. The free **Spark** plan is sufficient.
3. **Authentication → Get started → Sign-in method → Anonymous → Enable.**
   The game signs every player in anonymously; nothing works without this.
4. **Project settings (gear icon) → General → Your apps → Web (`</>`)**. Register the app, then
   copy the `firebaseConfig` object and paste it over the `REPLACE_ME` placeholder in
   [`docs/js/firebase.js`](docs/js/firebase.js).
5. **Authentication → Settings → Authorized domains → Add domain.** Add `<your-user>.github.io`
   (and `localhost` if it is not already listed). **Anonymous sign-in fails from an unlisted
   domain and the error message does not tell you that.**
6. In [Google Cloud console → Credentials](https://console.cloud.google.com/apis/credentials),
   restrict the browser API key to those same domains (HTTP referrers). Optional but recommended.

### 3. Deploy the security rules

```bash
npx firebase-tools deploy --only database
```

The rules are the only thing protecting the data — see "Why the Firebase config is in the repo".

### 4. Host a game (Windows — no commands)

Normal hosts should use the desktop app (see "Host a game in 3 steps" at the top). The
scripts below run the same game from a clone of the repo, which is handy while developing.

Double-click **`START HERE - Host a game.cmd`**.

It installs dependencies on first run, starts the server, waits for it, and opens the host
screen. Node.js is the only prerequisite; the script says so plainly if it is missing.

Run **`Create desktop shortcut.cmd`** once and you get a "Guess The TikTok" icon on your
Desktop, so you never have to find this folder again.

When you are finished, double-click **`STOP - End game.cmd`**. This matters — see
"Resource use" below.

### How players join

The host screen shows a **QR code** plus the room code. Everyone points a camera at the QR
and lands straight on the join page — nobody types a URL.

The QR always advertises the **public** address, never `localhost`, because a phone that
opens `localhost` is talking to itself. If you fork this repo, change `PUBLIC_PLAY_URL` at
the top of [`docs/js/host.js`](docs/js/host.js) to your own Pages address.

The encoder in [`docs/js/qr.js`](docs/js/qr.js) is self-contained — no CDN, works offline —
and is verified in `test/qr.test.mjs` by decoding its own output with an independent
decoder, because a subtly wrong QR still renders as a plausible-looking square.

<details>
<summary>Running it manually (any OS)</summary>

```bash
cd scraper && npm install && npm start
```

Then open `http://localhost:8787/host.html`.

The CORS allowlist is `localhost` plus **exactly one** public origin, which defaults to
`https://vlad94568.github.io`. If you forked this to your own GitHub Pages account, point it
at yours:

```bash
cd scraper && GH_PAGES_ORIGIN=https://<your-user>.github.io npm start
```

On Windows PowerShell: `$env:GH_PAGES_ORIGIN='https://<your-user>.github.io'; npm start`.

There is deliberately no wildcard option. `github.io` gives a subdomain to anyone, so a
`*.github.io` allowlist would let any page on any GitHub Pages site call `/scrape` on your
machine while the helper is running.
</details>

### One server, not two

The scraper process also serves `docs/`, so the host runs a single thing on `:8787` and the
host page is **same-origin with the scraper** — no CORS and no Private Network Access
preflight on the host's own `/scrape` calls. Players still load the site from GitHub Pages,
which is what the CORS allowlist is for.

Static files are served at exact paths with no clean-URL rewriting, matching GitHub Pages, so
the local host screen and the deployed player screen behave identically.

### Resource use

The scraper keeps one headless Chromium resident for as long as the server runs — roughly
**550 MB idle, ~670 MB after a few profiles have been scraped**. It does *not* grow per round
or per player: every scrape opens a page and closes it on all paths, including errors.

There is **no idle shutdown**. The browser is released when the server exits, so run
`STOP - End game.cmd` when the party is over or it holds that memory indefinitely. That script
also sweeps up any headless Chromium orphaned by a hard kill, and deletes every scraped TikTok
list from disk — see "What is stored, and when it goes away".

---

## Running a game

1. Host opens `host.html`, picks a mode, round count, scoring and how videos are pulled, and
   creates a room.
2. Players open `play.html` on their phones, enter the room code, their name and their TikTok
   `@handle`.
3. Host clicks **Start Game**. Pools are scraped one player at a time; per-player progress and
   failure reasons appear on the host screen.
4. Each round: the video plays on the host screen, players vote on their phones, host clicks
   **Next Round**.

### Scoring

Picked in the lobby, stored as `meta.scoring`, and fixed for the whole game. A wrong guess is
worth nothing either way.

**Classic** (`flat`) — every correct answer is worth 1. Speed is irrelevant.

**Race** (`placement`, the default) — a correct answer is worth more the sooner it lands:

| | |
|---|---|
| 1st correct | one point per eligible voter (the room minus the round's owner) |
| each one after | one point less, down to a minimum of 1 |
| wrong, or no vote | 0 |

Correct answers are ranked **against each other**, not against everyone who voted — being slow
costs nothing if the people ahead of you were wrong, so the reward is for knowing the answer
quickly rather than for tapping quickly. That also means a round only one person gets right pays
that person the maximum, rather than punishing them for the round being hard.

Order comes from a server timestamp on each vote, so a phone with a wrong clock (or a player
editing the payload) cannot claim first place. Ties break on uid, so the host screen, every phone
and the points actually awarded always agree.

A room with **no** `scoring` field is played as Classic. That is what rooms created before the
setting existed were scored as, so an upgrade cannot silently change the maths of a game already
in progress.

### Where the videos come from

Two lobby settings, stored on the room as `meta.poolSize` and `meta.historyDepth` and sent to
the helper with every scrape.

**Videos per player** (default 100) — how many ids are kept per person, sampled at random from
everything found. A player only needs as many as they will own rounds, so this mostly buys
variety between games rather than a longer game.

**How far back to look** (default 1000) — how deep through someone's reposts/likes to scan
before sampling. The lists are newest-first, so this is "their most recent N".

> This is a depth through the list, **not a date window**, and it cannot be one. A repost item
> carries only `createTime` — when the *video* was posted — and the repost cursor is a plain
> offset, with no "reposted at" anywhere in the response. Filtering by date would drop an old
> clip someone reposted yesterday, which is the opposite of what the setting means.

Both are clamped server-side by `clampScrapeOptions` (5–500 and 30–1200), because the lobby menu
is a convenience and a `/scrape` body is just JSON off the network. Out-of-range values are
logged as clamped rather than silently honoured. Omitting them entirely yields the old constants,
so a room created before these settings existed behaves exactly as it used to.

Both are part of the **cache key**. Keying on `handle:mode` alone would serve a 25-video entry to
a host who asked for 200, and the setting would look like it did nothing.

The time budget is unchanged and still governs: `PAGINATION_BUDGET_MS` stops a scan at 30s per
source, so depth changes how much is collected inside that window, never how long a scrape runs.

## Hosting topology

Only the **host** page ever talks to the scraper; phones talk exclusively to Firebase.

**Recommended (reliable):** the host runs the one local server, which serves both the scraper
and the site, opening `http://localhost:8787/host.html`. Players open
`https://<user>.github.io/<repo>/play.html`. The host's call to the scraper is then a plain
same-origin localhost request — no mixed content, no Private Network Access preflight. Both
sides reach the same Firebase room, so the split origin is invisible to the game.

**Convenient (fragile):** everyone including the host uses the GitHub Pages URL. This depends on
the browser allowing an HTTPS page to reach `http://localhost:8787`. Chrome and Edge permit it
provided the scraper answers the CORS preflight with `Access-Control-Allow-Private-Network: true`
(it does). Safari blocks it outright.

### Browser support

`http://localhost` is treated as a trustworthy origin by Chrome and Edge, so the scraper call is
not blocked as mixed content. **Safari blocks HTTPS → localhost entirely, so the host must use
Chrome or Edge.** If `/health` is unreachable the host screen says so explicitly rather than
leaving a dead button.

## Deploying to GitHub Pages

No build step and no Actions workflow. Push to the default branch, then
**Settings → Pages → Build and deployment → Deploy from a branch → `main` / `/docs`**.

The site lives in `docs/` because GitHub Pages can only serve from the repo root or `/docs` —
never `public/`. `docs/.nojekyll` stops Jekyll from mangling the site. **Every asset path is
relative** (`js/host.js`, not `/js/host.js`) so the site works from the
`https://<user>.github.io/<repo>/` subpath.

`firebase.json` is kept so Firebase Hosting stays available as a fallback, but Pages is the
target. Firebase is used for database and auth only.

## Local development with the emulator

You do not need a real Firebase project to develop or test:

```bash
npx firebase-tools emulators:start --project whose-tiktok-dev
```

Then append `?emu=1` to the URL — `http://localhost:8787/host.html?emu=1`. The flag is stored in
`sessionStorage` for the tab, so navigating to `play.html` stays on the emulator.

Emulator mode is opt-in by query param rather than inferred from the hostname on purpose: the
recommended topology puts the host on `localhost` and the players on `github.io`, and a hostname
check would silently split them across two different databases.

---

## Why the Firebase config is in the repo

The Firebase web config is committed and that is fine — it is public by design and identifies
the project, it does not grant access. There is no workaround to "hide" it and you should not
add one.

**It does mean `database.rules.json` is the only thing protecting the data.** Assume a player
opens devtools and reads every byte their client is allowed to fetch. That assumption drives the
rules below.

## Security rules, block by block

Read alongside [`database.rules.json`](database.rules.json).

**Root `.read` / `.write` = false.** Default deny. Nothing is reachable unless a rule below
grants it. Nobody can enumerate `/rooms`.

**`rooms/$code/meta`** — readable by any signed-in user (players need the mode, status, round
count). Writable only by the uid already recorded in `hostUid`, and a creating write must claim
`hostUid === auth.uid`, so a room cannot be created on someone else's behalf or taken over
afterwards. `.validate` pins `mode`, `scoring` and `status` to their legal values, bounds `roundCount` and
`timerSecs`, and forces `code` to equal the key — so a room cannot lie about its own id.
`$other: false` rejects unknown fields anywhere in `meta`.

`plannedRounds` is written next to the round plan and is how long the game ACTUALLY is —
`roundCount` is only what was requested, which `generateRounds` rounds to a multiple of the
player count in either direction. Because `$other: false` would reject the field under older
rules, the host writes it best-effort and falls back to probing `rounds/0, rounds/1, …` when
it is absent, so either deploy order is safe.

**The 12-hour clause.** Every write path carries
`meta/createdAt + 43200000 > now`, so abandoned rooms become read-only and die. `createdAt`
itself is validated as `newData.val() === now`, meaning it must be written with the server
timestamp and can never be back-dated to extend a room's life.

**`rooms/$code/players`** — readable by any signed-in user; the phones need everyone's name to
render vote buttons. Writes are split per field, which is the whole point:
- `name` and `handle` — writable by that player **only while `meta.status === 'lobby'`**, so
  nobody can rename themselves mid-round to confuse the vote. Length-bounded.
- `score` — **writable only by `hostUid`.** A player cannot award themselves points.
- `poolStatus` / `poolError` / `poolCount` — host only; these are scrape results.
- `joinedAt` — the player may set it once (`!data.exists()`), never rewrite it.

**`rooms/$code/pool` — readable only by `hostUid`.** This node maps every player to their video
ids, so it trivially reveals every answer for the whole game. It is the single most sensitive
node in the database and no player may read any part of it.

**`rounds` — host-only write at the collection level, as well as per round.** The host writes
the whole generated plan in a single `set()` to `rooms/$code/rounds`, and RTDB grants write
permission only at or above the path being written — a rule on `rounds/$i` alone does not
authorise a write to `rounds`. Players never satisfy this rule, so their vote writes still fall
through to the much tighter per-leaf rule below.

**`rounds/$i` — read denied by default, then re-granted leaf by leaf.** The host gets a blanket
read. Players get nothing at the round level and are then granted exactly four things:
- `phase` and `endsAt` and `startedAt` — needed to drive the UI and the countdown.
- `videoId` — **not granted.** Players never learn the video id, so they cannot look it up.
- `ownerUid` — **granted only when `phase === 'reveal'`.** This is the answer. Before reveal the
  read is rejected by the server, not merely hidden by the UI. A player watching this path in
  devtools gets `permission_denied` until the host flips the phase.

**`rounds/$i/sitOut/$uid` — readable only when `$uid === auth.uid`.** The owner's phone has to
know to show "this one's yours, sit tight", but telling it that is telling it the answer. So the
host writes a single-key node `sitOut: { <ownerUid>: true }`, and each player may read only
their own key. You can check whether *you* are the owner; you cannot enumerate the node to find
out who is. The parent has no read rule, so listing it fails.

**`rounds/$i/votes`** — the node is readable by everyone only at `phase === 'reveal'`; the host
can read it throughout (that is what drives the live "voted: 3/5" counter, which shows *who* has
voted but never *what*). Each player may additionally read `votes/$myUid` at any time so their
own phone can lock in its UI.

Vote writes are the tightest rule in the file. `votes/$voterUid` is writable only when **all** of:
- `auth.uid === $voterUid` — you cannot write into someone else's slot;
- `!data.exists()` — one vote, no changing your mind;
- `phase === 'playing'` — not before, not after the lock;
- `ownerUid !== auth.uid` — the owner of the video cannot vote on it. Note the rule reads
  `ownerUid` to enforce this. Rules evaluate server-side with full read access, so this checks
  the secret without leaking it;
- the room is under 12 hours old.

And `.validate` requires the guessed uid to name a player who actually exists in the room, and
rejects a guess equal to `auth.uid` — no voting for yourself.

A vote is `{ guess, at }`. `at` is pinned with `newData.val() === now`, the same clause that
protects `createdAt` and `joinedAt`, which is what makes **placement scoring** unforgeable: a
phone cannot claim to have answered earlier than it did, so it cannot buy itself first place.

The bare-string shape (a uid with no timestamp) is still accepted. That covers new rules running
against an old site — a phone holding a cached `play.js`, or Pages not yet redeployed — and such
a vote simply sorts last. It does **not** work the other way round:

> ⚠️ **Publish the rules BEFORE deploying the site.** Two separate things break otherwise, both
> total:
> - Old rules validate a vote as `isString`, so a new site writing `{guess, at}` has every vote
>   rejected — nobody can answer anything.
> - `meta/$other: false` rejects the unknown `scoring`, `poolSize` and `historyDepth` fields,
>   and those are part of the room-creation payload, so **no room can be created at all**.
>
> Neither degrades quietly. Publish `database.rules.json`, then deploy.

**`currentRound`** — readable by all, writable by host only.

**`players/$uid` — delete-only for the host, plus a `banned` list.** The host can kick a player
from the lobby. `players/$uid` gets the same `!newData.exists()` treatment as the room node, so
the host can *remove* a player but never rewrite one — without that clause the host could replace
a player wholesale, score included, in a single `PUT` that skips every per-field rule.

Removing the node alone would be pointless, since the kicked phone still has the code on screen
and could re-join in seconds. So `rooms/$code/banned/$uid` is written **first** (before the player
node is removed, closing the window in between), and the self-join branches of `name`, `handle`
and `joinedAt` all require `!banned.child(auth.uid).exists()`. The ban entry deliberately outlives
the player node — it is the record of "not welcome", so it has to survive the thing it describes.
It dies with the room, and survives **Play again**, which is the point.

Kicking is lobby-only. Once the plan is written every round has an `ownerUid` baked into it, so
removing a player mid-game would leave rounds owned by somebody who no longer exists.

**`rooms/$code` itself — delete-only, host-only.** No rule grants a *write* at the room level;
the only thing permitted there is a **removal**, and only by the room's own host:

```
".write": "auth != null && !newData.exists() && ...hostUid === auth.uid"
```

The `!newData.exists()` clause is the entire safety of it. Write access at this level would
cascade to every child and let the host forge votes, scores and pools in a single `PUT`,
bypassing all the rules above. Restricting it to deletions means the room can be binned in one
atomic operation and nothing else changes. `test/rules.test.mjs` proves both halves: the host can
delete, and the same permission refuses a room-level write.

---

## What is stored, and when it goes away

| Where | What | Lifetime |
|---|---|---|
| Firebase `rooms/$CODE` | player names, TikTok @handles, scraped video ids, votes, scores | **deleted when the host closes the tab** (see below) |
| `scraper/.cache/*.json` | one file per `handle:mode` — the handle and up to 100 video ids | **all of them deleted by `STOP - End game.cmd`**; otherwise a 24h TTL, with stale files swept on server start |
| `scraper/.cache/browser-profile/` | ~84 MB Chromium profile, including TikTok cookies | kept on purpose — `STOP` offers to delete it, and defaults to keeping it |
| player's phone, `localStorage` | that player's own room code, name and handle | until they clear site data |

The room deletion is registered with Firebase as an `onDisconnect`, so it is the *server* that
removes the data — it fires whether the host closes the tab, sleeps the laptop or drops off the
network entirely.

It is armed while the room's status is **lobby** or **finished**, and deliberately *not* while it
is **loading** or **playing**. `onDisconnect` has no grace period: it fires as soon as Firebase
notices the socket is gone and cannot tell a closed tab from a twenty-second wifi drop. Arming it
mid-game would mean a blip deletes a live game, scores and all — that case is what the
`hostOnline` flag is for instead.

Covering `lobby` matters more than it sounds, because **host.html mints a room the moment it
loads**, before anyone joins. Opening the host screen and closing it again is the single most
common way a room gets orphaned, and that now cleans itself up.

That leaves one hole: a host who closes the tab *mid-game*. Anonymous auth is persistent, so the
host page remembers the codes it created (`localStorage`, capped at 20) and deletes any of its own
that are still lying around the next time it loads. It can only ever touch rooms that browser
created, and the delete rule carries no age limit — which is the point, since abandoned rooms are
by definition the old ones.

The **Delete room & finish** button on the final-scores screen does the whole thing immediately.

On the PC side, **`STOP - End game.cmd`** is the eraser: it kills the server, sweeps up any
headless Chromium orphaned by that kill, and then deletes **every** `scraper/.cache/*.json` —
not only the expired ones the server sweeps at startup. Ending the party and erasing the
handles and video ids it collected are the same action. The work is in
[`scraper/stop.ps1`](scraper/stop.ps1), which also takes `-DryRun` (report, change nothing)
and `-WipeProfile`.

The browser profile is the deliberate exception. It is what keeps TikTok from throwing a captcha
at every scrape, it contains nothing about the players, and rebuilding it costs a cold start plus
a much higher block rate. `STOP` asks whether to delete it and keeps it if you say nothing;
answering **y** (or running `stop.ps1 -WipeProfile`) removes the TikTok cookies, and the scraper
recreates an empty profile on the next run.

---

## Tests

```bash
node --test "test/game.test.mjs"     # pure logic, no deps, no emulator
node --test "test/qr.test.mjs"       # QR encoder, round-tripped through a real decoder
node --test "test/rules.test.mjs"    # security rules, needs the emulator
node --test "test/rules.prod.mjs"    # same attacks against the LIVE project
node test/e2e.mjs [--prod] [--split] # full game in 3 browser contexts
node test/uishots.mjs [--prod]       # screenshots every screen to test/out/ui/
```

`--split` puts the players on the **live GitHub Pages deployment** while the host stays
local. That is the real party topology, but it means a failure there can simply mean the
deployment is older than your working tree — check `--prod` (everything local) before
hunting for a bug.

Note `node --test test/` (a bare directory) does **not** work on Node 24 — it treats the
argument as a file, not a directory to recurse. Use `node --test` with no argument for
auto-discovery, or quote a glob as above.

`e2e.mjs` needs the server on :8787 running (plus the emulator, unless you pass `--prod`). It
drives one host and two players in three **isolated** browser contexts — isolation matters,
because Firebase persists the anonymous session per origin, so two tabs in one profile would
silently be the same player. It writes screenshots to `test/out/`.

### Verifying the rules

The two attacks that matter are proven to fail in `test/rules.test.mjs`, run against the
emulator: a non-host authenticated uid **cannot read `ownerUid` mid-round**, and **cannot write
another player's vote**. `e2e.mjs` re-proves the first one from a real player page, the way a
player with devtools would actually try it.

Two traps in that suite, both of which silently make every negative test pass while proving
nothing — the suite now self-checks against both:

- **The namespace.** The emulator applies `database.rules.json` only to the
  `<project>-default-rtdb` namespace. Any other namespace gets wide-open rules.
- **How the token is sent.** The emulator's REST API treats *any*
  `Authorization: Bearer <token>` — including a genuine user ID token — as an admin
  credential and skips rule evaluation. Passing the same token as the `?auth=` query
  parameter instead makes it evaluate rules as that user.

---

## Desktop app

`app/` wraps the existing pieces in one Electron app; nothing about the game changes.

- **`app/main.mjs`** starts `scraper/server.mjs` in-process on `localhost:8787` (same port and
  same CORS rules as before) and opens `host.html` in a window.
- **`app/electron-browser.mjs`** makes the scraper drive Electron's own Chromium instead of
  Playwright (via `setBrowserLauncher` in `scraper/tiktok.mjs`). It implements just the
  Playwright calls the scraper uses, on hidden windows sharing a persistent session, so the
  TikTok logic in `tiktok.mjs` is the same for both. This is why the app needs no Playwright and
  no separate browser download.
- Scraped results and the TikTok cookies live in `%APPDATA%\Guess The TikTok\scraper`
  (`WHOSE_TIKTOK_DATA_DIR`), because the install folder is read-only.
- **Quitting the app is `STOP`**: it closes the scraper and deletes every scraped result. If
  the app crashed or was killed, the next launch deletes the leftovers before doing anything.
- Links that leave the game (for example "watch on TikTok") open in the default browser.
- The host page detects the app (`window.gttApp`, set by `app/preload.cjs`) and swaps any help
  text that mentions the `.cmd` files for "close and reopen the app".

```bash
npm install          # repo root: Electron, electron-builder, express
npm run app          # run the app from source
npm run dist         # build dist/GuessTheTikTok-Setup-<version>.exe locally
```

**Releasing:** bump `version` in `package.json`, then `git tag v<version> && git push --tags`.
`.github/workflows/release.yml` builds the installer on Windows and publishes it as a GitHub
Release. The installer isn't signed, so SmartScreen shows the "More info → Run anyway" warning
described at the top.

The app is Windows-only for now. Electron can build for macOS too, but an unsigned Mac app
gets blocked by Gatekeeper, which is a worse first impression than SmartScreen.

## Project layout

```
docs/                  static site (GitHub Pages serves this folder)
  index.html           landing
  host.html            host screen
  play.html            player screen
  css/style.css
  js/firebase.js       init, anon auth, exported db handle
  js/db.js             ALL RTDB reads/writes — no other file touches a path string
  js/game.js           pure logic: round generation, scoring (no Firebase, unit-tested)
  js/embed.js          TikTok embed iframe mount/unmount
  js/host.js           host controller
  js/play.js           player controller
scraper/               LOCAL node service, host machine only
app/                   desktop app (Electron): runs scraper/ in-process + shows host.html
build/icon.png         app icon
.github/workflows/     release.yml builds the installer on a v* tag
test/                  node --test suites
database.rules.json
firebase.json
```

`db.js` is the only module that knows RTDB path strings. `game.js` has no Firebase imports and is
tested standalone. Controllers hold no game logic.

### Injecting a pool by hand

There is deliberately no paste-a-video UI, but `db.js` exposes a seam for debugging without the
scraper. From the host page console:

```js
const db = await import('./js/db.js');
await db.writePool('ABCD', '<uid>', ['7301234567890123456', '7659456798717447438']);
await db.setPlayerPoolStatus('ABCD', '<uid>', { poolStatus: 'ok', poolCount: 2 });
```
