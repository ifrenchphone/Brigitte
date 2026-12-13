# XBridge

Bring **Twitter for iOS 6** back to life on an iPhone 5 (or iPhone 4/4S,
iPod touch 4G) by pointing the old app at your own bridge, which replays the
Twitter v1 / v1.1 API from your real X account.

```
iPhone (iOS 6)            your machine / server              x.com
┌──────────────┐     ┌───────────────────────┐        ┌──────────────┐
│ Twitter.app  │────▶│  XBridge              │        │ your session │
│ gear ▸ host   │HTTP │  API v1/v1.1 + SQLite │◀──────▶│ (cookies)    │
│ user + pass   │     │  media proxy + harvest│Chromium│              │
└──────────────┘     └───────────────────────┘headless└──────────────┘
```

The app never talks to x.com. XBridge signs into X in a headless Chromium,
**intercepts the GraphQL responses the page already makes** (`/i/api/graphql/…`),
and re-serves them as the legacy Twitter API the old app expects — including
images, which iOS 6 can no longer fetch from `pbs.twimg.com` over TLS.

---

## How it works

- **Harvester** — a persistent headless Chromium logged into your X account
  sweeps `/home`, notifications, DMs and your own profile on a loop. It doesn't
  scrape the DOM: it reads the GraphQL payloads, which still carry the `legacy`
  objects — i.e. almost exactly the old v1.1 JSON. Conversion is a remap, not a
  reconstruction, so it survives X reorganising its timeline entries.
- **API** — serves that SQLite cache as legacy JSON **and XML** (Twitter 5.0.3
  asks for several endpoints in `.xml`). Handles the v1 (`/1/…`), v1.1, `/i/…`
  and `/2/user.json` (user stream) shapes the old client uses.
- **Media proxy** — every image/avatar URL is rewritten to
  `PUBLIC_URL/media/<url>`; the bridge fetches the binary and serves it over its
  own connection, because iOS 6's root store is too old for today's `twimg.com`
  certificates.

---

## Requirements

- Node ≥ 20. On Node ≥ 22.5 **nothing is compiled** — storage uses the built-in
  `node:sqlite`. (`better-sqlite3` is only an optional fallback for Node 20/21.)
- Chromium for harvesting runs **headless**, so a server with no display is
  fine — it just needs the usual shared libraries (`libnss3`, `libgbm1`, …).

---

## Install

```bash
./install.sh
```

The script detects your platform, installs dependencies and a headless
Chromium, writes `.env` (auto-detecting your public/LAN IP), lets you connect
your X account and pick your password, then starts. It is idempotent.

Non-interactive / server:

```bash
./install.sh --yes --service \
  --public-url http://YOUR.SERVER.IP:PORT \
  --screen-name YOURHANDLE \
  --password YOURPASSWORD \
  --token <auth_token> --ct0 <ct0>
```

See **SETUP.md** for the full step-by-step (connecting X on a headless box,
the iOS app configuration, HTTPS for TLS-picky builds).

---

## Connecting your X account (headless)

No display needed. Grab two cookies from `x.com` in your desktop browser
(DevTools ▸ Application ▸ Cookies): `auth_token` and `ct0`, then:

```bash
node bin/xbridge.js cookies --token <auth_token> --ct0 <ct0>
```

Or put them in `.env` as `X_AUTH_TOKEN` / `X_CT0` and the server injects them at
start. (A datacenter IP may trigger an X security challenge on first login.)

---

## Configuring the iOS app

On the Twitter login screen, tap the **gear / settings** icon and enter your
bridge as **host\:port**, exactly matching `PUBLIC_URL`:

- LAN: `192.168.1.xx:8080`
- Remote: `YOUR.PUBLIC.IP:PORT` (or a domain — see HTTPS in SETUP.md)

Then sign in: **username** = your handle, **password** = the one you chose
(xAuth — the password is checked as your key). No jailbreak tweak needed for
the API itself; a tweak is optional (transparent redirect + image proxy).

> `PUBLIC_URL` **must** be the exact address the iPhone reaches. If your router
> forwards an external port to the internal one, put the **external** port here
> — otherwise avatars/photos won't load.

---

## Endpoints served

Home / mentions / user timelines, tweet detail, search (tweets **and** people),
verify_credentials, users/show & lookup, favourites, DMs, the `/i/activity/*`
and `/2/user.json` user-stream shapes, posting / like / retweet (writes),
plus the help/trends/friends stubs the app needs to boot. Both `.json` and
`.xml` are served. Unknown endpoints are logged as `WARN endpoint inconnu` —
that log is the to-do list: run the app, watch the log, add what's missing.

---

## Config (.env)

| Key | Meaning |
|---|---|
| `PUBLIC_URL` | Exact URL the iPhone reaches (scheme added if you omit it) |
| `X_SCREEN_NAME` | Your handle, without the `@` |
| `PORT` / `HOST` | Local listen address (default `8080` / `0.0.0.0`) |
| `POLL_INTERVAL_MS` | Harvest interval (default 90 s) |
| `SEARCH_TTL_MS` | How long a tweet search is served from cache before X is asked again (default 120 s) |
| `MEDIA_PROXY` | Proxy images through the bridge (keep on for iOS 6) |
| `ALLOW_WRITES` | Allow posting from the app |
| `OPEN_READ` | Serve GET without a token (handy for a personal bridge; set `false` to require the password everywhere) |
| `STRICT_AUTH` | Require the key to exist in the DB (off by default) |

---

## Notes

- Harvest is passive: the app only sees what's already been collected (≤ ~90 s
  lag). Writes go through the web composer (the only fragile selectors).
- Tweet IDs exceed 2^53, so the numeric `id` loses precision — `id_str` is
  exact, which is what the app uses.
- `node test/fixture.mjs` runs an offline mapping test (tweet, retweet, media)
  with no network.

MIT. This is an interoperability / preservation project; use your own account.
