'use strict';
// FBBridge — vérifie une session Facebook (cookies c_user + xs) dans un Chromium sans écran — leo vza
// Le profil Chromium est gardé dans data/chromium : la session sert ensuite au moteur qui récupère le fil.
const path = require('path');

// Chromium économe (Brigitte : 1 Go pour tous les moteurs) : pas d'images, un seul rendu, pas d'isolation par site
const LOWMEM = ['--disable-dev-shm-usage', '--disable-gpu', '--renderer-process-limit=1', '--disable-features=site-per-process,IsolateOrigins,Translate,MediaRouter,OptimizationHints,AutofillServerCommunication', '--js-flags=--max-old-space-size=320', '--disable-extensions', '--mute-audio', '--blink-settings=imagesEnabled=false', '--disable-background-networking'];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

async function check(cookies, dataDir) {
  const { chromium } = require('playwright');
  const ctx = await chromium.launchPersistentContext(path.join(dataDir, 'chromium'), {
    headless: true, locale: 'fr-FR', userAgent: UA, viewport: { width: 1280, height: 900 }, args: LOWMEM,
  });
  try {
    const list = ['c_user', 'xs', 'datr', 'fr'].filter(k => cookies[k]).map(k => ({
      name: k, value: String(cookies[k]).trim(), domain: '.facebook.com', path: '/', secure: true, httpOnly: k !== 'c_user', sameSite: 'None', expires: Math.floor(Date.now() / 1000) + 365 * 86400,
    }));
    await ctx.addCookies(list);
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto('https://www.facebook.com/profile.php?id=' + encodeURIComponent(cookies.c_user), { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3500);
    const url = page.url();
    if (/checkpoint/.test(url)) return { ok: false, reason: 'checkpoint', url };
    if (/login|recover/.test(url) || await page.$('input[name="pass"]')) return { ok: false, reason: 'login', url };
    // nom : le titre du profil (« (20+) Prénom Nom | Facebook »), sinon le h1 de la page
    const title = (await page.title()).replace(/^\(\d+\+?\)\s*/, '').replace(/\s*[|·-]\s*Facebook\s*$/i, '').trim();
    // le nom du profil = le titre (h1/h2) en plus grande police de la zone principale
    const h1 = await page.evaluate(() => {
      const root = document.querySelector('[role="main"]') || document.body;
      const hs = [...root.querySelectorAll('h1,h2')].map(h => ({ t: h.textContent.trim(), px: parseFloat(getComputedStyle(h).fontSize) || 0 }))
        .filter(h => h.t && h.t.length < 80 && !/^(facebook|notifications?)$/i.test(h.t));
      hs.sort((a, b) => b.px - a.px); return hs.length ? hs[0].t : '';
    });
    // source fiable : les données du compte connecté intégrées à la page (CurrentUserInitialData : USER_ID, NAME)
    const html = await page.content();
    const m = new RegExp('"USER_ID":"' + cookies.c_user + '"[^}]*?"NAME":"((?:[^"\\\\]|\\\\.)*)"').exec(html) || /"CurrentUserInitialData",\[\],\{[^}]*?"NAME":"((?:[^"\\]|\\.)*)"/.exec(html);
    let dataName = ''; if (m) try { dataName = JSON.parse('"' + m[1] + '"'); } catch { }
    const name = (dataName || (title && !/^facebook$/i.test(title) ? title : h1)).trim();
    const pic = await page.evaluate(() => {
      const og = document.querySelector('meta[property="og:image"]');
      if (og && og.content) return og.content;
      const imgs = [...document.querySelectorAll('svg image')].map(i => i.getAttribute('xlink:href') || i.getAttribute('href'));
      return imgs.find(h => /scontent|fbcdn/.test(h || '')) || null;
    });
    return { ok: !!name && !/^facebook$/i.test(name), id: String(cookies.c_user), name, pic, url, reason: name ? null : 'noname' };
  } finally {
    await ctx.close().catch(() => { });
  }
}

module.exports = { check };
