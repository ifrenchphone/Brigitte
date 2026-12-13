'use strict';
// Interpréteur des requêtes GraphQL de Facebook iOS 11.0 (format 2014) — Brigitte, leo vza.
// Les requêtes viennent de GraphQLQueries.data (dans l'app) ; l'app n'envoie que query_id + friendly name + query_params.
const fs = require('fs');

function loadQueries(file) {
  const s = fs.readFileSync(file, 'utf8'), items = {};
  const re = /(Query|QueryFragment|Mutation) (\w+)(?: : (\w+))? \{/g; let m;
  while ((m = re.exec(s))) {
    let i = m.index + m[0].length - 1, d = 0, start = i;
    for (; ; i++) { const c = s[i]; if (c === '{') d++; else if (c === '}') { d--; if (!d) break; } }
    items[m[2]] = { kind: m[1], type: m[3] || null, body: s.slice(start + 1, i) };
  }
  return items;
}

// Analyse « a,b.call(x).call2(y) as alias{...},@Frag » -> [{name, calls:[{n,args}], alias, sel}|{spread}]
function parseSel(src, params) {
  let i = 0;
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const ident = () => { ws(); const m = /^[\w$]+/.exec(src.slice(i)); if (!m) throw new Error('ident at ' + i + ': ' + src.slice(i, i + 40)); i += m[0].length; return m[0]; };
  const args = () => { // after '(' up to matching ')'
    let d = 1, start = i; for (; d; i++) { if (src[i] === '(') d++; else if (src[i] === ')') d--; }
    const raw = src.slice(start, i - 1).trim();
    return raw === '' ? [] : raw.split(',').map(a => { a = a.trim(); const p = /^<(\w+)>$/.exec(a); return p ? (params && p[1] in params ? params[p[1]] : null) : a; });
  };
  function list() {
    const out = [];
    for (; ;) {
      ws(); if (i >= src.length || src[i] === '}') break;
      if (src[i] === ',') { i++; continue; }
      if (src[i] === '@') { i++; out.push({ spread: ident() }); continue; }
      const f = { name: ident(), calls: [], alias: null, sel: null };
      for (; ;) {
        ws();
        if (src[i] === '(') { i++; const a = args(); if (!f.calls.length && !f.rootArgs) f.rootArgs = a; else f.calls[f.calls.length - 1].args = a; continue; }
        if (src[i] === '.') { i++; f.calls.push({ n: ident(), args: [] }); continue; }
        break;
      }
      ws();
      if (src.slice(i, i + 3) === 'as ') { i += 3; f.alias = ident(); ws(); }
      if (src[i] === '{') { i++; f.sel = list(); ws(); i++; }
      out.push(f);
    }
    return out;
  }
  return list();
}

// Aplatit les fragments (@X) d'une sélection, en gardant le type du fragment (pour __type__)
function flatten(sel, Q, params, type) {
  const out = [];
  for (const f of sel) {
    if (f.spread) { const fr = Q[f.spread]; if (fr) out.push(...flatten(parseSel(fr.body, params), Q, params, fr.type || type)); continue; }
    out.push({ ...f, sel: f.sel ? flatten(f.sel, Q, params, null) : null, ptype: type });
  }
  // fusion des champs de même clé
  const by = new Map();
  for (const f of out) {
    const k = f.alias || f.name; const cur = by.get(k);
    if (!cur) by.set(k, { ...f }); else if (f.sel) cur.sel = (cur.sel || []).concat(f.sel);
  }
  return [...by.values()];
}

// resolve(sel, obj, ctx) : obj = source de données (fonction ou objet) -> JSON demandé
function resolve(sel, src, ctx) {
  const o = {};
  for (const f of sel) {
    const key = f.alias || f.name;
    const v = typeof src === 'function' ? src(f, ctx) : (src ? src[f.name] : undefined);
    o[key] = shape(f, v, ctx);
  }
  return o;
}
function shape(f, v, ctx) {
  if (v === undefined || v === null) return null;
  if (!f.sel) return v;
  if (Array.isArray(v)) return v.map(x => resolve(f.sel, x, ctx));
  return resolve(f.sel, v, ctx);
}

module.exports = { loadQueries, parseSel, flatten, resolve };
