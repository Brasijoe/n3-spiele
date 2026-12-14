// Event-Spielwünsche (z. B. „Too Many Nerds“): Jeder kann Spiele für ein Event eintragen und markieren,
// ob er/sie das Spiel erklären kann („teach“) und/oder mitspielen möchte („play“). Offen für alle:
// mit Discord-Anmeldung zählt der angezeigte Discord-Name, sonst ein selbst eingegebener Name.
// Spiel-Schlüssel wie bei den Wunschspielen: BGG-ID als Text, sonst „n:“ + Name in Kleinbuchstaben.
import { keyOf } from './votes.js';
import { checkPlayerRange, guestProfiles } from './games.js';

// Events mit Spielwünschen. open_until: letzter Tag, an dem eingetragen werden kann (Europe/Berlin).
export const EVENTS = [{ id: 'tmn-2027', name: 'Too Many Nerds', date: '2027-01-30', start: '15:00', doors: '13:00', openUntil: '2027-01-30' }];
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const int = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : null);
const today = (env) => (env && env.TEST_TODAY) || new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

let tableOk = false;
export async function ensureEventPicks(env) {
  if (tableOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_picks (event TEXT NOT NULL, game_key TEXT NOT NULL, who TEXT NOT NULL, name TEXT NOT NULL, teach INTEGER NOT NULL DEFAULT 0, play INTEGER NOT NULL DEFAULT 0, game TEXT NOT NULL, game_id INTEGER, year INTEGER, created_at TEXT NOT NULL, PRIMARY KEY (event, game_key, who))').run();
  // Je Spiel: wer es eingetragen hat (darf die Mindestzahl ändern) und die geänderte Mindestzahl (sonst gilt die BGG-Angabe).
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_games (event TEXT NOT NULL, game_key TEXT NOT NULL, who TEXT NOT NULL, min_players INTEGER, created_at TEXT NOT NULL, PRIMARY KEY (event, game_key))').run();
  const { results: cols } = await env.DB.prepare('PRAGMA table_info(event_games)').all();
  // Spiel ohne Erklären/Spielen auf die Liste setzen: Name/ID/Jahr am Spiel, keep = bleibt auch ohne Einträge.
  for (const [c, t] of [['game', 'TEXT'], ['game_id', 'INTEGER'], ['year', 'INTEGER'], ['keep', 'INTEGER']]) if (!cols.some((x) => x.name === c)) await env.DB.prepare(`ALTER TABLE event_games ADD COLUMN ${c} ${t}`).run();
  if (!cols.some((c) => c.name === 'note')) await env.DB.prepare('ALTER TABLE event_games ADD COLUMN note TEXT').run();
  if (!cols.some((c) => c.name === 'max_players')) await env.DB.prepare('ALTER TABLE event_games ADD COLUMN max_players INTEGER').run();
  tableOk = true;
}

// Liste je Spiel: wer erklären kann, wer mitspielen will. Meiste Einträge zuerst, sonst wer zuerst eingetragen wurde.
export async function pickList(env, ev) {
  const { results } = await env.DB.prepare('SELECT * FROM event_picks WHERE event = ?1 ORDER BY created_at').bind(ev).all();
  const by = new Map(), meta = new Map();
  for (const r of (await env.DB.prepare('SELECT game_key, who, min_players, max_players, note, game, game_id, year, created_at FROM event_games WHERE event = ?1').bind(ev).all()).results) meta.set(r.game_key, r);
  for (const r of results) {
    let x = by.get(r.game_key);
    if (!x) by.set(r.game_key, (x = { key: r.game_key, gameId: r.game_id, game: r.game, year: r.year, teach: [], play: [], first: r.created_at, min: (meta.get(r.game_key) || {}).min_players || null, max: (meta.get(r.game_key) || {}).max_players || null, note: (meta.get(r.game_key) || {}).note || '', creator: (meta.get(r.game_key) || {}).who || '' }));
    const p = { name: r.name, me: r.who };
    if (r.teach) x.teach.push(p);
    if (r.play) x.play.push(p);
  }
  // Spiele ohne Einträge (nur auf die Liste gesetzt).
  for (const [k, g] of meta) if (!by.has(k) && g.game) by.set(k, { key: k, gameId: g.game_id, game: g.game, year: g.year, teach: [], play: [], first: g.created_at, min: g.min_players || null, max: g.max_players || null, note: g.note || '', creator: g.who || '' });
  return [...by.values()].sort((a, b) => (b.teach.length + b.play.length) - (a.teach.length + a.play.length) || a.first.localeCompare(b.first));
}
// Für die Ausgabe: „who“ nur als Merkmal „das bin ich“ (Discord-IDs nicht öffentlich ausgeben).
const publicList = (list, who) => list.map(({ first, creator, ...x }) => ({ ...x, ...(creator && creator === who ? { own: 1 } : {}), teach: x.teach.map((p) => ({ name: p.name, ...(p.me === who ? { me: 1 } : {}) })), play: x.play.map((p) => ({ name: p.name, ...(p.me === who ? { me: 1 } : {}) })) }));

const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
// Wer bin ich? Mit Discord-Sitzung die Discord-ID, sonst ein geheimer Schlüssel aus dem Browser (localStorage, Header X-Ev-Token):
// nur dieser Browser kann seine Einträge ändern oder löschen, auch wenn jemand anders denselben Namen eingibt.
// needName: zum Eintragen braucht es einen Namen (ohne Discord). Alte Einträge nur mit Namen („n:…“) übernimmt der Browser,
// der diesen Namen als Erstes wieder benutzt.
export async function whoOf(req, env, ip, h, b, needName = true, ev = null) {
  if (req.headers.has('x-session')) {
    const u = await h.checkMember(req, env, ip);
    if (!u.err) return { who: 'd' + u.member.discord_id, name: u.member.name };
  }
  const tok = str(req.headers.get('x-ev-token'), 80).toLowerCase();
  if (!/^[a-f0-9]{32,64}$/.test(tok)) return { err: 'name_required' };
  const who = 't:' + hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('n3-ev:' + tok))).slice(0, 32);
  const name = str(b && b.name, 40).replace(/\s+/g, ' ');
  if (needName && name.length < 2) return { err: 'name_required' };
  if (ev && name.length >= 2) {
    const old = 'n:' + name.toLowerCase();
    await env.DB.prepare('UPDATE OR IGNORE event_picks SET who = ?3 WHERE event = ?1 AND who = ?2').bind(ev, old, who).run();
    await env.DB.prepare('UPDATE event_games SET who = ?3 WHERE event = ?1 AND who = ?2').bind(ev, old, who).run();
    // Name geändert: alle eigenen Einträge zeigen den neuen Namen.
    await env.DB.prepare('UPDATE event_picks SET name = ?3 WHERE event = ?1 AND who = ?2 AND name != ?3').bind(ev, who, name).run();
  }
  return { who, name };
}

// Routen /event-picks…; null, wenn der Pfad nicht passt. h = Hilfsfunktionen aus index.js.
export async function eventPicksRoute(req, env, ctx, path, m, ip, h) {
  const mm = path.match(/^\/event-picks\/([a-z0-9-]{1,40})(\/min|\/note)?$/);
  if (!mm) return null;
  const { json, fail, body, allow } = h;
  const ev = EVENTS.find((e) => e.id === mm[1]); if (!ev) return fail(404, 'not_found');
  await ensureEventPicks(env);
  const open = today(env) <= ev.openUntil;
  if (mm[2]) {
    // Spielerzahl ändern: nur wer das Spiel eingetragen hat; BGG-Min <= Min <= Max <= BGG-Max (leer = BGG-Angabe).
    if (m !== 'PUT') return fail(405, 'method_not_allowed');
    if (!open) return fail(409, 'closed');
    if (!(await allow(env, 'evpick:' + ip, 120, 600))) return fail(429, 'rate_limited');
    const b = await body(req);
    const adm = req.headers.has('x-admin-token') && (await h.isAdmin(req, env, ip));
    const w = adm ? { who: '' } : await whoOf(req, env, ip, h, b, true, ev.id); if (w.err) return fail(400, w.err);
    const key = str(b.key, 140), row = await env.DB.prepare('SELECT who FROM event_games WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).first();
    if (!row) return fail(404, 'not_found');
    if (row.who !== w.who && !adm) return fail(403, 'not_creator');
    // Beschreibung zum Spiel (frei, höchstens 200 Zeichen; leer = entfernen).
    if (mm[2] === '/note') {
      const note = str(b.note, 201).replace(/\s+/g, ' ');
      if (note.length > 200) return fail(400, 'too_long');
      await env.DB.prepare('UPDATE event_games SET note = ?3 WHERE event = ?1 AND game_key = ?2').bind(ev.id, key, note || null).run();
      return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) });
    }
    const rc = await checkPlayerRange(env, /^\d+$/.test(key) ? Number(key) : null, b); if (rc.err) return json(rc.err, 400);
    await env.DB.prepare('UPDATE event_games SET min_players = ?3, max_players = ?4 WHERE event = ?1 AND game_key = ?2').bind(ev.id, key, rc.min, rc.max).run();
    return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) });
  }
  if (m === 'GET') {
    // Eigene Einträge markieren: mit Discord-Sitzung über die ID, sonst über den Browser-Schlüssel.
    const w = await whoOf(req, env, ip, h, null, false), who = w.err ? '' : w.who;
    return json({ event: ev, open, list: publicList(await pickList(env, ev.id), who) });
  }
  if (m === 'DELETE') {
    // Admin: ein Spiel ganz aus der Liste nehmen (?key=) oder nur den Eintrag einer Person (&name=).
    // Alle anderen: nur den eigenen Eintrag (Discord-Sitzung oder Browser-Schlüssel).
    const u = new URL(req.url), key = str(u.searchParams.get('key'), 140), nm = str(u.searchParams.get('name'), 40);
    if (!key) return fail(400, 'invalid');
    if (!(req.headers.has('x-admin-token') && (await h.isAdmin(req, env, ip)))) {
      if (!open) return fail(409, 'closed');
      const w = await whoOf(req, env, ip, h, null, false); if (w.err) return fail(403, 'forbidden');
      await env.DB.prepare('DELETE FROM event_picks WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who).run();
      // Ersteller ohne fremde Einträge: ?game=1 nimmt das Spiel ganz von der Liste.
      if (u.searchParams.get('game') === '1' && !(await env.DB.prepare('SELECT 1 FROM event_picks WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).first())) await env.DB.prepare('DELETE FROM event_games WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who).run();
      if (!(await env.DB.prepare('SELECT 1 FROM event_picks WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).first())) await env.DB.prepare('DELETE FROM event_games WHERE event = ?1 AND game_key = ?2 AND keep IS NULL').bind(ev.id, key).run();
      return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) });
    }
    if (nm) await env.DB.prepare('DELETE FROM event_picks WHERE event = ?1 AND game_key = ?2 AND name = ?3').bind(ev.id, key, nm).run();
    else { await env.DB.prepare('DELETE FROM event_picks WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).run(); await env.DB.prepare('DELETE FROM event_games WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).run(); }
    if (!(await env.DB.prepare('SELECT 1 FROM event_picks WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).first())) await env.DB.prepare('DELETE FROM event_games WHERE event = ?1 AND game_key = ?2 AND keep IS NULL').bind(ev.id, key).run();
    return json({ event: ev, open, list: publicList(await pickList(env, ev.id), '') });
  }
  if (m === 'POST') {
    if (!open) return fail(409, 'closed');
    if (!(await allow(env, 'evpick:' + ip, 120, 600))) return fail(429, 'rate_limited');
    if (!(await allow(env, 'evpick-all', 2000, 86400))) return fail(429, 'rate_limited');
    const b = await body(req);
    const w = await whoOf(req, env, ip, h, b, true, ev.id); if (w.err) return fail(400, w.err);
    if (b.kind === 'name') return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) }); // nur Namen übernehmen
    const game = str(b.game, 120), gameId = int(b.gameId);
    if (!game || (gameId != null && !(gameId > 0))) return fail(400, 'invalid');
    const key = keyOf(gameId || 0, game);
    // Spielerzahl (und Wertung) gleich beim Eintragen von BGG holen und merken, damit sie auch bei Gastspielen in der Liste steht.
    if (gameId > 0) { try { await guestProfiles(env, [String(gameId)], 1, true); } catch (e) { /* ohne Profil */ } }
    if (b.kind === 'add') {
      // Nur auf die Liste setzen (ohne Erklären/Spielen). Gibt es das Spiel schon, bleibt es, wie es ist, wird aber behalten.
      await env.DB.prepare('INSERT INTO event_games(event, game_key, who, created_at, game, game_id, year, keep) VALUES(?1,?2,?3,?4,?5,?6,?7,1) ON CONFLICT(event, game_key) DO UPDATE SET keep = 1, game = COALESCE(game, excluded.game), game_id = COALESCE(game_id, excluded.game_id), year = COALESCE(year, excluded.year)')
        .bind(ev.id, key, w.who, new Date().toISOString(), game, gameId || null, int(b.year)).run();
      return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) });
    }
    const kind = b.kind === 'teach' ? 'teach' : b.kind === 'play' ? 'play' : '';
    if (!kind) return fail(400, 'invalid');
    const on = b.on !== false ? 1 : 0;
    const row = await env.DB.prepare('SELECT teach, play FROM event_picks WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who).first();
    const teach = kind === 'teach' ? on : row ? row.teach : 0, play = kind === 'play' ? on : row ? row.play : 0;
    if (!teach && !play) {
      await env.DB.prepare('DELETE FROM event_picks WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who).run();
      // Niemand mehr dabei: Spiel ganz entfernen (wer es neu einträgt, wird der neue Ersteller).
      if (!(await env.DB.prepare('SELECT 1 FROM event_picks WHERE event = ?1 AND game_key = ?2').bind(ev.id, key).first())) await env.DB.prepare('DELETE FROM event_games WHERE event = ?1 AND game_key = ?2 AND keep IS NULL').bind(ev.id, key).run();
    }
    else if (row) await env.DB.prepare('UPDATE event_picks SET teach = ?4, play = ?5, name = ?6 WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who, teach, play, w.name).run();
    else await env.DB.prepare('INSERT INTO event_picks(event, game_key, who, name, teach, play, game, game_id, year, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)')
      .bind(ev.id, key, w.who, w.name, teach, play, game, gameId || null, int(b.year), new Date().toISOString()).run();
    if (teach || play) await env.DB.prepare('INSERT INTO event_games(event, game_key, who, created_at, game, game_id, year) VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(event, game_key) DO NOTHING').bind(ev.id, key, w.who, new Date().toISOString(), game, gameId || null, int(b.year)).run();
    return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) });
  }
  return fail(405, 'method_not_allowed');
}
