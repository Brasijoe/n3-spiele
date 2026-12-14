// Anonym erscheinen: Wer möchte, wird auf der Webseite (und in Bot-Posts) unter einem zufälligen Namen gezeigt.
// Der Name (members.alias) wird einmal ausgelost, ist eindeutig und bleibt fest, auch wenn man die Option aus- und wieder einschaltet.
// Gespeichert wird überall der öffentliche Name (alias bei members.anon = 1); beim Umschalten werden bestehende Einträge umgeschrieben.
// Die eigene Seite zeigt den echten Namen (der Browser ersetzt den eigenen Alias, siehe public/index.html).
// Discord-IDs anonymer Personen tauchen in öffentlichen Antworten nicht auf (pubKey statt 'd<ID>' in Runden).
//
// Namens-Frage: Bei der ersten Anmeldung (Webseite mit Discord oder /code) und beim ersten Kontakt mit dem Bot wird gefragt:
// „Discord-Namen zeigen“ oder „Anonym erscheinen“. Bis zur Antwort (members.name_set IS NULL) gilt man als anonym (anon = 1).
// Wer schon vorher Einträge hatte, wird beim ersten Kontakt oder vom 20-Minuten-Zeitplan (sweepUnanswered) umgeschrieben.
// ANON_DEFAULT=0 (nur für alte lokale Tests) schaltet das ab: dann gilt wie früher der Discord-Name, bis man „Anonym“ wählt.

const ADJ = ['Listiger', 'Flinker', 'Mutiger', 'Schlauer', 'Kühner', 'Stiller', 'Fröhlicher', 'Wilder', 'Weiser', 'Tapferer', 'Grüner', 'Blauer', 'Roter', 'Goldener',
  'Silberner', 'Geheimer', 'Rätselhafter', 'Glücklicher', 'Gewitzter', 'Munterer', 'Neugieriger', 'Gelassener', 'Verwegener', 'Funkelnder', 'Schelmischer', 'Taktischer',
  'Würfelnder', 'Grübelnder', 'Planender', 'Träumender', 'Leiser', 'Schneller', 'Bunter', 'Edler', 'Kluger', 'Lustiger'];
const NOUN = ['Dachs', 'Fuchs', 'Igel', 'Biber', 'Otter', 'Rabe', 'Kauz', 'Luchs', 'Wolf', 'Bär', 'Hase', 'Falke', 'Adler', 'Marder', 'Elch', 'Würfel', 'Meeple', 'Drache',
  'Greif', 'Kobold', 'Zwerg', 'Ritter', 'Magier', 'Pirat', 'Baron', 'Barde', 'Händler', 'Entdecker', 'Alchemist', 'Golem', 'Waschbär', 'Pinguin', 'Kranich', 'Uhu', 'Steinbock', 'Hamster'];

const enc = new TextEncoder();
const hexOf = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const pick = (a) => a[crypto.getRandomValues(new Uint32Array(1))[0] % a.length];

// SQL-Ausdruck für den öffentlichen Namen aus einer members-Zeile mit Alias `m`.
export const PUB_SQL = "CASE WHEN m.anon = 1 AND m.alias IS NOT NULL THEN m.alias ELSE m.name END";
export const pubOf = (m) => (m && m.anon && m.alias ? m.alias : (m && m.name) || '');

// Neuen, eindeutigen Namen auslosen (36 × 36 Kombinationen, danach mit Zahl).
export async function newAlias(env) {
  for (let i = 0; i < 40; i++) {
    const a = pick(ADJ) + ' ' + pick(NOUN) + (i >= 20 ? ' ' + (2 + (crypto.getRandomValues(new Uint16Array(1))[0] % 98)) : '');
    if (!(await env.DB.prepare('SELECT 1 FROM members WHERE alias = ?1').bind(a).first())) return a;
  }
  return 'Anonym ' + hexOf(crypto.getRandomValues(new Uint8Array(3)));
}

// Geheimes Salz (einmal erzeugt, in config), damit sich Discord-IDs nicht aus dem öffentlichen Schlüssel zurückrechnen lassen.
let salt = null;
async function getSalt(env) {
  if (salt) return salt;
  let row = await env.DB.prepare("SELECT value FROM config WHERE key = 'anon_salt'").first();
  if (!row) {
    await env.DB.prepare("INSERT INTO config(key, value) VALUES('anon_salt', ?1) ON CONFLICT(key) DO NOTHING").bind(hexOf(crypto.getRandomValues(new Uint8Array(16)))).run();
    row = await env.DB.prepare("SELECT value FROM config WHERE key = 'anon_salt'").first();
  }
  return (salt = row.value);
}
// Öffentlicher Schlüssel einer anonymen Person in Runden (statt 'd<Discord-ID>'); passt zu KEY_RE in index.js.
export async function anonKey(env, discordId) {
  return 'a' + hexOf(await crypto.subtle.digest('SHA-256', enc.encode((await getSalt(env)) + ':' + discordId))).slice(0, 20);
}
export const isAnonKey = (k) => /^a[0-9a-f]{20}$/.test(String(k || ''));
// Discord-ID -> öffentlicher Schlüssel, für alle anonymen Personen.
export async function anonKeys(env) {
  const { results } = await env.DB.prepare('SELECT discord_id FROM members WHERE anon = 1').all();
  const map = new Map();
  for (const r of results) map.set(r.discord_id, await anonKey(env, r.discord_id));
  return map;
}
// Discord-IDs -> öffentlicher Name, nur für anonyme Personen (für Namen, die aus Discord-Daten kommen).
// realNames (optional, Map ID -> Discord-Name): Wer noch nicht bekannt ist, wird angelegt und erscheint bis zur Antwort anonym.
export async function anonNames(env, ids, realNames) {
  const out = new Map(); ids = [...new Set(ids.filter(Boolean).map(String))].slice(0, 90);
  if (realNames && anonDefault(env)) for (const id of ids) if (realNames.get(id)) await defaultAnon(env, id, realNames.get(id), null);
  if (!ids.length) return out;
  const { results } = await env.DB.prepare(`SELECT discord_id, alias FROM members WHERE anon = 1 AND alias IS NOT NULL AND discord_id IN (${ids.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...ids).all();
  for (const r of results) out.set(r.discord_id, r.alias);
  return out;
}

// Runden-Ausgabe: Discord-IDs anonymer Personen durch den öffentlichen Schlüssel ersetzen.
export function maskParty(o, keys) {
  if (!keys.size) return o;
  const att = {};
  for (const [k, v] of Object.entries(o.attendees || {})) {
    // 'd<ID>' wird zum öffentlichen Schlüssel; zufällige Web-Schlüssel bleiben (der Browser kennt sie), nur did fällt weg.
    const id = String((v && v.did) || (/^d\d+$/.test(k) ? k.slice(1) : ''));
    if (id && keys.has(id)) { const { did, ...rest } = v || {}; att[/^d\d+$/.test(k) ? keys.get(id) : k] = rest; } else att[k] = v;
  }
  o.attendees = att;
  o.waitlist = (o.waitlist || []).map((e) => (/^d\d+$/.test(e.k) && keys.has(e.k.slice(1)) ? { ...e, k: keys.get(e.k.slice(1)) } : e));
  return o;
}

// Ganzes Wort/ganzen Namen ersetzen (nicht „Jo“ in „Johanna“).
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function swapName(text, from, to) {
  if (text == null || !from || from === to) return text;
  return String(text).replace(new RegExp('(?<![\\p{L}\\p{N}])' + escRe(from) + '(?![\\p{L}\\p{N}])', 'gu'), to);
}
// Freitext, den der Browser zurückschickt (er zeigt dem Nutzer den eigenen echten Namen): wieder auf den Alias stellen.
export const hideReal = (text, member) => (member && member.anon && member.alias && member.realName ? swapName(text, member.realName, member.alias) : text);

export const anonDefault = (env) => String(env.ANON_DEFAULT == null ? '1' : env.ANON_DEFAULT) !== '0';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date());

// Fester Alias einer Person (beim ersten Mal ausgelost). Gibt null zurück, wenn es die Person (noch) nicht gibt.
export async function ensureAlias(env, id) {
  const get = async () => ((await env.DB.prepare('SELECT alias FROM members WHERE discord_id = ?1').bind(String(id)).first()) || {}).alias || null;
  let alias = await get();
  for (let t = 0; t < 5 && !alias; t++) {
    const a = await newAlias(env);
    const r = await env.DB.prepare('UPDATE members SET alias = ?1 WHERE discord_id = ?2 AND alias IS NULL').bind(a, String(id)).run().catch(() => null); // eindeutiger Index
    alias = r && r.meta.changes ? a : await get();
  }
  return alias;
}

// Noch nicht geantwortet -> anonym. Legt die Person bei Bedarf an (realName = Discord-Name, z. B. aus einem Bot-Kontakt).
// Gibt { alias, touched } zurück, wenn sich etwas geändert hat (touched = kommende Runden, deren Discord-Post neu muss), sonst null.
export async function defaultAnon(env, id, realName, roles) {
  if (!anonDefault(env) || !id) return null;
  id = String(id);
  const sel = () => env.DB.prepare('SELECT discord_id, name, anon, alias, name_set FROM members WHERE discord_id = ?1').bind(id).first();
  let m = await sel();
  if (!m) {
    if (!realName) return null;
    // Ohne /code gibt es keinen Code: Platzhalter-Hash, der zu keinem Code passt (wie bei „Mit Discord anmelden“).
    await env.DB.prepare('INSERT INTO members(discord_id, name, code_hash, blocked, created_at, checked_at, roles) VALUES(?1, ?2, ?3, 0, ?4, 0, ?5) ON CONFLICT(discord_id) DO NOTHING')
      .bind(id, String(realName).slice(0, 40), 'none:' + hexOf(crypto.getRandomValues(new Uint8Array(16))), new Date().toISOString(), roles || null).run();
    m = await sel(); if (!m) return null;
  }
  if (m.name_set || m.anon) return null;
  const alias = await ensureAlias(env, id); if (!alias) return null;
  const r = await env.DB.prepare('UPDATE members SET anon = 1 WHERE discord_id = ?1 AND anon = 0 AND name_set IS NULL').bind(id).run();
  if (!r.meta.changes) return null;
  return { alias, touched: await renameEverywhere(env, id, m.name, alias, today()) };
}

// Antwort auf die Namens-Frage (oder späteres Umschalten): on = anonym. Gibt { alias, name, touched } zurück (null: unbekannt).
export async function setAnon(env, id, on) {
  id = String(id);
  const m = await env.DB.prepare('SELECT discord_id, name, anon FROM members WHERE discord_id = ?1').bind(id).first();
  if (!m) return null;
  const alias = await ensureAlias(env, id); if (!alias) return null;
  await env.DB.prepare('UPDATE members SET anon = ?1, name_set = ?2 WHERE discord_id = ?3').bind(on ? 1 : 0, new Date().toISOString(), id).run();
  const touched = !!m.anon !== on ? await renameEverywhere(env, id, on ? m.name : alias, on ? alias : m.name, today()) : [];
  return { alias, name: m.name, touched };
}

// Zeitplan: Personen ohne Antwort anonym machen, die noch mit Namen gespeichert sind: Mitglieder-Einträge mit anon = 0 und
// Discord-Nutzer, die nur in Runden, Partien, Abstimmungen usw. vorkommen (z. B. aus der Zeit vor der Namens-Frage).
// Höchstens n Personen pro Lauf. onTouched(ids) bekommt die kommenden Runden, deren Discord-Post neu muss.
export async function sweepUnanswered(env, n = 10, onTouched) {
  if (!anonDefault(env)) return 0;
  const DB = env.DB, has = async (t) => !!(await DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1").bind(t).first());
  const todo = new Map();
  for (const r of (await DB.prepare('SELECT discord_id, name FROM members WHERE anon = 0 AND name_set IS NULL LIMIT ?1').bind(n).all()).results) todo.set(r.discord_id, r.name);
  if (todo.size < n) {
    const found = new Map(), add = (id, name) => { id = String(id || ''); if (/^\d{1,25}$/.test(id) && !found.has(id) && name) found.set(id, String(name)); };
    for (const p of (await DB.prepare('SELECT host, host_discord, attendees, waitlist FROM parties').all()).results) {
      add(p.host_discord, p.host);
      for (const [k, v] of Object.entries(J(p.attendees, {}))) if (v) add(v.did || (/^d\d+$/.test(k) ? k.slice(1) : ''), v.name);
      for (const e of J(p.waitlist, [])) if (e) add(e.did || (/^d\d+$/.test(e.k || '') ? e.k.slice(1) : ''), e.name);
    }
    for (const p of (await DB.prepare('SELECT by_discord, logged_by FROM plays WHERE by_discord IS NOT NULL').all()).results) add(p.by_discord, p.logged_by);
    if (await has('votes')) for (const v of (await DB.prepare('SELECT discord_id, name FROM votes').all()).results) add(v.discord_id, v.name);
    if (await has('wanted')) for (const w of (await DB.prepare('SELECT req_discord, req_name, finder_discord, finder_name, interested FROM wanted').all()).results) {
      add(w.req_discord, w.req_name); add(w.finder_discord, w.finder_name); for (const x of J(w.interested, [])) if (x) add(x.id, x.name);
    }
    if (await has('bring_requests')) for (const b of (await DB.prepare('SELECT req_discord, req_name FROM bring_requests').all()).results) add(b.req_discord, b.req_name);
    if (await has('campaigns')) for (const c of (await DB.prepare('SELECT host_discord, host_name, players, invited FROM campaigns').all()).results) {
      add(c.host_discord, c.host_name);
      for (const [k, v] of Object.entries(J(c.players, {}))) if (v) add(k, v.name);
      for (const x of J(c.invited, [])) if (x) add(x.id, x.name);
    }
    const ids = [...found.keys()], known = new Set();
    for (let i = 0; i < ids.length; i += 90) {
      const part = ids.slice(i, i + 90);
      for (const r of (await DB.prepare(`SELECT discord_id FROM members WHERE discord_id IN (${part.map((_, j) => '?' + (j + 1)).join(',')})`).bind(...part).all()).results) known.add(r.discord_id);
    }
    for (const id of ids) { if (todo.size >= n) break; if (!known.has(id)) todo.set(id, found.get(id)); }
  }
  let done = 0;
  for (const [id, name] of todo) {
    const r = await defaultAnon(env, id, name, null);
    if (r) { done++; if (onTouched && r.touched.length) await onTouched(r.touched); }
  }
  return done;
}

const J = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };

// Bestehende Einträge einer Person von einem Namen auf den anderen umschreiben. Gibt die IDs betroffener kommender Runden zurück.
export async function renameEverywhere(env, id, from, to, today) {
  if (!from || !to || from === to) return [];
  const DB = env.DB, did = String(id), stmts = [];
  // Runden: Gastgeber, Mitspielende (Schlüssel 'd<ID>' oder did), Warteliste, Hinweis.
  const { results: parties } = await DB.prepare("SELECT id, date, host, host_discord, note, attendees, waitlist, play_id FROM parties WHERE host_discord = ?1 OR attendees LIKE ?2 OR waitlist LIKE ?2").bind(did, '%' + did + '%').all();
  const touched = [], playIds = new Set();
  for (const p of parties) {
    const att = J(p.attendees, {}); let inAtt = false;
    for (const [k, v] of Object.entries(att)) if (v && (k === 'd' + did || String(v.did || '') === did)) { v.name = to; inAtt = true; }
    const wl = J(p.waitlist, []); let inWl = false;
    for (const e of wl) if (e && (e.k === 'd' + did || String(e.did || '') === did)) { e.name = to; inWl = true; }
    const host = p.host_discord === did;
    if (!host && !inAtt && !inWl) continue;
    stmts.push(DB.prepare('UPDATE parties SET host = ?1, attendees = ?2, waitlist = ?3, note = ?4 WHERE id = ?5')
      .bind(host ? to : p.host, JSON.stringify(att), p.waitlist == null ? null : JSON.stringify(wl), swapName(p.note, from, to), p.id));
    if (p.play_id) playIds.add(p.play_id);
    if (p.date >= today) touched.push(p.id);
  }
  // Partien: selbst eingetragen oder aus einer Runde mit dieser Person (Mitspielernamen, Gewinner, Notiz).
  const { results: plays } = await DB.prepare('SELECT id, by_discord, logged_by, names, winner, note FROM plays WHERE by_discord = ?1').bind(did).all();
  // Auch Partien anderer, in deren Mitspieler- oder Siegerliste der Name steht (nur ganze Namen, siehe swapName).
  for (const p of (await DB.prepare('SELECT id FROM plays WHERE (names LIKE ?1 OR winner LIKE ?1) AND (by_discord IS NULL OR by_discord <> ?2) LIMIT 300').bind('%' + from + '%', did).all()).results) playIds.add(p.id);
  const more = [...playIds].filter((x) => !plays.some((p) => p.id === x)).slice(0, 90);
  if (more.length) plays.push(...(await DB.prepare(`SELECT id, by_discord, logged_by, names, winner, note FROM plays WHERE id IN (${more.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...more).all()).results);
  for (const p of plays) {
    stmts.push(DB.prepare('UPDATE plays SET logged_by = ?1, names = ?2, winner = ?3, note = ?4 WHERE id = ?5')
      .bind(p.by_discord === did ? to : p.logged_by, swapName(p.names, from, to), swapName(p.winner, from, to), swapName(p.note, from, to), p.id));
  }
  if (await DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vote_teach'").first())
    stmts.push(DB.prepare('UPDATE vote_teach SET name = ?1 WHERE discord_id = ?2').bind(to, did));
  // Event-Spielwünsche (eventpicks.js).
  if (await DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_picks'").first())
    stmts.push(DB.prepare('UPDATE event_picks SET name = ?1 WHERE who = ?2').bind(to, 'd' + did));
  // Spielesuche „Hat jemand …?“.
  const wantedOk = await DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wanted'").first();
  if (wantedOk) {
    const { results: ws } = await DB.prepare('SELECT id, req_discord, req_name, finder_discord, finder_name, interested FROM wanted WHERE req_discord = ?1 OR finder_discord = ?1 OR interested LIKE ?2').bind(did, '%' + did + '%').all();
    for (const w of ws) {
      const ints = J(w.interested, []); for (const x of ints) if (String(x.id) === did) x.name = to;
      stmts.push(DB.prepare('UPDATE wanted SET req_name = ?1, finder_name = ?2, interested = ?3 WHERE id = ?4')
        .bind(w.req_discord === did ? to : w.req_name, w.finder_discord === did ? to : w.finder_name, JSON.stringify(ints), w.id));
    }
  }
  // Mitbringen-Anfragen.
  const { results: br } = await DB.prepare('SELECT id, owner_discord, owner_name, req_discord, req_name, owners FROM bring_requests WHERE owner_discord = ?1 OR req_discord = ?1 OR owners LIKE ?2').bind(did, '%' + did + '%').all();
  for (const b of br) {
    const ow = J(b.owners, null); if (ow) for (const x of ow) if (String(x.id) === did) x.name = to;
    stmts.push(DB.prepare('UPDATE bring_requests SET owner_name = ?1, req_name = ?2, owners = ?3 WHERE id = ?4')
      .bind(b.owner_discord === did ? to : b.owner_name, b.req_discord === did ? to : b.req_name, ow ? JSON.stringify(ow) : b.owners, b.id));
  }
  // Stammtisch-Abstimmung.
  if (await DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'votes'").first()) stmts.push(DB.prepare('UPDATE votes SET name = ?1 WHERE discord_id = ?2').bind(to, did));
  // Kampagnen: Ersteller, Mitspielende, Eingeladene, offene Vorschläge.
  if (await DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'campaigns'").first()) {
    const { results: cs } = await DB.prepare('SELECT id, host_discord, host_name, players, invited FROM campaigns WHERE host_discord = ?1 OR players LIKE ?2 OR invited LIKE ?2').bind(did, '%' + did + '%').all();
    for (const c of cs) {
      const pl = J(c.players, {}); if (pl[did]) pl[did].name = to;
      const inv = J(c.invited, []); for (const x of inv) if (String(x.id) === did) x.name = to;
      stmts.push(DB.prepare('UPDATE campaigns SET host_name = ?1, players = ?2, invited = ?3 WHERE id = ?4').bind(c.host_discord === did ? to : c.host_name, JSON.stringify(pl), JSON.stringify(inv), c.id));
    }
    const { results: ss } = await DB.prepare('SELECT id, prop FROM campaign_sessions WHERE prop LIKE ?1').bind('%' + did + '%').all();
    for (const s of ss) { const p = J(s.prop, null); if (p && String(p.by) === did) { p.name = to; stmts.push(DB.prepare('UPDATE campaign_sessions SET prop = ?1 WHERE id = ?2').bind(JSON.stringify(p), s.id)); } }
  }
  for (let i = 0; i < stmts.length; i += 50) await DB.batch(stmts.slice(i, i + 50));
  return touched;
}
