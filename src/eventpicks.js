// Event-Spielwünsche (z. B. „Too Many Nerds“): Jeder kann Spiele für ein Event eintragen und markieren,
// ob er/sie das Spiel erklären kann („teach“) und/oder mitspielen möchte („play“). Offen für alle:
// mit Discord-Anmeldung zählt der angezeigte Discord-Name, sonst ein selbst eingegebener Name.
// Spiel-Schlüssel wie bei den Wunschspielen: BGG-ID als Text, sonst „n:“ + Name in Kleinbuchstaben.
import { keyOf } from './votes.js';

// Events mit Spielwünschen. open_until: letzter Tag, an dem eingetragen werden kann (Europe/Berlin).
export const EVENTS = [{ id: 'tmn-2027', name: 'Too Many Nerds', date: '2027-01-30', start: '15:00', doors: '13:00', openUntil: '2027-01-30' }];
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const int = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : null);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

let tableOk = false;
export async function ensureEventPicks(env) {
  if (tableOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_picks (event TEXT NOT NULL, game_key TEXT NOT NULL, who TEXT NOT NULL, name TEXT NOT NULL, teach INTEGER NOT NULL DEFAULT 0, play INTEGER NOT NULL DEFAULT 0, game TEXT NOT NULL, game_id INTEGER, year INTEGER, created_at TEXT NOT NULL, PRIMARY KEY (event, game_key, who))').run();
  tableOk = true;
}

// Liste je Spiel: wer erklären kann, wer mitspielen will. Meiste Einträge zuerst, sonst wer zuerst eingetragen wurde.
export async function pickList(env, ev) {
  const { results } = await env.DB.prepare('SELECT * FROM event_picks WHERE event = ?1 ORDER BY created_at').bind(ev).all();
  const by = new Map();
  for (const r of results) {
    let x = by.get(r.game_key);
    if (!x) by.set(r.game_key, (x = { key: r.game_key, gameId: r.game_id, game: r.game, year: r.year, teach: [], play: [], first: r.created_at }));
    const p = { name: r.name, me: r.who };
    if (r.teach) x.teach.push(p);
    if (r.play) x.play.push(p);
  }
  return [...by.values()].sort((a, b) => (b.teach.length + b.play.length) - (a.teach.length + a.play.length) || a.first.localeCompare(b.first));
}
// Für die Ausgabe: „who“ nur als Merkmal „das bin ich“ (Discord-IDs nicht öffentlich ausgeben).
const publicList = (list, who) => list.map(({ first, ...x }) => ({ ...x, teach: x.teach.map((p) => ({ name: p.name, ...(p.me === who ? { me: 1 } : {}) })), play: x.play.map((p) => ({ name: p.name, ...(p.me === who ? { me: 1 } : {}) })) }));

async function whoOf(req, env, ip, h, b) {
  if (req.headers.has('x-session')) {
    const u = await h.checkMember(req, env, ip);
    if (!u.err) return { who: 'd' + u.member.discord_id, name: u.member.name };
  }
  const name = str(b && b.name, 40).replace(/\s+/g, ' ');
  if (name.length < 2) return { err: 'name_required' };
  return { who: 'n:' + name.toLowerCase(), name };
}

// Routen /event-picks…; null, wenn der Pfad nicht passt. h = Hilfsfunktionen aus index.js.
export async function eventPicksRoute(req, env, ctx, path, m, ip, h) {
  const mm = path.match(/^\/event-picks\/([a-z0-9-]{1,40})$/);
  if (!mm) return null;
  const { json, fail, body, allow } = h;
  const ev = EVENTS.find((e) => e.id === mm[1]); if (!ev) return fail(404, 'not_found');
  await ensureEventPicks(env);
  const open = today() <= ev.openUntil;
  if (m === 'GET') {
    // Eigene Einträge markieren: mit Discord-Sitzung über die ID, sonst über den Namen (?name=).
    let who = '';
    if (req.headers.has('x-session')) { const u = await h.checkMember(req, env, ip); if (!u.err) who = 'd' + u.member.discord_id; }
    const nm = str(new URL(req.url).searchParams.get('name'), 40).replace(/\s+/g, ' ');
    if (!who && nm.length >= 2) who = 'n:' + nm.toLowerCase();
    return json({ event: ev, open, list: publicList(await pickList(env, ev.id), who) });
  }
  if (m === 'POST') {
    if (!open) return fail(409, 'closed');
    if (!(await allow(env, 'evpick:' + ip, 120, 600))) return fail(429, 'rate_limited');
    if (!(await allow(env, 'evpick-all', 2000, 86400))) return fail(429, 'rate_limited');
    const b = await body(req);
    const w = await whoOf(req, env, ip, h, b); if (w.err) return fail(400, w.err);
    const game = str(b.game, 120), gameId = int(b.gameId);
    if (!game || (gameId != null && !(gameId > 0))) return fail(400, 'invalid');
    const kind = b.kind === 'teach' ? 'teach' : b.kind === 'play' ? 'play' : '';
    if (!kind) return fail(400, 'invalid');
    const on = b.on !== false ? 1 : 0, key = keyOf(gameId || 0, game);
    const row = await env.DB.prepare('SELECT teach, play FROM event_picks WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who).first();
    const teach = kind === 'teach' ? on : row ? row.teach : 0, play = kind === 'play' ? on : row ? row.play : 0;
    if (!teach && !play) await env.DB.prepare('DELETE FROM event_picks WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who).run();
    else if (row) await env.DB.prepare('UPDATE event_picks SET teach = ?4, play = ?5, name = ?6 WHERE event = ?1 AND game_key = ?2 AND who = ?3').bind(ev.id, key, w.who, teach, play, w.name).run();
    else await env.DB.prepare('INSERT INTO event_picks(event, game_key, who, name, teach, play, game, game_id, year, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)')
      .bind(ev.id, key, w.who, w.name, teach, play, game, gameId || null, int(b.year), new Date().toISOString()).run();
    return json({ event: ev, open, list: publicList(await pickList(env, ev.id), w.who) });
  }
  return fail(405, 'method_not_allowed');
}
