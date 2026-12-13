#!/usr/bin/env node
import { chromium } from 'playwright';
import { cfg } from '../src/config.js';
import { serve } from '../src/server.js';
import { harvester } from '../src/harvester.js';
import { store } from '../src/db.js';
import { generateKey, setCustomKey, listKeys, revokeKey, deleteKey } from '../src/keys.js';

const [, , cmd = 'serve', ...args] = process.argv;
const arg = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : null;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function usage() {
  console.log(`
XBridge — passerelle X -> Twitter for iOS 6

  xbridge serve                 Démarre l'API + le collecteur (défaut)
  xbridge serve --no-harvest    API seule (sert ce qui est déjà en base)
  xbridge login                 Ouvre Chromium pour se connecter à X (mode fenêtré)
  xbridge cookies --token T --ct0 C
                                Injecte une session X sans interface graphique
  xbridge pass                  Lance une passe de collecte unique puis quitte
  xbridge keygen [--label nom]  Crée une clé API aléatoire (champ « api »)
  xbridge keygen --key <valeur> Définit une clé/mot de passe choisi
  xbridge setpass <mot de passe> Idem — mot de passe libre pour l'app
  xbridge keys                  Liste les clés
  xbridge revoke --key xb_...   Révoque une clé
  xbridge rmkey  --key xb_...   Supprime une clé
  xbridge stats                 Contenu de la base
`);
}

switch (cmd) {
  case 'serve': {
    await serve({ harvest: !args.includes('--no-harvest') });
    break;
  }

  case 'login': {
    console.log('Ouverture de Chromium… connecte-toi à X puis ferme la fenêtre.');
    const ctx = await chromium.launchPersistentContext(cfg.profileDir, {
      headless: false,
      executablePath: cfg.chromiumPath,
      viewport: { width: 1280, height: 900 },
      locale: 'fr-FR',
      args: ['--disable-blink-features=AutomationControlled'],
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto('https://x.com/login');
    for (;;) {
      await sleep(3000);
      const cookies = await ctx.cookies('https://x.com');
      if (cookies.some((c) => c.name === 'auth_token' && c.value)) {
        console.log('Session capturée dans', cfg.profileDir);
        break;
      }
      if (ctx.pages().length === 0) break;
    }
    await sleep(1500);
    await ctx.close();
    break;
  }

  case 'cookies': {
    const token = arg('token');
    const ct0 = arg('ct0');
    if (!token) { console.error('--token manquant'); process.exit(1); }
    const ctx = await chromium.launchPersistentContext(cfg.profileDir, {
      headless: true, executablePath: cfg.chromiumPath,
    });
    // Sans `expires`, Chromium traite le cookie comme un cookie de session et
    // ne l'écrit jamais sur disque : le profil serait vide au redémarrage.
    const expires = Math.floor(Date.now() / 1000) + 365 * 24 * 3600;
    const jar = [];
    for (const domain of ['.x.com', '.twitter.com']) {
      jar.push({ name: 'auth_token', value: token, domain, path: '/', httpOnly: true, secure: true, sameSite: 'None', expires });
      if (ct0) jar.push({ name: 'ct0', value: ct0, domain, path: '/', secure: true, sameSite: 'None', expires });
    }
    await ctx.addCookies(jar);
    await sleep(1000);
    await ctx.close();
    console.log('Cookies écrits dans le profil persistant.');
    break;
  }

  case 'pass': {
    await harvester.start();
    await harvester.pass();
    console.log(JSON.stringify(store.stats(), null, 2));
    await harvester.stop();
    break;
  }

  case 'keygen': {
    // keygen --key <valeur> définit un mot de passe choisi ; sinon aléatoire.
    const chosen = arg('key');
    const key = chosen ? setCustomKey(chosen, arg('label') || 'mot de passe') : generateKey(arg('label'));
    console.log(`\n  Clé API : ${key}\n`);
    console.log('  -> à coller dans le champ « api » du tweak sur l\'iPhone,');
    console.log('     ou comme mot de passe à l\'écran de connexion de l\'app.\n');
    break;
  }

  case 'setpass': {
    // setpass <motdepasse>  (ou --key <motdepasse>)
    const value = (args[0] && !args[0].startsWith('--')) ? args[0] : arg('key');
    if (!value) { console.error('usage: xbridge setpass <mot de passe>'); process.exit(1); }
    try {
      const k = setCustomKey(value);
      console.log(`\n  Mot de passe défini : ${k}\n`);
      console.log('  -> identifiant dans l\'app = ton @, mot de passe = cette valeur.\n');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }

  case 'keys': {
    const rows = listKeys();
    if (!rows.length) console.log('(aucune clé)');
    for (const r of rows) {
      console.log(
        `${r.revoked ? '✗' : '✓'} ${r.key}  ${r.label || '-'}  ` +
        `créée ${new Date(r.created_at).toLocaleString('fr-FR')}  ` +
        `vue ${r.last_seen ? new Date(r.last_seen).toLocaleString('fr-FR') : 'jamais'}`
      );
    }
    break;
  }

  case 'revoke': {
    console.log(revokeKey(arg('key')) ? 'Révoquée.' : 'Clé introuvable.');
    break;
  }

  case 'rmkey': {
    console.log(deleteKey(arg('key')) ? 'Supprimée.' : 'Clé introuvable.');
    break;
  }

  case 'stats': {
    console.log(JSON.stringify(store.stats(), null, 2));
    break;
  }

  default:
    usage();
    process.exit(cmd === 'help' || cmd === '--help' ? 0 : 1);
}
