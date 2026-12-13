<p align="center">
  <img src="docs/logo.png" width="128" alt="Brigitte">
</p>

<h1 align="center">Brigitte</h1>

<p align="center">
  <b>iOS 6 lives again.</b><br>
  The original Twitter, Facebook and Messenger apps, reconnected to your real accounts,<br>
  through a server you host yourself.
</p>

<p align="center">
  <img alt="iOS 5 – 6" src="https://img.shields.io/badge/iOS-5%20%E2%80%93%206-lightgrey?logo=apple">
  <img alt="Docker" src="https://img.shields.io/badge/run%20with-Docker-2496ED?logo=docker&logoColor=white">
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-339933?logo=node.js&logoColor=white">
  <img alt="MIT" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="Signed updates" src="https://img.shields.io/badge/updates-signed%20(Ed25519)-8a2be2">
</p>

<p align="center">
  <img src="docs/home.png" width="760" alt="Brigitte home page">
</p>

---

## ✨ What it does

Your old iPhone still has the real apps from 2013–2014. Their servers are gone, but **Brigitte speaks their language**:
a small tweak sends the apps' requests to your own Brigitte server, which answers with **your real data from today's
x.com, facebook.com and messenger.com**. The apps themselves are not modified.

| | App (iOS 6) | ✅ Works | 🚧 Still to do |
|:-:|---|---|---|
| 🐦 | **Twitter 5.0.3** | home timeline, mentions, profiles · tweets, replies, likes, retweets · search & trends · photos & videos · DMs | push notifications · posting photos |
| 📘 | **Facebook 11.0** | your real news feed (text, photos, links) · likes · reading comments · notifications · people & group search | writing comments / statuses · opening profiles, pages, groups |
| 💬 | **Messenger 2.7.2** | auto sign-in · all chats & full history · sending · **live receiving + notifications** · groups | photos & videos (in progress) · stickers, voice, calls |

## 🧠 How it works

```mermaid
flowchart LR
  A["📱 iPhone on iOS 6<br/>original apps + Brigitte tweak"] -- "2014 APIs<br/>(Twitter v1.1, FB GraphQL/FQL, Messenger sync)" --> B["🧠 Brigitte<br/>your server (Docker)"]
  B -- "headless Chromium<br/>one per account" --> C["🌍 x.com · facebook.com · messenger.com<br/>your real accounts"]
  C -- "new message" --> B -- "VoIP push → notification" --> A
```

- **The real apps, untouched**: the original IPAs are not patched; the tweak only redirects their network requests.
- **2014 protocols brought back**: Twitter API v1.1, Facebook 11.0 GraphQL & FQL, Messenger's sync protocol.
- **One browser per account**: each bridge drives a headless Chromium on today's web, end-to-end encrypted chats included.
- **Real time**: a message lands on messenger.com, your iPhone rings a second later.
- **Yours**: cookies and messages never leave your machine. No account, no password, no cloud.

## 🚀 Install

**You need:** a computer that stays on (Mac, Windows or Linux) with **[Docker](https://docs.docker.com/get-docker/)**,
and a **jailbroken iPhone / iPod / iPad on iOS 6** (iOS 5 works for most things) with the apps above, on the same network.

```sh
git clone https://github.com/ifrenchphone/Brigitte.git
cd Brigitte
./start-mac.command        # Mac  (or double-click it)
sh start-linux.sh          # Linux
# by hand: BRIGITTE_HOST=<your computer's IP> docker compose up -d --build
```

The first build takes a few minutes (it downloads Chromium). Then open **`http://YOUR-IP:8484/brigitte`**:

1. The panel opens directly: no account, no password, it's your server. **Your server** shows the address for the iPhone.
2. On the iPhone, in **Cydia**, add the source **`http://YOUR-IP:8484/brigitte/`** and install **Brigitte**.
3. **Settings ▸ Brigitte ▸ Server** → `YOUR-IP:8484`. The iPhone connects by itself.
4. In the panel, **add a bridge** (Twitter, Facebook or Messenger), paste your browser cookies (the panel shows how)
   and open the app on the iPhone. 🎉

<details>
<summary><b>📘 Facebook 11.0: one extra step</b></summary>

The Facebook bridge needs two files that belong to Meta (`GraphQLQueries.data` and the query table), so they are **not
included**. In the panel, **Admin ▸ Facebook (IPA)**, drop **your own decrypted Facebook 11.0 IPA** (e.g. dumped with
Clutch on your iPhone): Brigitte extracts what it needs and keeps it on your machine. Twitter and Messenger don't need it.
</details>

<details>
<summary><b>🔐 Messenger's encrypted chats</b></summary>

Private chats are end-to-end encrypted: your bridge is a new device for your account. New messages work right away; to
see the **history** of encrypted chats, enter your Messenger PIN once on the bridge page (it's typed into messenger.com
by your bridge and never stored).
</details>

## 🔄 Updates

- **Automatic (default)**: Brigitte checks for new versions and installs them at night. Every update is **signed
  (Ed25519)** and verified (signature + SHA-256) before it's installed: a modified archive is refused, and if a new
  version fails to start, Brigitte rolls back to the previous one. Manage it in **Admin ▸ Updates**.
- **Only from GitHub**: set `BRIGITTE_UPDATE_URL=off`, then `git pull && docker compose up -d --build`.

<details>
<summary><b>🛠️ Good to know</b></summary>

- Port **8484** (change the left side of `8484:8484` in `docker-compose.yml`). There is no password:
  **never expose it to the internet**, keep it on your home network.
- Data (bridges, cookies, caches) lives in the `brigitte-data` Docker volume.
- Each running bridge is a headless Chromium: count **600–1100 MB of RAM** per bridge.
- Logs: `docker logs -f brigitte` · restart: `docker restart brigitte` · the app's own logs and crash reports show up in
  **Admin ▸ Logs**.
</details>

<details>
<summary><b>🔧 Building the tweak yourself</b></summary>

The tweak (`tweak/`, Objective-C + MobileSubstrate) is prebuilt in `repo/debs/`. To rebuild it you need clang from the
Command Line Tools and the iPhoneOS 9.3 SDK from Theos:

```sh
SDK=~/theos/sdks/iPhoneOS9.3.sdk python3 tweak/build.py 0.5.1
```
</details>

## 🗺️ Where it can go next

Photos & videos in Messenger · Facebook comments, profiles, pages and groups · Instagram, Snapchat, YouTube, WhatsApp…
Every app from the iOS 6 era that still has a website is a candidate. Contributions welcome!

## ⚠️ Disclaimer

Unofficial project, **not affiliated with X Corp. or Meta**. Bridges sign in with your own browser cookies and use the
websites like a browser would. Use a secondary account if you're worried, and use it at your own risk.

## 📜 Credits & license

**Brigitte** by **leo vza**, [MIT License](LICENSE). Twitter engine: **XBridge** (MIT, XBridge contributors, `engine/`).
Twitter, Facebook and Messenger are trademarks of their respective owners.

---

<details>
<summary><b>🇫🇷 En français</b></summary>

**Brigitte** fait revivre Twitter 5.0.3, Facebook 11.0 et Messenger 2.7.2 sur iOS 6, branchés sur tes vrais comptes,
grâce à un serveur que tu héberges toi-même (Docker).

1. `git clone https://github.com/ifrenchphone/Brigitte.git` puis `cd Brigitte`, et lance `start-mac.command` (Mac) ou
   `sh start-linux.sh` (Linux).
2. Ouvre `http://TON-IP:8484/brigitte` : le panel s'ouvre directement (pas de compte ni de code ; garde-le sur ton réseau).
3. Sur l'iPhone : source Cydia `http://TON-IP:8484/brigitte/`, installe **Brigitte**, puis Réglages ▸ Brigitte ▸ Serveur
   (`TON-IP:8484`) : l'iPhone se connecte tout seul.
4. Dans le panel : ajoute un bridge, colle tes cookies, ouvre l'app.

Facebook : dépose ta propre IPA Facebook 11.0 déchiffrée dans **Admin ▸ Facebook (IPA)**. Mises à jour signées
automatiques (désactivables avec `BRIGITTE_UPDATE_URL=off`), ou `git pull` + reconstruction.
</details>
