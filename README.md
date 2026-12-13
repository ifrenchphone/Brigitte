# Brigitte

**Your own bridge server for iOS 6 apps.** Brigitte brings the original iOS 6 apps back to life on your real accounts:

| App (iOS 6) | Works | Still to do |
|---|---|---|
| **Twitter 5.0.3** | home timeline, mentions, profiles, tweets / replies / likes / retweets, search, trends, photos & videos, DMs | push notifications, posting photos |
| **Facebook 11.0** | real news feed, likes, comments (reading), notifications, people & group search | writing comments / statuses, opening profiles / pages / groups |
| **Messenger 2.7.2** | auto sign-in, chats & full history, sending, **live receiving + notifications**, groups | photos & videos (in progress), stickers, voice, calls |

You host it yourself, on your Mac, PC or a small server at home: your cookies and messages never leave your machine.

> Unofficial project, not affiliated with X Corp. or Meta. Bridges sign in to your accounts with your own browser cookies
> and use the websites like a browser would: use a secondary account if you're worried, and use it at your own risk.

## What you need

- A computer that stays on (Mac, Windows or Linux) with **[Docker](https://docs.docker.com/get-docker/)**.
- A **jailbroken iPhone / iPod / iPad on iOS 6** (iOS 5 works for most things) with the app(s) installed:
  Twitter 5.0.3, Facebook 11.0, Messenger 2.7.2.
- Your iPhone and your computer on the **same network** (Wi-Fi at home).

## Install

```sh
git clone https://github.com/<you>/brigitte.git
cd brigitte
# Mac: double-click start-mac.command     Linux: sh start-linux.sh
# or by hand (replace the IP with your computer's IP on your network):
BRIGITTE_HOST=192.168.1.20 docker compose up -d --build
```

The first build takes a few minutes (it downloads Chromium). Then open **http://YOUR-IP:8484/brigitte**:

1. The panel opens directly (no account, no password: it's your own server on your home network).
   The **Your server** box shows the address to use on the iPhone.
2. On the iPhone, in **Cydia**, add the source `http://YOUR-IP:8484/brigitte/` and install **Brigitte**.
3. **Settings ▸ Brigitte ▸ Server**: `YOUR-IP:8484`. The iPhone connects by itself, no code needed.
4. Back in the panel, **add a bridge** (Twitter, Facebook or Messenger), paste your cookies (the panel explains how),
   and open the app on the iPhone.

### Facebook 11.0

The Facebook bridge needs two files that belong to Meta (`GraphQLQueries.data` and the query table), so they are **not**
included. In the panel, **Admin ▸ Facebook (IPA)**, drop **your own decrypted Facebook 11.0 IPA** (e.g. dumped with Clutch
from your iPhone): Brigitte extracts what it needs and keeps it on your machine. Twitter and Messenger don't need it.

## Updates

- **Automatic (default)**: Brigitte checks `iwayback.shop` for new versions. Every update is **signed** (Ed25519) and checked
  (signature + SHA-256) before it's installed; a modified archive is refused. If a new version fails to start, Brigitte
  goes back to the previous one. Turn it off in **Admin ▸ Updates**, or set `BRIGITTE_UPDATE_URL=off`.
- **By hand**: `git pull && docker compose up -d --build`.

## Good to know

- Port **8484** (change the left side of `8484:8484` in `docker-compose.yml` if needed). There is no password: **never expose
  it to the internet**, keep it on your home network.
- Your data (accounts, cookies, caches) lives in the `brigitte-data` Docker volume.
- Each bridge runs a headless Chromium: count about **600–1100 MB of RAM per running bridge**.
- Logs: `docker logs -f brigitte` · Restart: `docker restart brigitte`

## Building the tweak yourself

The tweak (`tweak/`, Objective-C, MobileSubstrate) is prebuilt in `repo/debs/`. To rebuild it you need the Command Line
Tools clang and the iPhoneOS 9.3 SDK from Theos: `SDK=~/theos/sdks/iPhoneOS9.3.sdk python3 tweak/build.py 0.5.1`.

## Credits & license

Brigitte by **leo vza** — MIT License. Twitter engine: **XBridge** (MIT, XBridge contributors, `engine/`).
Twitter, Facebook and Messenger are trademarks of their owners; this project only talks to their public websites.

---

## En français

**Brigitte** fait revivre Twitter 5.0.3, Facebook 11.0 et Messenger 2.7.2 sur iOS 6, branchés sur tes vrais comptes,
avec un serveur que tu héberges toi-même (Docker).

1. `git clone …` puis `cd brigitte`, et lance `start-mac.command` (Mac) ou `sh start-linux.sh` (Linux).
2. Ouvre `http://TON-IP:8484/brigitte` : le panel s'ouvre directement (pas de compte ni de code, garde-le sur ton réseau).
3. Sur l'iPhone : source Cydia `http://TON-IP:8484/brigitte/`, installe **Brigitte**, puis Réglages ▸ Brigitte ▸ Serveur
   (`TON-IP:8484`) : l'iPhone se connecte tout seul.
4. Dans le panel : ajoute un bridge, colle tes cookies, ouvre l'app.

Facebook : dépose ta propre IPA Facebook 11.0 déchiffrée dans **Admin ▸ Facebook (IPA)**. Mises à jour signées
automatiques depuis iwayback.shop (désactivables), ou `git pull` + reconstruction.
