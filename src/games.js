// Spiele aus der BGG-GeekList automatisch übernehmen: Daten über die BGG-XML-API (thing, stats=1) holen und in D1 speichern.
import { decodeXml } from './bgg.js';

const attr = (s, re) => { const m = re.exec(s); return m ? decodeXml(m[1]) : null; };
const num = (v) => (v == null || v === '' || isNaN(Number(v)) ? 0 : Number(v));

// "1,2,3,5+" -> "1-3,5+"  (Format wie in der Seite: Bereiche, letzter Wert evtl. mit +)
function ranges(list) {
  const nums = [...new Set(list.map((x) => x.n))].sort((a, b) => a - b);
  const plus = list.find((x) => x.plus);
  const out = []; let i = 0;
  while (i < nums.length) {
    let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    const isPlus = plus && nums[j] === plus.n;
    out.push(nums[i] === nums[j] ? nums[i] + (isPlus ? '+' : '') : nums[i] + '-' + nums[j] + (isPlus ? '+' : ''));
    i = j + 1;
  }
  return out.join(',');
}

const SUB = { strategygames: 'S', familygames: 'F', thematic: 'T', partygames: 'P', abstracts: 'A', childrensgames: 'K', wargames: 'W' };

export function parseThings(xml) {
  const games = [];
  for (const m of xml.matchAll(/<item\b([^>]*)>([\s\S]*?)<\/item>/g)) {
    const head = m[1], b = m[2];
    const id = +(attr(head, /\bid="(\d+)"/) || 0), type = attr(head, /\btype="([^"]+)"/);
    const name = attr(b, /<name\b[^>]*\btype="primary"[^>]*\bvalue="([^"]*)"/) || attr(b, /<name\b[^>]*\bvalue="([^"]*)"/);
    if (!id || !name) continue;
    const bestL = [], recL = [];
    const poll = /<poll\b[^>]*name="suggested_numplayers"[\s\S]*?<\/poll>/.exec(b);
    if (poll) {
      for (const r of poll[0].matchAll(/<results\b[^>]*numplayers="([^"]+)"[^>]*>([\s\S]*?)<\/results>/g)) {
        const plus = r[1].endsWith('+'), n = parseInt(r[1], 10);
        if (!n) continue;
        const v = (label) => num(attr(r[2], new RegExp('<result\\b[^>]*value="' + label + '"[^>]*numvotes="(\\d+)"')));
        const best = v('Best'), rec = v('Recommended'), not = v('Not Recommended');
        if (best + rec + not === 0) continue;
        if (best >= rec && best >= not && best > 0) bestL.push({ n, plus });
        if (best + rec > not) recL.push({ n, plus });
      }
    }
    // BGG-Umfrage „Language Dependence“: Stufe mit den meisten Stimmen, 0 = kein Text nötig … 4 = unspielbar in anderer Sprache, -1 = keine Stimmen.
    let ld = -1, ldMax = 0;
    const lp = /<poll\b[^>]*name="language_dependence"[\s\S]*?<\/poll>/.exec(b);
    if (lp) for (const r of lp[0].matchAll(/<result\b[^>]*>/g)) {
      const lv = num(attr(r[0], /\blevel="(\d+)"/)), nv = num(attr(r[0], /\bnumvotes="(\d+)"/));
      if (lv >= 1 && lv <= 5 && nv > ldMax) { ldMax = nv; ld = lv - 1; }
    }
    const ranks = [...b.matchAll(/<rank\b[^>]*\bname="([^"]+)"[^>]*\bvalue="([^"]*)"/g)];
    const rankV = ranks.find((x) => x[1] === 'boardgame');
    const types = ranks.filter((x) => SUB[x[1]] && /^\d+$/.test(x[2])).map((x) => SUB[x[1]]).join('');
    const links = (t) => [...b.matchAll(new RegExp('<link\\b[^>]*type="' + t + '"[^>]*>', 'g'))].map((x) => ({ id: +attr(x[0], /\bid="(\d+)"/), v: attr(x[0], /\bvalue="([^"]*)"/), inbound: /inbound="true"/.test(x[0]) }));
    const img = /<image>\s*([^<\s]+)\s*<\/image>/.exec(b);
    const thumb = /<thumbnail>\s*([^<\s]+)\s*<\/thumbnail>/.exec(b) || /<image>\s*([^<\s]+)\s*<\/image>/.exec(b);
    const t1 = num(attr(b, /<minplaytime\b[^>]*value="(\d+)"/)) || num(attr(b, /<playingtime\b[^>]*value="(\d+)"/));
    const t2 = num(attr(b, /<maxplaytime\b[^>]*value="(\d+)"/)) || t1;
    games.push({
      id, n: name, y: num(attr(b, /<yearpublished\b[^>]*value="(-?\d+)"/)) || null,
      p1: num(attr(b, /<minplayers\b[^>]*value="(\d+)"/)) || 1, p2: num(attr(b, /<maxplayers\b[^>]*value="(\d+)"/)) || 1,
      t1, t2: t2 === t1 ? 0 : t2, a: num(attr(b, /<minage\b[^>]*value="(\d+)"/)),
      r: Math.round(num(attr(b, /<average\b[^>]*value="([\d.]+)"/)) * 100) / 100, br: Math.round(num(attr(b, /<bayesaverage\b[^>]*value="([\d.]+)"/)) * 100) / 100,
      u: num(attr(b, /<usersrated\b[^>]*value="(\d+)"/)), w: Math.round(num(attr(b, /<averageweight\b[^>]*value="([\d.]+)"/)) * 100) / 100,
      rank: rankV && /^\d+$/.test(rankV[2]) ? +rankV[2] : 0, best: ranges(bestL), rec: ranges(recL), ld,
      cats: links('boardgamecategory').map((x) => x.v), mechs: links('boardgamemechanic').map((x) => x.v),
      des: (links('boardgamedesigner')[0] || {}).v || '', exp: type === 'boardgameexpansion' ? 1 : 0,
      base: (links('boardgameexpansion').find((x) => x.inbound) || {}).id || 0, types, thumb: thumb ? thumb[1] : '', img: img ? img[1] : '',
    });
  }
  return games;
}

const headers = (env) => ({ Authorization: 'Bearer ' + env.BGG_TOKEN, 'User-Agent': 'n3-spiele/1.0 (Nerd Nexus Nuernberg, non-commercial)', Accept: 'application/xml' });

export async function fetchThings(env, ids, tries = 4) {
  let res;
  for (let i = 0; i < tries; i++) {
    res = await fetch('https://boardgamegeek.com/xmlapi2/thing?stats=1&id=' + ids.join(','), { headers: headers(env) });
    if (res.status !== 202 && res.status !== 429) break;
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  if (res.status === 202 || res.status === 429) throw Object.assign(new Error('busy'), { code: 'bgg_busy' });
  if (!res.ok) throw Object.assign(new Error('bgg ' + res.status), { code: 'bgg_error' });
  return parseThings(await res.text());
}

let tableOk = false;
export async function ensureExtra(env) {
  if (tableOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS extra_games (id INTEGER PRIMARY KEY, data TEXT NOT NULL, thumb TEXT NOT NULL DEFAULT \'\', updated_at TEXT NOT NULL)').run();
  tableOk = true;
}

// IDs der fest eingebauten Spiele (aus der ausgelieferten Seite).
let builtIn = null;
async function builtInIds(env) {
  if (builtIn) return builtIn;
  const res = await env.ASSETS.fetch(new Request('https://assets.local/index.html'));
  const m = /<script type="application\/json" id="gameData">([\s\S]*?)<\/script>/.exec(await res.text());
  builtIn = new Set(JSON.parse(m[1]).g.map((x) => x[0]));
  return builtIn;
}

// Alle Club-Spiele (eingebaut + übernommen) als { gameId, game, year } für die Suche im Discord-Bot.
export async function clubGameList(env) {
  const out = [];
  try {
    const res = await env.ASSETS.fetch(new Request('https://assets.local/index.html'));
    const m = /<script type="application\/json" id="gameData">([\s\S]*?)<\/script>/.exec(await res.text());
    JSON.parse(m[1]).g.forEach((x) => out.push({ gameId: x[0], game: x[1], year: x[2] || null }));
  } catch { /* Seite nicht lesbar */ }
  await ensureExtra(env);
  (await env.DB.prepare('SELECT id, data FROM extra_games').all()).results.forEach((r) => { try { const d = JSON.parse(r.data); out.push({ gameId: r.id, game: d.n, year: d.y || null }); } catch { /* kaputt */ } });
  return out;
}

// Steht ein Spiel (BGG-ID) in der Club-Sammlung (eingebaut oder aus der GeekList übernommen)?
export async function inClub(env, id) {
  if (!id) return false;
  try { if ((await builtInIds(env)).has(id)) return true; } catch { /* Seite nicht lesbar: nur D1 prüfen */ }
  await ensureExtra(env);
  return !!(await env.DB.prepare('SELECT 1 FROM extra_games WHERE id = ?1').bind(id).first());
}

// Fehlende GeekList-Einträge von BGG holen und speichern. Gibt die Anzahl neu übernommener Spiele zurück.
export async function syncExtras(env) {
  if (!env.BGG_TOKEN) throw Object.assign(new Error('no_token'), { code: 'no_token' });
  await ensureExtra(env);
  const gl = await env.DB.prepare("SELECT value FROM config WHERE key = 'geeklist'").first();
  if (!gl) return 0;
  const items = JSON.parse(gl.value).items;
  const known = new Set(await builtInIds(env));
  (await env.DB.prepare('SELECT id FROM extra_games').all()).results.forEach((r) => known.add(r.id));
  const missing = [...new Set(items.map((i) => i.id))].filter((id) => !known.has(id)).slice(0, 40);
  let added = 0;
  for (let i = 0; i < missing.length; i += 20) {
    const games = await fetchThings(env, missing.slice(i, i + 20));
    for (const g of games) {
      const { thumb, ...data } = g;
      await env.DB.prepare('INSERT INTO extra_games(id, data, thumb, updated_at) VALUES(?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET data = excluded.data, thumb = excluded.thumb, updated_at = excluded.updated_at')
        .bind(g.id, JSON.stringify(data), thumb, new Date().toISOString()).run();
      added++;
    }
  }
  return added;
}

// BGG-Komplexität (Gewicht 1–5) von Gastspielen, die weder in der Sammlung noch übernommen sind (für die Statistik).
// Gemerkt in D1; 0 = BGG kennt keinen Wert (nicht erneut fragen). Fehlende werden höchstens 20 pro Aufruf nachgeholt.
let weightsOk = false;
async function ensureWeights(env) {
  if (weightsOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS game_weights (id INTEGER PRIMARY KEY, w REAL NOT NULL, updated_at TEXT NOT NULL)').run();
  weightsOk = true;
}
export async function listGuestWeights(env) {
  await ensureWeights(env);
  const { results } = await env.DB.prepare('SELECT id, w FROM game_weights WHERE w > 0').all();
  const out = {}; results.forEach((r) => { out[r.id] = r.w; });
  return out;
}
export async function fillGuestWeights(env, max = 20) {
  if (!env.BGG_TOKEN) return 0;
  await ensureWeights(env); await ensureExtra(env);
  const { results } = await env.DB.prepare('SELECT DISTINCT p.game_id AS id FROM plays p WHERE p.guest = 1 AND p.game_id > 0 AND p.game_id NOT IN (SELECT id FROM game_weights) AND p.game_id NOT IN (SELECT id FROM extra_games)').all();
  let built = new Set(); try { built = await builtInIds(env); } catch { /* Seite nicht lesbar */ }
  const missing = results.map((r) => r.id).filter((id) => !built.has(id)).slice(0, max);
  if (!missing.length) return 0;
  const games = await fetchThings(env, missing), now = new Date().toISOString(), got = new Map(games.map((g) => [g.id, g.w || 0]));
  for (const id of missing) await env.DB.prepare('INSERT OR REPLACE INTO game_weights(id, w, updated_at) VALUES(?1, ?2, ?3)').bind(id, got.get(id) || 0, now).run();
  return missing.length;
}

// BGG-Profil (für das Radar) von Gastspielen in der Stammtisch-Abstimmung und in geplanten Runden.
// Nur IDs, die in aktuellen Stimmen oder kommenden Runden stehen; gemerkt in D1 (leer = BGG kennt das Spiel nicht), nach 30 Tagen neu.
let profOk = false;
async function ensureProfiles(env) {
  if (profOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS game_profiles (id INTEGER PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL)').run();
  profOk = true;
}
export async function guestProfiles(env, ids, fetchMax = 20, anyId = false) {
  await ensureProfiles(env);
  const want = [...new Set(ids.map(Number).filter((x) => Number.isInteger(x) && x > 0))].slice(0, 60);
  if (!want.length) return {};
  const since = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10), q = want.map(() => '?').join(',');
  const okIds = new Set();
  for (const sql of [`SELECT DISTINCT game_id AS id FROM votes WHERE day >= ? AND game_id IN (${q})`, `SELECT DISTINCT game_id AS id FROM parties WHERE date >= ? AND game_id IN (${q})`]) {
    try { const { results } = await env.DB.prepare(sql).bind(since, ...want).all(); results.forEach((r) => okIds.add(Number(r.id))); } catch { /* Tabelle fehlt noch */ }
  }
  for (const sql of [`SELECT DISTINCT game_id AS id FROM event_picks WHERE game_id IN (${q})`, `SELECT DISTINCT game_id AS id FROM event_games WHERE game_id IN (${q})`, `SELECT DISTINCT game_id AS id FROM wanted WHERE status = 'open' AND game_id IN (${q})`]) {
    try { const { results } = await env.DB.prepare(sql).bind(...want).all(); results.forEach((r) => okIds.add(Number(r.id))); } catch { /* Tabelle fehlt noch */ }
  }
  const list = anyId ? want.slice(0, 3) : want.filter((x) => okIds.has(x));
  if (!list.length) return {};
  const { results } = await env.DB.prepare(`SELECT id, data, updated_at FROM game_profiles WHERE id IN (${list.map(() => '?').join(',')})`).bind(...list).all();
  const have = new Map(results.map((r) => [Number(r.id), r])), old = new Date(Date.now() - 30 * 864e5).toISOString();
  // Ohne Spielerzahl (ältere Einträge) gilt ein Profil als veraltet.
  const missing = list.filter((x) => !have.has(x) || have.get(x).updated_at < old || !/"p2"/.test(have.get(x).data || '')).slice(0, fetchMax);
  if (missing.length && env.BGG_TOKEN) {
    try {
      const games = await Promise.race([fetchThings(env, missing, 2), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 8000))]);
      const got = new Map(games.map((g) => [g.id, g])), now = new Date().toISOString();
      for (const id of missing) {
        const g = got.get(id), d = g ? JSON.stringify({ r: g.r, w: g.w, u: g.u, rec: g.rec, t1: g.t1, t2: g.t2, ld: g.ld, p1: g.p1, p2: g.p2 }) : '{}';
        await env.DB.prepare('INSERT OR REPLACE INTO game_profiles(id, data, updated_at) VALUES(?1, ?2, ?3)').bind(id, d, now).run();
        have.set(id, { id, data: d });
      }
    } catch (e) { console.log('guest profiles failed', e.code || e.message); }
  }
  const out = {};
  for (const [id, r] of have) { const d = JSON.parse(r.data); if (d && (d.r > 0 || d.p2 > 0)) out[id] = d; }
  return out;
}

export async function listExtras(env) {
  await ensureExtra(env);
  const { results } = await env.DB.prepare('SELECT data FROM extra_games ORDER BY id').all();
  return results.map((r) => JSON.parse(r.data));
}

// Cover: gleiche Herkunft wie die Seite, damit der Browser keine Drittanbieter anspricht (Edge-Cache).
// Reihenfolge: eingebautes Cover der Sammlung -> übernommenes Spiel (D1) -> Vorschaubild von BGG (für Gastspiele, 30 Tage gemerkt).
export async function coverResponse(env, ctx, id, big = false) {
  const cache = caches.default, key = new Request('https://cache.invalid/cover/' + id + (big ? '-big' : ''));
  const hit = await cache.match(key); if (hit) return hit;
  const done = (res, maxAge) => {
    const out = new Response(res.body, { headers: { 'content-type': res.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=' + maxAge } });
    ctx.waitUntil(cache.put(key, out.clone()));
    return out;
  };
  if (big && env.BGG_TOKEN) {
    // Große Version (für Discord): Originalbild von BGG in mittlerer Größe; bei Problemen weiter unten das kleine Cover.
    try {
      const g = (await fetchThings(env, [id], 1))[0], img = g && (g.img || g.thumb);
      if (img) {
        for (const cand of [img.replace('__original', '__itemrep'), img]) {
          const u = new URL(cand);
          if (u.protocol !== 'https:' || !/(^|\.)geekdo-images\.com$/.test(u.hostname)) continue;
          const res = await fetch(u.toString(), { headers: { 'User-Agent': 'n3-spiele/1.0' } });
          if (res.ok) return done(res, 2592000);
        }
      }
    } catch { /* kleines Cover verwenden */ }
  }
  for (const ext of ['jpg', 'png']) {
    const a = await env.ASSETS.fetch(new Request(`https://assets.local/covers/${id}.${ext}`));
    if (a.ok) return done(a, big ? 3600 : 604800);
  }
  await ensureExtra(env);
  const row = await env.DB.prepare('SELECT thumb FROM extra_games WHERE id = ?1').bind(id).first();
  let url = row && row.thumb;
  if (!url && env.BGG_TOKEN) {
    try { const g = (await fetchThings(env, [id]))[0]; url = g && g.thumb; } catch { /* kein Bild */ }
  }
  if (!url) return new Response('not found', { status: 404 });
  let u; try { u = new URL(url); } catch { return new Response('bad', { status: 404 }); }
  if (u.protocol !== 'https:' || !/(^|\.)geekdo-images\.com$/.test(u.hostname)) return new Response('forbidden', { status: 403 });
  const res = await fetch(u.toString(), { headers: { 'User-Agent': 'n3-spiele/1.0' } });
  if (!res.ok) return new Response('upstream', { status: 502 });
  return done(res, 2592000);
}

// Bild vorab laden, damit es im Cache liegt, wenn Discord es abruft.
export async function warmCover(env, id) {
  const pending = [];
  await coverResponse(env, { waitUntil: (p) => pending.push(p) }, id, true);
  await Promise.allSettled(pending);
}

// Höchste Spielerzahl laut BGG (gespeichertes Profil), sonst null. Für die Obergrenze der Mindestzahl.
export async function bggMaxPlayers(env, gameId) {
  if (!(gameId > 0)) return null;
  try { const pr = await env.DB.prepare('SELECT data FROM game_profiles WHERE id = ?1').bind(gameId).first(); const d = pr ? JSON.parse(pr.data) : {}; return d.p2 > 0 ? d.p2 : null; } catch { return null; }
}

// Spielerzahl-Spanne prüfen: BGG-Min <= Min <= Max <= BGG-Max. BGG-Werte aus dem gespeicherten Profil, sonst vom Client
// gemeldet (Sammlungsspiele kennt nur die Seite); leer = BGG-Angabe. Antwort { min, max } oder { err: { error:'bad_range', lo, hi } }.
export async function checkPlayerRange(env, gameId, b) {
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Math.round(Number(v)) : NaN);
  let lo = 1, hi = 99;
  if (gameId > 0) { try { const pr = await env.DB.prepare('SELECT data FROM game_profiles WHERE id = ?1').bind(gameId).first(); const d = pr ? JSON.parse(pr.data) : {}; if (d.p1 > 0) lo = d.p1; if (d.p2 > 0) hi = d.p2; } catch { /* ohne Profil */ } }
  const cl = num(b.bmin), ch = num(b.bmax ?? b.max_bgg);
  if (cl > lo) lo = cl; if (ch > 0 && ch < hi) hi = ch;
  const min = num(b.min), max = num(b.maxp);
  const bad = Number.isNaN(min) || Number.isNaN(max) || (min != null && (min < lo || min > hi)) || (max != null && (max < lo || max > hi)) || (min != null && max != null && min > max);
  return bad ? { err: { error: 'bad_range', lo, hi } } : { min, max };
}
