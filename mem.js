// Brigitte — Admin ▸ Mémoire, mise à jour en direct (servi à part : la CSP interdit les scripts dans la page) — leo vza
(function () {
  var box = document.getElementById('mem'); if (!box) return;
  var U = box.getAttribute('data-url'), EN = document.documentElement.lang === 'en';
  function go(n) { if (n == null) return '—'; var g = n / 1073741824; return g >= 1 ? g.toFixed(2).replace('.', EN ? '.' : ',') + (EN ? ' GB' : ' Go') : Math.round(n / 1048576) + (EN ? ' MB' : ' Mo'); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (x) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[x]; }); }
  var COL = ['#3d8fe8', '#3fae3a', '#d9820b', '#a347c9', '#1fb2a6', '#d6453d'];
  function render(d) {
    if (!d.svc) { box.innerHTML = '<p class="mut">' + (EN ? 'No per-engine cgroup on this server.' : 'Pas de compartiment mémoire par moteur sur ce serveur.') + '</p>'; return; }
    var s = d.svc, budget = s.high || s.max, cap = s.max || budget, used = s.total || 0, left = budget - used;
    var segs = '', x = 0;
    d.engines.forEach(function (e, i) { var w = (e.cur || 0) / cap * 100; segs += '<i style="left:' + x + '%;width:' + w + '%;background:' + COL[i % COL.length] + '" title="' + esc(e.who) + ' · ' + go(e.cur) + '"></i>'; x += w; });
    var pw = Math.max(0, (used - d.engines.reduce(function (a, e) { return a + (e.cur || 0); }, 0))) / cap * 100;
    segs += '<i style="left:' + x + '%;width:' + pw + '%;background:#9aa0aa" title="panel"></i>';
    var bp = budget / cap * 100;
    var state = used > budget ? ['r', EN ? 'In the tolerance zone' : 'Dans la tolérance'] : left < 300 * 1048576 ? ['o', EN ? 'Almost full' : 'Presque plein'] : ['g', EN ? 'OK' : 'OK'];
    var h = '<div class="memhead"><div><div class="big">' + go(used) + ' <small>/ ' + go(budget) + '</small></div><div class="mut small">' +
      (left >= 0 ? (EN ? 'left: ' : 'reste : ') + '<b>' + go(left) + '</b>' : (EN ? 'over budget by ' : 'dépassement : ') + '<b>' + go(-left) + '</b>') +
      ' · ' + (EN ? 'tolerance ' : 'tolérance ') + '+' + go(cap - budget) + ' · ' + (EN ? 'peak ' : 'pic ') + go(s.peak) + (s.swap ? ' · swap ' + go(s.swap) : '') + '</div></div><span class="pill ' + state[0] + '">' + state[1] + '</span></div>' +
      '<div class="membar">' + segs + '<span class="tol" style="left:' + bp + '%"></span><span class="bud" style="left:' + bp + '%"></span></div>' +
      '<div class="memleg"><span>0</span><span style="left:' + bp + '%">' + (EN ? 'budget ' : 'budget ') + go(budget) + '</span><span style="right:0">' + (EN ? 'hard cap ' : 'plafond ') + go(cap) + '</span></div>';
    h += '<div class="sh">' + (EN ? 'Who uses what' : 'Qui consomme quoi') + '</div><div class="gt"><table class="tbl"><tr><th></th><th>' + (EN ? 'Tester' : 'Testeur') + '</th><th>App</th><th>' + (EN ? 'State' : 'État') + '</th><th style="width:34%">' + (EN ? 'Memory' : 'Mémoire') + '</th><th>' + (EN ? 'Peak' : 'Pic') + '</th><th title="memory.high">' + (EN ? 'Throttled' : 'Freinages') + '</th><th>OOM</th></tr>';
    if (!d.engines.length) h += '<tr><td colspan="8" class="mut">' + (EN ? 'No engine running: they start when an iPhone connects.' : 'Aucun moteur lancé : ils démarrent quand un iPhone se connecte.') + '</td></tr>';
    d.engines.forEach(function (e, i) {
      var p = e.max ? (e.cur || 0) / e.max * 100 : 0;
      h += '<tr><td><span class="dot" style="background:' + COL[i % COL.length] + '"></span></td><td><b>' + esc(e.who) + '</b><br><small class="mut">' + esc(e.cid) + '</small></td><td>' + esc(e.app) + '</td><td>' + esc(e.state) + '</td>' +
        '<td><div class="ebar"><i style="width:' + Math.min(100, p) + '%;background:' + (p > 90 ? '#d6453d' : p > 75 ? '#d9820b' : COL[i % COL.length]) + '"></i></div><small>' + go(e.cur) + ' / ' + go(e.max) + ' · ' + (EN ? 'left ' : 'reste ') + go(Math.max(0, (e.max || 0) - (e.cur || 0))) + '</small></td>' +
        '<td>' + go(e.peak) + '</td><td>' + (e.throttled || 0) + '</td><td' + (e.oom ? ' style="color:#c33;font-weight:700"' : '') + '>' + (e.oom || 0) + '</td></tr>';
    });
    h += '<tr><td><span class="dot" style="background:#9aa0aa"></span></td><td><b>' + (EN ? 'Brigitte panel' : 'Panel Brigitte') + '</b></td><td>—</td><td>—</td><td><small>' + go(s.panel) + '</small></td><td></td><td></td><td></td></tr></table></div>';
    var sy = d.sys; h += '<p class="foot-note">' + (EN ? 'Whole server: ' : 'Serveur entier : ') + go(sy.total - sy.avail) + ' / ' + go(sy.total) + (EN ? ' used, ' : ' utilisés, ') + go(sy.avail) + (EN ? ' available' : ' disponibles') + ' · swap ' + go(sy.swapTotal - sy.swapFree) + ' / ' + go(sy.swapTotal) + ' · ' + new Date(d.at).toLocaleTimeString() + '</p>';
    box.innerHTML = h;
  }
  function tick() { var x = new XMLHttpRequest(); x.open('GET', U); x.onload = function () { try { render(JSON.parse(x.responseText)); } catch (e) { } }; x.send(); }
  tick(); setInterval(tick, 2000);
})();
