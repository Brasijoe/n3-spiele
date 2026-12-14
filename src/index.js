import { bggSearch, refreshGeeklist } from './bgg.js';
import { syncExtras, listExtras, coverResponse, listGuestWeights, fillGuestWeights, guestProfiles } from './games.js';
import { authRoute, currentUser } from './auth.js';
import { anonKey, anonKeys, isAnonKey, maskParty, hideReal, setAnon, sweepUnanswered } from './anon.js';
import { memberGamesRoute, backfillMemberGames, pruneMemberGames } from './membergames.js';
import { wantedRoute, expireWanted, myWanted } from './wanted.js';
import { votesRoute, expireVotes, myVotes, myLocked } from './votes.js';
import { syncVotePoll, votePostLink } from './votepost.js';
import { campaignRoute, postDueSessions, tidyCampaigns, linkSessionPlay, linkCampaignPlays } from './campaigns.js';
import { addWait, removeWait, promoteWaitlist, sweepWaitlists, waitOf } from './waitlist.js';
import { getBooking, cleanBooking, isMember, canJoin, joinOpenToAll, checkBookingDate, nextStammtische, introOk, INTRO_MIN, guestsPaused } from './booking.js';
import { eventPicksRoute } from './eventpicks.js';
import { eventChatRoute } from './eventchat.js';
import { handleInteraction, registerCommands, ensureCols, stillMember, normCode, codeHash, discordOn, announceParty, syncParty, cancelPartyMessage, berlinToday, channelIds, archiveOldThreads, expireReservations, sweepReservations, refreshOverview, tidyChannel, renameThreads, linkLoggedPlays, warnMinPlayers } from './discord.js';

const enc = new TextEncoder();
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, code) => json({ error: code }, status);
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);
const KEY_RE = /^[a-z0-9]{6,32}$/;

async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
}
function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Einfache Begrenzung pro Schlüssel und Zeitfenster (in D1, damit sie über Instanzen hinweg gilt).
async function allow(env, key, max, windowSec) {
  const k = key + ':' + Math.floor(Date.now() / 1000 / windowSec);
  const row = await env.DB.prepare('INSERT INTO rate(k, n, ts) VALUES(?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n').bind(k, Date.now()).first();
  return row.n <= max;
}

async function isAdmin(req, env, ip) {
  const t = req.headers.get('x-admin-token') || '';
  if (!t || !env.ADMIN_TOKEN) return false;
  // Nur Fehlversuche zählen (20 pro 10 Minuten und IP); sonst bremst schon normales Arbeiten in der Verwaltung.
  const k = 'admfail:' + ip + ':' + Math.floor(Date.now() / 1000 / 600);
  const seen = await env.DB.prepare('SELECT n FROM rate WHERE k = ?1').bind(k).first();
  if (seen && seen.n >= 20) return false;
  if (safeEq(await sha256(t), await sha256(env.ADMIN_TOKEN))) return true;
  await allow(env, 'admfail:' + ip, 20, 600);
  return false;
}

// Angemeldet (Sitzung aus Discord-Login oder /code) oder persönlicher Code. Gibt { member } oder { err } zurück.
const checkMember = (req, env, ip) => currentUser(req, env, allow, ip);
const status = (err) => (err === 'rate_limited' ? 429 : 403);
// Eigener Schlüssel in Runden-Antworten: 'd<Discord-ID>', bei anonymen Personen der öffentliche Ersatzschlüssel.
const pubKey = async (env, mem) => (mem.anon ? anonKey(env, mem.discord_id) : 'd' + mem.discord_id);
// Eigene Einträge: Partien mit by_discord, Runden mit host_discord.
async function ownerOrAdmin(req, env, ip, ownerId) {
  if (req.headers.has('x-admin-token')) return (await isAdmin(req, env, ip)) ? { admin: true } : { err: 'forbidden' };
  const u = await checkMember(req, env, ip); if (u.err) return u;
  return ownerId && ownerId === u.member.discord_id ? { member: u.member } : { err: 'forbidden' };
}

// Club-Schlüssel aus dem QR-Code im Club: erlaubt Partien eintragen ohne Discord. Gibt null oder einen Fehlercode zurück.
async function checkLogKey(req, env, ip) {
  const key = String(req.headers.get('x-log-key') || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const row = key.length >= 8 && key.length <= 32 ? await env.DB.prepare("SELECT value FROM config WHERE key = 'log_key'").first() : null;
  if (row && safeEq(key, row.value)) return null;
  // Nur Fehlversuche zählen: im Club teilen sich alle dieselbe IP (WLAN), der Schlüssel selbst hat ~60 Bit.
  return (await allow(env, 'keyfail:' + ip, 20, 600)) ? 'bad_key' : 'rate_limited';
}
const KEY_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function newLogKey() {
  const r = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(r, (x) => KEY_CHARS[x % KEY_CHARS.length]).join('');
}
// Event-Code: erlaubt Runden ohne persönlichen Code (mit Namen), solange der Code gültig ist, und nur an den Eventtagen.
const normEventCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
const EV_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newEventCode = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => EV_CHARS[x % EV_CHARS.length]).join('');
const eventOut = (e) => ({ id: e.id, name: e.name, code: e.code, validUntil: e.valid_until, from: e.date_from, to: e.date_to, createdAt: e.created_at });
async function checkEvent(req, env, ip, raw) {
  const code = normEventCode(raw != null ? raw : req.headers.get('x-event-code'));
  await ensureCols(env);
  const e = code.length >= 4 ? await env.DB.prepare('SELECT * FROM events WHERE code = ?1').bind(code).first() : null;
  if (!e) return { err: (await allow(env, 'evfail:' + ip, 20, 600)) ? 'bad_event' : 'rate_limited' };
  if (e.valid_until < berlinToday()) return { err: 'event_expired' };
  return { event: e };
}
let playColsOk = false;
async function ensurePlayCols(env) {
  if (playColsOk) return;
  const { results } = await env.DB.prepare("SELECT name FROM pragma_table_info('plays')").all();
  const have = new Set(results.map((r) => r.name));
  if (!have.has('logged_by')) await env.DB.prepare('ALTER TABLE plays ADD COLUMN logged_by TEXT').run();
  if (!have.has('via')) await env.DB.prepare('ALTER TABLE plays ADD COLUMN via TEXT').run();
  if (!have.has('by_discord')) await env.DB.prepare('ALTER TABLE plays ADD COLUMN by_discord TEXT').run();
  if (!have.has('names')) await env.DB.prepare('ALTER TABLE plays ADD COLUMN names TEXT').run();
  playColsOk = true;
}

async function body(req, max = 16000) {
  const text = await req.text();
  if (text.length > max) throw Object.assign(new Error('too_large'), { status: 413 });
  try { return JSON.parse(text || '{}'); } catch { throw Object.assign(new Error('bad_json'), { status: 400 }); }
}

const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const int = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : null);
const NOTE_MAX = 500;
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));

const playOut = (r) => ({ id: r.id, gameId: r.game_id, game: r.game, guest: !!r.guest, year: r.year, date: r.date, players: r.players, winner: r.winner, note: r.note, duration: r.duration, firstPlay: !!r.first_play, loggedBy: r.logged_by || '', via: r.via || '', names: r.names || '', createdAt: r.created_at });
const partyOut = (r) => ({ id: r.id, gameId: r.game_id, game: r.game, guest: !!r.guest, year: r.year, date: r.date, time: r.time, seats: r.seats, minPlayers: r.min_players || null, hostTeach: !!r.host_teach, host: r.host, note: r.note, attendees: JSON.parse(r.attendees || '{}'), waitlist: waitOf(r).map((e) => ({ k: e.k, name: e.name, at: e.at, ...(e.did ? { did: 1 } : {}) })), playId: r.play_id, event: r.event_name || '', createdAt: r.created_at });

// Discord-Aktualisierungen laufen im Hintergrund; Fehler dürfen die Webseite nie stören.
const bg = (ctx, p) => ctx.waitUntil(p.catch((e) => console.log('discord sync failed', e && e.message)));

async function route(req, env, ctx, url) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const path = url.pathname.replace(/^\/api/, '') || '/';
  const m = req.method;
  let g;

  const ar = await authRoute(req, env, url, path, m, ip, allow); if (ar) return ar;
  if (path.startsWith('/member-games')) { await ensureCols(env); return memberGamesRoute(req, env, ctx, path, m, ip, { json, fail, body, allow, checkMember, isAdmin, checkEvent }); }
  if (path.startsWith('/campaigns')) return campaignRoute(req, env, ctx, path, m, ip, { json, fail, body, allow, checkMember, isAdmin });
  if (path.startsWith('/votes')) return votesRoute(req, env, ctx, path, m, ip, { json, fail, body, allow, checkMember, onVote: () => syncVotePoll(env), postLink: () => votePostLink(env) });
  if (path.startsWith('/event-chat')) return eventChatRoute(req, env, ctx, path, m, ip, { json, fail, body, allow, checkMember, isAdmin });
  if (path.startsWith('/event-picks')) return eventPicksRoute(req, env, ctx, path, m, ip, { json, fail, body, allow, checkMember, isAdmin });
  if (path.startsWith('/wanted')) { await ensureCols(env); return wantedRoute(req, env, ctx, path, m, ip, { json, fail, body, allow, checkMember, isAdmin }); }
  if (path === '/my' && m === 'GET') {
    // Eigene Partien und Runden (für die Bearbeiten-Knöpfe); ohne Anmeldung leer.
    if (!req.headers.has('x-session')) return json({ plays: [], parties: [] });
    const u = await checkMember(req, env, ip); if (u.err) return fail(u.err === 'rate_limited' ? 429 : 401, u.err);
    await ensurePlayCols(env); await ensureCols(env);
    // Gerade erst anonym gestellt (noch keine Antwort auf die Namens-Frage): betroffene Discord-Posts erneuern.
    if (discordOn(env) && u.member._touched && u.member._touched.length) { for (const id of u.member._touched.slice(0, 15)) bg(ctx, syncParty(env, id)); bg(ctx, syncVotePoll(env)); }
    const p1 = await env.DB.prepare('SELECT id FROM plays WHERE by_discord = ?1 ORDER BY created_at DESC LIMIT 500').bind(u.member.discord_id).all();
    const p2 = await env.DB.prepare('SELECT id FROM parties WHERE host_discord = ?1 ORDER BY date DESC LIMIT 200').bind(u.member.discord_id).all();
    const member = isMember(await getBooking(env), u.member.roles);
    const p3 = await env.DB.prepare('SELECT id, src FROM member_games WHERE discord_id = ?1').bind(u.member.discord_id).all();
    const bggUser = p3.results.some((r) => r.src === 'bgg') ? ((await env.DB.prepare('SELECT bgg_user FROM members WHERE discord_id = ?1').bind(u.member.discord_id).first().catch(() => null)) || {}).bgg_user || '' : '';
    const wd = await myWanted(env, u.member.discord_id);
    const votes = await myVotes(env, u.member.discord_id), votesLocked = await myLocked(env, u.member.discord_id);
    // name = echter Name (nur für einen selbst); alias/anon: anonym erscheinen; key = eigener Schlüssel in Runden-Antworten.
    return json({ id: u.member.discord_id, name: u.member.realName, alias: u.member.alias || '', anon: !!u.member.anon, nameSet: !!u.member.name_set, key: await pubKey(env, u.member), member, wanted: wd.mine, wantedJoined: wd.joined, votes, votesLocked, plays: p1.results.map((r) => r.id), parties: p2.results.map((r) => r.id), memberGames: p3.results.map((r) => r.id), bggUser, bggSynced: p3.results.some((r) => r.src === 'bgg') });
  }
  if (path === '/my/anon' && m === 'POST') {
    // Anonym erscheinen ein-/ausschalten; beantwortet auch die Namens-Frage bei der ersten Anmeldung. Der Alias bleibt fest.
    const u = await checkMember(req, env, ip); if (u.err) return fail(status(u.err), u.err);
    if (!(await allow(env, 'anon:' + u.member.discord_id, 10, 3600))) return fail(429, 'rate_limited');
    const b = await body(req), on = b.on === true, me = u.member;
    await ensurePlayCols(env);
    const r = await setAnon(env, me.discord_id, on);
    if (!r) return fail(503, 'busy');
    if (discordOn(env) && r.touched.length) { for (const id of r.touched.slice(0, 15)) bg(ctx, syncParty(env, id)); bg(ctx, syncVotePoll(env)); }
    return json({ ok: true, anon: on, alias: r.alias, nameSet: true, key: on ? await anonKey(env, me.discord_id) : 'd' + me.discord_id });
  }
  if (path === '/plays' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM plays ORDER BY created_at DESC LIMIT 500').all();
    return json(results.map(playOut));
  }
  if (path === '/plays' && m === 'POST') {
    // Zwei Wege: persönlicher Code (Discord) oder Club-Schlüssel aus dem QR-Code (dann ist ein Name Pflicht).
    const viaQr = req.headers.has('x-log-key');
    let by, byId = null, hider = null;
    if (viaQr) {
      const err = await checkLogKey(req, env, ip); if (err) return fail(err === 'rate_limited' ? 429 : 403, err);
    } else {
      const auth = await checkMember(req, env, ip); if (auth.err) return fail(auth.err === 'rate_limited' ? 429 : 403, auth.err);
      by = auth.member.name; byId = auth.member.discord_id; hider = auth.member;
    }
    if (!(await allow(env, 'w:' + ip, 40, 600))) return fail(429, 'rate_limited');
    const b = await body(req);
    if (viaQr) {
      by = str(b.by, 40);
      if (!by) return fail(400, 'name_missing');
      // Spam-Bremse für den QR-Weg: 40 Partien pro Stunde und IP (Club-WLAN = eine IP für alle), 150 pro Tag insgesamt.
      if (!(await allow(env, 'qr:' + ip, 40, 3600)) || !(await allow(env, 'qrall', 150, 86400))) return fail(429, 'rate_limited');
    }
    await ensurePlayCols(env);
    const game = str(b.game, 120), date = str(b.date, 10), players = int(b.players), duration = b.duration == null ? null : int(b.duration);
    if (!game || !isDate(date) || !(players >= 1 && players <= 99)) return fail(400, 'invalid');
    if (duration != null && !(duration >= 1 && duration <= 1440)) return fail(400, 'invalid');
    const id = newId();
    await env.DB.prepare('INSERT INTO plays(id, game_id, game, guest, year, date, players, winner, note, duration, first_play, created_at, logged_by, via, by_discord, names) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)')
      .bind(id, int(b.gameId), game, b.guest ? 1 : 0, int(b.year), date, players, hideReal(str(b.winner, 80), hider), hideReal(str(b.note, 200), hider), duration, b.firstPlay ? 1 : 0, new Date().toISOString(), by, viaQr ? 'qr' : 'web', byId, hideReal(str(b.names, 300), hider) || null).run();
    if (b.sessionId) await linkSessionPlay(env, str(b.sessionId, 40), id);
    else if (b.partyId) { await env.DB.prepare('UPDATE parties SET play_id = ?1 WHERE id = ?2 AND play_id IS NULL').bind(id, str(b.partyId, 40)).run(); if (discordOn(env)) bg(ctx, ensureCols(env).then(() => syncParty(env, str(b.partyId, 40)))); }
    // Ohne Runde eingetragen (z. B. per QR-Code): passende offene Runde desselben Tages als gespielt markieren.
    else bg(ctx, ensureCols(env).then(() => linkLoggedPlays(env)).then(() => linkCampaignPlays(env)));
    return json({ id });
  }
  if ((g = path.match(/^\/plays\/([\w-]+)$/)) && m === 'PUT') {
    // Verwaltung oder wer die Partie selbst eingetragen hat: korrigieren (Spiel bleibt, sonst stimmen Cover und Statistik-Zuordnung nicht mehr).
    await ensurePlayCols(env);
    const own = await env.DB.prepare('SELECT by_discord, logged_by FROM plays WHERE id = ?1').bind(g[1]).first();
    if (!own) return fail(404, 'not_found');
    const who = await ownerOrAdmin(req, env, ip, own.by_discord); if (who.err) return fail(status(who.err), who.err);
    const b = await body(req);
    if (!who.admin) b.loggedBy = own.logged_by;
    const date = str(b.date, 10), players = int(b.players), duration = b.duration == null || b.duration === '' ? null : int(b.duration);
    if (!isDate(date) || !(players >= 1 && players <= 99)) return fail(400, 'invalid');
    if (duration != null && !(duration >= 1 && duration <= 1440)) return fail(400, 'invalid');
    // Mitspielernamen nur ändern, wenn mitgeschickt (die Verwaltungsliste schickt sie nicht mit).
    const r = await env.DB.prepare('UPDATE plays SET date = ?1, players = ?2, winner = ?3, note = ?4, duration = ?5, first_play = ?6, logged_by = ?7, names = CASE WHEN ?9 THEN ?10 ELSE names END WHERE id = ?8')
      .bind(date, players, hideReal(str(b.winner, 80), who.member), hideReal(str(b.note, 200), who.member), duration, b.firstPlay ? 1 : 0, str(b.loggedBy, 40) || null, g[1], b.names === undefined ? 0 : 1, hideReal(str(b.names, 300), who.member) || null).run();
    if (!r.meta.changes) return fail(404, 'not_found');
    return json({ ok: true });
  }
  if ((g = path.match(/^\/plays\/([\w-]+)$/)) && m === 'DELETE') {
    await ensurePlayCols(env);
    const own = await env.DB.prepare('SELECT by_discord FROM plays WHERE id = ?1').bind(g[1]).first();
    if (!own) return json({ ok: true });
    const who = await ownerOrAdmin(req, env, ip, own.by_discord); if (who.err) return fail(status(who.err), who.err);
    await env.DB.prepare('DELETE FROM plays WHERE id = ?1').bind(g[1]).run();
    return json({ ok: true });
  }

  if (path === '/parties' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM parties ORDER BY date DESC, time DESC LIMIT 200').all();
    await ensureCols(env);
    const keys = await anonKeys(env); // keine Discord-IDs anonymer Personen nach außen
    return json(results.map((r) => maskParty(partyOut(r), keys)));
  }
  if (path === '/parties' && m === 'POST') {
    // Zwei Wege: persönlicher Code (Discord) oder Event-Code (dann ist ein Name Pflicht und nur Eventtage sind erlaubt).
    const viaEvent = req.headers.has('x-event-code');
    const auth = viaEvent ? await checkEvent(req, env, ip) : await checkMember(req, env, ip);
    if (auth.err) return fail(auth.err === 'rate_limited' ? 429 : 403, auth.err);
    if (!(await allow(env, 'w:' + ip, 40, 600))) return fail(429, 'rate_limited');
    const b = await body(req), ev = auth.event;
    const game = str(b.game, 120), date = str(b.date, 10), time = str(b.time, 5), seats = int(b.seats), host = ev ? str(b.host, 40) : auth.member.name, note = hideReal(str(b.note, NOTE_MAX), auth.member);
    if (ev && !host) return fail(400, 'name_missing');
    const minP = int(b.minPlayers); if (minP != null && !(minP >= 2 && minP <= seats)) return fail(400, 'bad_min');
    if (!game || !host || !isDate(date) || !(seats >= 2 && seats <= 30) || (time && !/^\d{2}:\d{2}$/.test(time))) return fail(400, 'invalid');
    if (ev && (date < ev.date_from || date > ev.date_to || date < berlinToday())) return fail(400, 'event_date');
    // Ohne Mitgliederrolle (und ohne Event-Code): nur Stammtisch-Tage, und der Hinweis muss eine kurze Vorstellung enthalten.
    if (!ev) {
      const rule = await getBooking(env);
      if (!isMember(rule, auth.member.roles)) {
        if (guestsPaused(rule, berlinToday())) return fail(403, 'guests_paused');
        if (date < berlinToday()) return fail(400, 'invalid');
        const bad = checkBookingDate(rule, auth.member.roles, date); if (bad) return fail(400, bad);
        if (!introOk(note)) return fail(400, 'intro_missing');
      }
    }
    // Spam-Bremse für Event-Codes (der Code wird weitergegeben): höchstens 60 Runden pro Tag und Event.
    if (ev && !(await allow(env, 'ev:' + ev.id, 60, 86400))) return fail(429, 'rate_limited');
    await ensureCols(env);
    const id = newId(), hostKey = newId() + newId();
    await env.DB.prepare('INSERT INTO parties(id, game_id, game, guest, year, date, time, seats, host, host_key_hash, note, attendees, created_at, host_discord, event_id, event_name, min_players) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,\'{}\',?12,?13,?14,?15,?16)')
      .bind(id, int(b.gameId), game, b.guest ? 1 : 0, int(b.year), date, time, seats, host, await sha256(hostKey), note, new Date().toISOString(), ev ? null : auth.member.discord_id, ev ? ev.id : null, ev ? ev.name : null, minP).run();
    if (discordOn(env)) bg(ctx, ensureCols(env).then(() => announceParty(env, id, null, true)));
    return json({ id, hostKey });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)\/join$/)) && m === 'POST') {
    if (!(await allow(env, 'join:' + ip, 30, 600))) return fail(429, 'rate_limited');
    const b = await body(req), key = str(b.key, 32);
    let name = str(b.name, 40);
    if (!KEY_RE.test(key) || !name) return fail(400, 'invalid');
    // Außerhalb der Stammtisch-Tage (und ohne Event) dürfen nur Mitglieder mitspielen: dafür anmelden (Discord oder /code).
    await ensureCols(env);
    const prow = await env.DB.prepare('SELECT date, event_id FROM parties WHERE id = ?1').bind(g[1]).first();
    if (!prow) return fail(409, 'full_or_gone');
    const rule = await getBooking(env);
    if (!joinOpenToAll(rule, prow)) {
      const u = await checkMember(req, env, ip);
      if (u.err === 'rate_limited') return fail(429, u.err);
      if (u.err || !canJoin(rule, prow, u.member.roles)) return fail(403, u.err ? 'join_login' : 'join_members_only');
    }
    // Atomar: nur eintragen, wenn noch ein Platz frei ist (Gastgeber belegt einen Platz).
    // Angemeldet (Discord oder /code)? Dann die Discord-ID mitspeichern, damit der Bot die Person zum Thread der Runde hinzufügt.
    let did = null, pk = null;
    if (req.headers.get('x-session') || req.headers.get('x-member-code')) { const u = await checkMember(req, env, ip); if (!u.err) { did = u.member.discord_id; name = u.member.name; pk = await pubKey(env, u.member); } }
    // Reservierter Platz (Runde aus „Hat jemand …?“): angemeldet bestätigen, auch wenn sonst alles belegt ist.
    const cur0 = await expireReservations(env, await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(g[1]).first());
    // Frei gewordene Plätze gehen zuerst an die Warteliste.
    if (cur0 && waitOf(cur0).length) await promoteWaitlist(env, g[1], ctx);
    const cur = cur0 && waitOf(cur0).length ? await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(g[1]).first() : cur0;
    const mine = did && cur ? (JSON.parse(cur.attendees || '{}'))['d' + did] : null;
    if (mine && mine.res && !mine.out) {
      await env.DB.prepare(`UPDATE parties SET attendees = json_set(attendees, '$.' || ?1, json(?2)) WHERE id = ?3`).bind('d' + did, JSON.stringify({ name: mine.name || name, at: new Date().toISOString(), did }), g[1]).run();
      if (discordOn(env)) bg(ctx, syncParty(env, g[1]));
      return json({ ok: true, key: pk, confirmed: true });
    }
    const r = await env.DB.prepare(`UPDATE parties SET attendees = json_set(attendees, '$.' || ?1, json(?2))
      WHERE id = ?3 AND date >= ?4 AND (SELECT count(*) FROM json_each(parties.attendees) WHERE coalesce(json_extract(value, '$.out'), 0) = 0) + 1 < seats`)
      .bind(key, JSON.stringify(did ? { name, at: new Date().toISOString(), did } : { name, at: new Date().toISOString() }), g[1], new Date(Date.now() - 864e5).toISOString().slice(0, 10)).run();
    if (!r.meta.changes) return fail(409, 'full_or_gone');
    await removeWait(env, g[1], key, did);
    if (discordOn(env)) bg(ctx, ensureCols(env).then(() => syncParty(env, g[1])));
    return json({ ok: true });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)\/wait$/)) && m === 'POST') {
    // Warteliste: nur, wenn die Runde voll ist. Es gelten dieselben Regeln wie beim Mitspielen.
    if (!(await allow(env, 'join:' + ip, 30, 600))) return fail(429, 'rate_limited');
    const b = await body(req), key = str(b.key, 32);
    let name = str(b.name, 40);
    if (!KEY_RE.test(key) || !name) return fail(400, 'invalid');
    await ensureCols(env);
    const prow = await env.DB.prepare('SELECT date, event_id FROM parties WHERE id = ?1').bind(g[1]).first();
    if (!prow) return fail(409, 'full_or_gone');
    const rule = await getBooking(env);
    let did = null;
    if (!joinOpenToAll(rule, prow)) {
      const u = await checkMember(req, env, ip);
      if (u.err === 'rate_limited') return fail(429, u.err);
      if (u.err || !canJoin(rule, prow, u.member.roles)) return fail(403, u.err ? 'join_login' : 'join_members_only');
      did = u.member.discord_id; name = u.member.name;
    } else if (req.headers.get('x-session') || req.headers.get('x-member-code')) { const u = await checkMember(req, env, ip); if (!u.err) { did = u.member.discord_id; name = u.member.name; } }
    const res = await addWait(env, g[1], { k: key, name, did });
    if (res.err === 'gone') return fail(409, 'full_or_gone');
    if (res.err === 'not_full') return fail(409, 'not_full');
    if (res.err === 'already_in') return fail(409, 'already_in');
    if (res.err === 'wait_full') return fail(409, 'wait_full');
    if (res.err) return fail(503, 'busy');
    if (discordOn(env)) bg(ctx, syncParty(env, g[1]));
    return json({ ok: true, pos: res.pos, key: res.already ? (waitOf(await env.DB.prepare('SELECT waitlist FROM parties WHERE id = ?1').bind(g[1]).first())[res.pos - 1] || {}).k : key });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)\/release$/)) && m === 'POST') {
    // Gastgeber (oder Verwaltung) gibt alle reservierten Plätze frei.
    await ensureCols(env);
    const row = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(g[1]).first();
    if (!row) return fail(404, 'not_found');
    const who = await ownerOrAdmin(req, env, ip, row.host_discord); if (who.err) return fail(status(who.err), who.err);
    await expireReservations(env, row, true);
    await promoteWaitlist(env, g[1], ctx);
    if (discordOn(env)) bg(ctx, syncParty(env, g[1]));
    return json({ ok: true });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)\/teach$/)) && m === 'POST') {
    // „Kann ich erklären“ in einer Runde: Gastgeber (Host-Schlüssel oder Discord) oder Mitspieler (eigener Schlüssel bzw. Discord).
    if (!(await allow(env, 'teach:' + ip, 60, 600))) return fail(429, 'rate_limited');
    await ensureCols(env);
    const b = await body(req), on = b.on !== false;
    const row = await env.DB.prepare('SELECT host_key_hash, host_discord, attendees FROM parties WHERE id = ?1').bind(g[1]).first();
    if (!row) return fail(404, 'not_found');
    const hk = req.headers.get('x-host-key') || '';
    let host = !!(hk && safeEq(await sha256(hk), row.host_key_hash)), did = null;
    if (req.headers.get('x-session') || req.headers.get('x-member-code')) { const u = await checkMember(req, env, ip); if (!u.err) did = u.member.discord_id; }
    if (!host && did && row.host_discord === did) host = true;
    if (host) await env.DB.prepare('UPDATE parties SET host_teach = ?1 WHERE id = ?2').bind(on ? 1 : 0, g[1]).run();
    else {
      const att = JSON.parse(row.attendees || '{}');
      let key = str(b.key, 32);
      if (did && att['d' + did]) key = 'd' + did;
      if (!KEY_RE.test(key) || !att[key] || att[key].out) return fail(403, 'forbidden');
      await env.DB.prepare(`UPDATE parties SET attendees = json_set(attendees, '$.' || ?1 || '.teach', ?2) WHERE id = ?3`).bind(key, on ? 1 : 0, g[1]).run();
    }
    if (discordOn(env)) bg(ctx, syncParty(env, g[1]));
    return json({ ok: true });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)\/leave$/)) && m === 'POST') {
    const b = await body(req);
    let key = str(b.key, 32);
    if (!KEY_RE.test(key)) return fail(400, 'invalid');
    await ensureCols(env);
    // Öffentlicher Schlüssel einer anonymen Person: nur die Person selbst (angemeldet) kann damit austragen.
    if (isAnonKey(key)) {
      const u = await checkMember(req, env, ip);
      if (u.err || (await anonKey(env, u.member.discord_id)) !== key) return fail(403, 'forbidden');
      key = 'd' + u.member.discord_id;
    }
    // Auf der Warteliste? Dann nur von der Liste nehmen. Sonst Platz frei machen; die Warteliste rückt nach.
    if (!(await removeWait(env, g[1], key, null))) {
      await env.DB.prepare("UPDATE parties SET attendees = json_set(attendees, '$.' || ?1 || '.out', 1) WHERE id = ?2 AND json_type(attendees, '$.' || ?1) IS NOT NULL").bind(key, g[1]).run();
      await promoteWaitlist(env, g[1], ctx);
    }
    if (discordOn(env)) bg(ctx, syncParty(env, g[1]));
    return json({ ok: true });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)$/)) && m === 'PUT') {
    // Eigene Runde bearbeiten (wie „Bearbeiten“ in Discord): Spiel, Datum, Uhrzeit, Plätze, Hinweis.
    await ensureCols(env);
    const row = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(g[1]).first();
    if (!row) return fail(404, 'not_found');
    const who = await ownerOrAdmin(req, env, ip, row.host_discord); if (who.err) return fail(status(who.err), who.err);
    if (row.play_id) return fail(409, 'already_logged');
    const b = await body(req);
    const game = str(b.game, 120) || row.game, date = str(b.date, 10), time = str(b.time, 5), seats = int(b.seats);
    const taken = Object.values(JSON.parse(row.attendees || '{}')).filter((a) => !a.out).length + 1;
    if (!isDate(date) || !(seats >= 2 && seats <= 30) || (time && !/^\d{2}:\d{2}$/.test(time))) return fail(400, 'invalid');
    if (seats < taken) return fail(400, 'seats_taken');
    const minP = int(b.minPlayers); if (minP != null && !(minP >= 2 && minP <= seats)) return fail(400, 'bad_min');
    const note = hideReal(str(b.note, NOTE_MAX), who.member);
    // Eigene Runde ohne Mitgliederrolle: ein neues Datum muss ein Stammtisch-Tag sein, die Vorstellung bleibt Pflicht.
    if (who.member && !row.event_id) {
      const rule = await getBooking(env);
      if (!isMember(rule, who.member.roles)) {
        if (date !== row.date) { if (date < berlinToday()) return fail(400, 'invalid'); const bad = checkBookingDate(rule, who.member.roles, date); if (bad) return fail(400, bad); }
        if (!introOk(note)) return fail(400, 'intro_missing');
      }
    }
    const same = game === row.game && (b.gameId == null || int(b.gameId) === row.game_id);
    await env.DB.prepare('UPDATE parties SET game = ?1, game_id = ?2, year = ?3, guest = ?4, date = ?5, time = ?6, seats = ?7, note = ?8, min_players = ?9 WHERE id = ?10')
      .bind(game, same ? row.game_id : int(b.gameId), same ? row.year : int(b.year), same ? row.guest : (b.guest ? 1 : 0), date, time, seats, note, b.minPlayers === undefined ? row.min_players : minP, g[1]).run();
    if (seats > row.seats) await promoteWaitlist(env, g[1], ctx);
    if (discordOn(env)) bg(ctx, syncParty(env, g[1]));
    return json({ ok: true });
  }
  if ((g = path.match(/^\/parties\/([\w-]+)$/)) && m === 'DELETE') {
    const row = await env.DB.prepare('SELECT host_key_hash FROM parties WHERE id = ?1').bind(g[1]).first();
    if (!row) return json({ ok: true });
    const hk = req.headers.get('x-host-key') || '';
    const okHost = hk && safeEq(await sha256(hk), row.host_key_hash);
    if (!okHost) { await ensureCols(env); const r2 = await env.DB.prepare('SELECT host_discord FROM parties WHERE id = ?1').bind(g[1]).first(); const who = await ownerOrAdmin(req, env, ip, r2 && r2.host_discord); if (who.err) return fail(status(who.err), who.err); }
    let old = null; if (discordOn(env)) { await ensureCols(env); old = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(g[1]).first(); }
    await env.DB.prepare('DELETE FROM parties WHERE id = ?1').bind(g[1]).run();
    if (old) bg(ctx, cancelPartyMessage(env, old));
    return json({ ok: true });
  }

  if (path === '/config/highlights') {
    if (m === 'GET') {
      const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'highlights'").first();
      return json(row ? JSON.parse(row.value) : null);
    }
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    if (m === 'DELETE') { await env.DB.prepare("DELETE FROM config WHERE key = 'highlights'").run(); return json({ ok: true }); }
    if (m === 'PUT') {
      const b = await body(req);
      const ids = (Array.isArray(b.ids) ? b.ids : []).map(int).filter((x) => x > 0).slice(0, 30);
      const desc = {};
      for (const id of ids) { const d = (b.desc && b.desc[id]) || []; desc[id] = [str(d[0], 400), str(d[1], 400)]; }
      const value = JSON.stringify({ ids, desc, updatedAt: new Date().toISOString() });
      await env.DB.prepare("INSERT INTO config(key, value) VALUES('highlights', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(value).run();
      return json({ ok: true });
    }
  }
  // Angaben je Spiel aus der Verwaltung: Sprache der Ausgabe, Sprachabhängigkeit (überschreibt BGG), Besitzer, Datum der Aufnahme, Inventarnummer, Zustand (1–6 wie in der Inventurliste).
  // Schlüssel wie in der Seite: BGG-ID, ggf. mit Zusatz wie „ (englisch, KS)“. Lesen öffentlich, Ändern nur Admin.
  if (path === '/config/gamemeta') {
    const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'gamemeta'").first();
    const map = row ? JSON.parse(row.value) : {};
    if (m === 'GET') return json(map);
    if (m === 'PUT') {
      if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
      const b = await body(req);
      const key = str(b.key, 60);
      if (!/^\d{1,9}( \([^()]{1,30}\))?$/.test(key)) return fail(400, 'invalid');
      const e = { l: ['de', 'en', 'fr'].filter((l) => Array.isArray(b.langs) && b.langs.includes(l)) };
      const ld = b.ld === null || b.ld === undefined || b.ld === '' ? null : int(b.ld);
      if (ld !== null && ld >= -1 && ld <= 4) e.ld = ld;
      const owner = str(b.owner, 60); if (owner) e.o = owner;
      const added = str(b.added, 10); if (added && !isDate(added)) return fail(400, 'invalid'); if (added) e.d = added;
      const inv = str(b.inv, 20); if (inv) e.inv = inv;
      const z = int(b.z); if (z !== null && z >= 1 && z <= 6) e.z = z;
      map[key] = e;
      await env.DB.prepare("INSERT INTO config(key, value) VALUES('gamemeta', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(map)).run();
      return json({ ok: true, key, meta: e });
    }
  }
  // Besitzer-Verzeichnis (Kurzname → vollständiger Name), nur für Admins lesbar, damit volle Namen nicht öffentlich sind.
  if (path === '/config/owners') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    if (m === 'GET') { const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'owners'").first(); return json(row ? JSON.parse(row.value) : {}); }
    if (m === 'PUT') {
      const b = await body(req), names = {};
      for (const [k, v] of Object.entries((b && b.names) || {}).slice(0, 100)) { const sk = str(k, 60), fv = str(v, 80); if (sk && fv) names[sk] = fv; }
      await env.DB.prepare("INSERT INTO config(key, value) VALUES('owners', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(names)).run();
      return json(names);
    }
  }
  // Runden-Regeln: Stammtisch-Tage (öffentlich, für den Kalender im Dialog) und Mitgliederrolle (nur Admin sieht die ID).
  if (path === '/booking' && m === 'GET') {
    const rule = await getBooking(env), today = berlinToday();
    const r = json({ memberRule: !!rule.memberRole, weekdays: rule.weekdays, monthly: rule.monthly, extra: rule.extra, skip: rule.skip, next: nextStammtische(today, rule, 6), today, introMin: INTRO_MIN, paused: guestsPaused(rule, today), pauseUntil: rule.pauseUntil, pauseNote: rule.pauseNote, discordUrl: env.DISCORD_URL || '' });
    r.headers.set('cache-control', 'public, max-age=60'); return r;
  }
  if (path === '/admin/booking' && (m === 'GET' || m === 'PUT')) {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    if (m === 'PUT') {
      const v = cleanBooking(await body(req));
      await env.DB.prepare("INSERT INTO config(key, value) VALUES('booking', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(v)).run();
    }
    const rule = await getBooking(env);
    return json({ ...rule, next: nextStammtische(berlinToday(), rule, 8) });
  }

  if (path === '/discord/interactions' && m === 'POST') return handleInteraction(req, env, ctx);
  if (path === '/admin/discord/register' && m === 'POST') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    try { return json({ ok: true, count: await registerCommands(env) }); } catch (e) { return fail(502, e.code || 'discord_error'); }
  }

  if (path === '/admin/logkey' && (m === 'GET' || m === 'POST')) {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    if (m === 'POST') {
      const key = newLogKey();
      await env.DB.prepare("INSERT INTO config(key, value) VALUES('log_key', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key).run();
      return json({ key });
    }
    const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'log_key'").first();
    return json({ key: row ? row.value : null });
  }
  if (path === '/admin/events' && m === 'GET') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    await ensureCols(env);
    const { results } = await env.DB.prepare('SELECT * FROM events ORDER BY date_from DESC, created_at DESC').all();
    return json(results.map(eventOut));
  }
  if (path === '/admin/events' && m === 'POST') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    const b = await body(req);
    const name = str(b.name, 60), from = str(b.from, 10), to = str(b.to, 10), until = str(b.validUntil, 10);
    let code = normEventCode(b.code);
    if (!name || !isDate(from) || !isDate(to) || !isDate(until) || to < from) return fail(400, 'invalid');
    if (b.code && code.length < 6) return fail(400, 'code_short');
    await ensureCols(env);
    if (!code) code = newEventCode();
    const id = newId();
    try {
      await env.DB.prepare('INSERT INTO events(id, name, code, valid_until, date_from, date_to, created_at) VALUES(?1,?2,?3,?4,?5,?6,?7)').bind(id, name, code, until, from, to, new Date().toISOString()).run();
    } catch (e) { if (/UNIQUE/i.test(String(e && e.message))) return fail(409, 'code_taken'); throw e; }
    return json(eventOut(await env.DB.prepare('SELECT * FROM events WHERE id = ?1').bind(id).first()));
  }
  if ((g = path.match(/^\/admin\/events\/([\w-]+)$/)) && m === 'DELETE') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    await ensureCols(env);
    await env.DB.prepare('DELETE FROM events WHERE id = ?1').bind(g[1]).run();
    return json({ ok: true });
  }
  if (path === '/events/check' && m === 'GET') {
    const r = await checkEvent(req, env, ip);
    if (r.err) return fail(r.err === 'rate_limited' ? 429 : 403, r.err);
    const e = r.event; return json({ name: e.name, from: e.date_from, to: e.date_to, validUntil: e.valid_until, today: berlinToday() });
  }
  if (path === '/logkey/check' && m === 'GET') {
    const err = await checkLogKey(req, env, ip);
    return err ? fail(err === 'rate_limited' ? 429 : 403, err) : json({ ok: true });
  }

  if (path === '/admin/check' && m === 'GET') return (await isAdmin(req, env, ip)) ? json({ ok: true }) : fail(403, 'forbidden');
  if (path === '/admin/geeklist' && m === 'GET') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'geeklist'").first();
    return json(row ? JSON.parse(row.value) : null);
  }
  if (path === '/admin/geeklist/refresh' && m === 'POST') {
    if (!(await isAdmin(req, env, ip))) return fail(403, 'forbidden');
    try {
      const count = await refreshGeeklist(env);
      let added = 0, syncErr = null;
      try { added = await syncExtras(env); } catch (e) { syncErr = e.code || 'sync_error'; console.log('extras sync failed', e && e.message); }
      return json({ ok: true, count, added, syncErr });
    } catch (e) { return fail(502, e.code || 'bgg_error'); }
  }

  if (path === '/config/public' && m === 'GET') { const r = json({ discordUrl: env.DISCORD_URL || '', discordGuild: env.DISCORD_GUILD_ID || '', discordChannel: channelIds(env)[0] || '' }); r.headers.set('cache-control', 'public, max-age=300'); return r; }
  if (path === '/games/extra' && m === 'GET') {
    const r = json({ games: await listExtras(env) }); r.headers.set('cache-control', 'public, max-age=300'); return r;
  }
  if (path === '/games/weights' && m === 'GET') {
    // Fehlende Werte zuerst von BGG holen (nur IDs aus eingetragenen Partien, höchstens 20), dann alle gemerkten liefern.
    // Nicht cachen: sonst bliebe eine leere erste Antwort im Browser hängen.
    if (await allow(env, 'weights:' + ip, 30, 60)) { try { await fillGuestWeights(env); } catch (e) { console.log('guest weights failed', e.code || e.message); } }
    const r = json({ weights: await listGuestWeights(env) }); r.headers.set('cache-control', 'no-store'); return r;
  }
  if (path === '/games/profiles' && m === 'GET') {
    // BGG-Profile (Radar) für Gastspiele aus Abstimmung und geplanten Runden; BGG nur mit freiem Kontingent fragen.
    const ids = String(url.searchParams.get('ids') || '').split(',');
    const fetchMax = (await allow(env, 'profiles:' + ip, 30, 60)) ? 20 : 0;
    const r = json({ profiles: await guestProfiles(env, ids, fetchMax) }); r.headers.set('cache-control', 'no-store'); return r;
  }
  if ((g = path.match(/^\/games\/players\/(\d+)$/)) && m === 'GET') {
    // Spielerzahl (min/max) eines beliebigen BGG-Spiels, z. B. für ein Gastspiel im Runden-Formular; gemerkt in game_profiles.
    if (!(await allow(env, 'players:' + ip, 20, 60))) return fail(429, 'rate_limited');
    const d = (await guestProfiles(env, [g[1]], 1, true))[g[1]] || {};
    const r = json({ p1: d.p1 || null, p2: d.p2 || null }); r.headers.set('cache-control', 'public, max-age=86400'); return r;
  }
  if ((g = path.match(/^\/cover\/(\d+)(-big)?(?:\.\w+)?$/)) && m === 'GET') {
    if (!(await allow(env, 'cover:' + ip, 120, 60))) return fail(429, 'rate_limited');
    return coverResponse(env, ctx, +g[1], !!g[2]);
  }

  if (path === '/bgg/search' && m === 'GET') {
    if (!(await allow(env, 'bgg:' + ip, 60, 60))) return fail(429, 'rate_limited');
    try { return json(await bggSearch(env, ctx, url.searchParams.get('q') || '')); }
    catch (e) { return fail(e.code === 'bgg_busy' ? 503 : 502, e.code || 'bgg_error'); }
  }
  return fail(404, 'not_found');
}

export default {
  async fetch(req, env, ctx) {
    try { return await route(req, env, ctx, new URL(req.url)); }
    catch (e) { if (!e.status) console.log('server_error', req.method, new URL(req.url).pathname, e && (e.stack || e.message)); return fail(e.status || 500, e.status ? e.message : 'server_error'); }
  },
  async scheduled(event, env, ctx) {
    // Häufiger Zeitplan: nur fehlende Spieldaten von Mitgliederspielen nachholen (kostet nichts, wenn alles da ist).
    if (event.cron !== '17 3 * * *') {
      ctx.waitUntil((async () => { try { await ensureCols(env); await backfillMemberGames(env, 2); } catch (e) { console.log('member games backfill failed', e.code || e.message); } })());
      ctx.waitUntil((async () => {
        try { await ensureCols(env); const n = await sweepReservations(env); if (n) console.log('reservations expired', n); } catch (e) { console.log('reservation sweep failed', e.code || e.message); }
        // Mindestzahl nicht erreicht: am Vortag ab 12 Uhr einmal im Thread und per Direktnachricht an den Gastgeber erinnern.
        try { const n = await warnMinPlayers(env); if (n) console.log('min player warnings', n); } catch (e) { console.log('min warn failed', e.code || e.message); }
        try { const n = await sweepWaitlists(env, discordOn(env) ? (id) => syncParty(env, id, true) : null); if (n) console.log('waitlist moved up', n); } catch (e) { console.log('waitlist sweep failed', e.code || e.message); }
        try { const n = await linkLoggedPlays(env); if (n) console.log('rounds linked to plays', n); } catch (e) { console.log('round link failed', e.code || e.message); }
        // Namens-Frage noch offen: wer noch mit Discord-Namen gespeichert ist, erscheint anonym (siehe anon.js).
        try { const n = await sweepUnanswered(env, 10, discordOn(env) ? async (ids) => { for (const id of ids.slice(0, 15)) await syncParty(env, id, true).catch(() => {}); } : null); if (n) { console.log('anonymized until answered', n); if (discordOn(env)) await syncVotePoll(env).catch(() => {}); } } catch (e) { console.log('anon sweep failed', e.code || e.message); }
        try { const n = await linkCampaignPlays(env); if (n) console.log('campaign sessions linked to plays', n); } catch (e) { console.log('campaign link failed', e.code || e.message); }
        // Kampagnen: Sitzungen eine Woche vorher im Thread posten.
        try { const n = await postDueSessions(env); if (n) console.log('campaign sessions posted', n); } catch (e) { console.log('campaign sessions failed', e.code || e.message); }
        // Wunschspiele-Abstimmung in Discord: einige Tage vor dem Stammtisch posten, danach aktuell halten.
        try { const r = await syncVotePoll(env); if (r) console.log('vote post', r); } catch (e) { console.log('vote post failed', e.code || e.message); }
        // Übersicht offener Runden aktuell halten (bearbeitet nur, wenn sich etwas geändert hat, z. B. nach Mitternacht).
        if (discordOn(env)) { try { await refreshOverview(env); } catch (e) { console.log('overview refresh failed', e.code || e.message); } }
      })());
      return;
    }
    ctx.waitUntil((async () => {
      await env.DB.prepare('DELETE FROM rate WHERE ts < ?1').bind(Date.now() - 864e5).run();
      try { await refreshGeeklist(env); await syncExtras(env); } catch (e) { console.log('geeklist refresh/sync failed', e.code || e.message); }
      try { await fillGuestWeights(env, 40); } catch (e) { console.log('guest weights failed', e.code || e.message); }
      try { await ensureCols(env); const n = await pruneMemberGames(env); if (n) console.log('member games removed', n); } catch (e) { console.log('member games prune failed', e.code || e.message); }
      try { await backfillMemberGames(env); } catch (e) { console.log('member games backfill failed', e.code || e.message); }
      try { const n = await expireWanted(env); if (n) console.log('wanted expired', n); } catch (e) { console.log('wanted expire failed', e.code || e.message); }
      try { const n = await expireVotes(env); if (n) console.log('votes expired', n); } catch (e) { console.log('vote expire failed', e.code || e.message); }
      try { const n = await tidyCampaigns(env); if (n) console.log('campaigns tidied', n); } catch (e) { console.log('campaign tidy failed', e.code || e.message); }
      try { await ensureCols(env); await ensurePlayCols(env); const n = await linkLoggedPlays(env); if (n) console.log('rounds linked to plays', n); } catch (e) { console.log('round link failed', e.code || e.message); }
      try { await ensureCols(env); const n = await archiveOldThreads(env); if (n) console.log('party threads archived', n); } catch (e) { console.log('thread archive failed', e.code || e.message); }
      try { const n = await renameThreads(env); if (n) console.log('party threads renamed', n); } catch (e) { console.log('thread rename failed', e.code || e.message); }
      if (discordOn(env)) {
        try { const n = await tidyChannel(env); if (n) console.log('channel tidied', n); } catch (e) { console.log('channel tidy failed', e.code || e.message); }
        try { await refreshOverview(env); } catch (e) { console.log('overview refresh failed', e.code || e.message); }
      }
    })());
  },
};
