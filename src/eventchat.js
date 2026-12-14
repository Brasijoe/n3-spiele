// Event-Chat: ein eigener Discord-Kanal je Event (für alle in der Seitenleiste), gespiegelt auf der Events-Seite.
// Der Bot legt den Kanal beim ersten Aufruf an, in der Kategorie des Runden-Kanals. Braucht „Kanäle verwalten“,
// zum Sperren nach dem Event zusätzlich „Rollen verwalten“. Spalte „thread“ = Kanal-ID (historischer Name).
// Die Seite liest die letzten Nachrichten (zwischengespeichert, damit nicht jeder Besucher Discord abfragt).
// Wer nicht in Discord ist, schreibt auf der Seite; der Bot postet das im Kanal als „**Name** (Web): …“.
// Lesen fremder Nachrichten braucht im Discord Developer Portal die Option „Message Content Intent“.
// Namen auf der Seite: wer auf der Seite angemeldet war, mit dem öffentlichen Namen (Pseudonym bei „Anonym“),
// alle anderen Discord-Leute als „Discord-Nutzer“ (Seite ist öffentlich, Discord-Namen nicht ungefragt zeigen).
import { EVENTS, whoOf } from './eventpicks.js';
import { discord, discordOn, channelIds, ensureCols } from './discord.js';
import { PUB_SQL } from './anon.js';

const CACHE_MS = 8000, MAX_LEN = 500;
// TEST_TODAY (nur lokale Tests): Datum vorgeben, z. B. „2027-01-31“.
const today = (env) => (env && env.TEST_TODAY) || new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
let tableOk = false, lastErr = '';
async function ensure(env) {
  if (tableOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_chat (event TEXT PRIMARY KEY, thread TEXT, cache TEXT, cache_at INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)').run();
  // Nachrichten von der Webseite: wer sie geschrieben hat (eigene löschen) und der Text ohne „(Web)“-Vorsatz.
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_chat_web (msg_id TEXT PRIMARY KEY, event TEXT NOT NULL, who TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL)').run();
  const { results: cols } = await env.DB.prepare('PRAGMA table_info(event_chat)').all();
  if (!cols.some((c) => c.name === 'closed')) await env.DB.prepare('ALTER TABLE event_chat ADD COLUMN closed INTEGER').run();
  if (!cols.some((c) => c.name === 'kind')) await env.DB.prepare('ALTER TABLE event_chat ADD COLUMN kind TEXT').run();
  if (!cols.some((c) => c.name === 'repost')) await env.DB.prepare('ALTER TABLE event_chat ADD COLUMN repost TEXT').run();
  tableOk = true;
}

const starter = (ev) => `💬 **Event-Chat: ${ev.name}** (${ev.date.split('-').reverse().join('.')}, Einlass ab ${ev.doors} Uhr)\nFragen, Absprachen, wer bringt was mit: alles hier im Kanal. Nachrichten von der Webseite erscheinen hier mit „(Web)“.`;

// Admin: Hinweis auf den Chat unten im Kanal neu posten (der Kanal selbst bleibt). Der vorige Neu-Post wird gelöscht.
// Gibt es den Kanal in Discord noch? Wenn er gelöscht wurde, Eintrag entfernen, damit ein neuer angelegt wird.
async function alive(env, ev, thread) {
  try { await discord(env, 'GET', `/channels/${thread}`); return true; }
  catch (e) {
    if (!/discord 404/.test(String(e && e.message))) return true;
    await env.DB.prepare('DELETE FROM event_chat WHERE event = ?1 AND thread = ?2').bind(ev.id, thread).run();
    return false;
  }
}
const slug = (s) => String(s).toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90) || 'event';
// Schreiben für @everyone sperren (Senden + in Threads senden). Braucht beim Bot „Rollen verwalten“.
const DENY_SEND = String((1n << 11n) | (1n << 38n) | (1n << 35n) | (1n << 36n));

async function repost(env, ev, thread) {
  const ch = channelIds(env)[0], row = await env.DB.prepare('SELECT repost FROM event_chat WHERE event = ?1').bind(ev.id).first();
  if (row && row.repost) await discord(env, 'DELETE', `/channels/${ch}/messages/${row.repost}`).catch(() => {});
  const msg = await discord(env, 'POST', `/channels/${ch}/messages`, { content: `${starter(ev)}\n👉 Zum Chat: <#${thread}>`, allowed_mentions: { parse: [] } });
  await env.DB.prepare('UPDATE event_chat SET repost = ?2 WHERE event = ?1').bind(ev.id, msg.id).run();
}

// Nach dem Eventtag einmal: Abschlussnotiz, Kanal für alle schreibgeschützt (bleibt lesbar), Neu-Post im Kanal löschen.
async function closeThread(env, ev) {
  const row = await env.DB.prepare('SELECT thread, repost, closed FROM event_chat WHERE event = ?1').bind(ev.id).first();
  if (!row || !row.thread || row.thread === 'pending' || row.closed || !discordOn(env)) return;
  const lock = await env.DB.prepare('UPDATE event_chat SET closed = 1 WHERE event = ?1 AND closed IS NULL').bind(ev.id).run();
  if (!lock.meta.changes) return;
  await discord(env, 'POST', `/channels/${row.thread}/messages`, { content: `🎲 ${ev.name} ist vorbei, danke an alle! Der Chat wird geschlossen, nachlesen geht weiter.`, allowed_mentions: { parse: [] } }).catch(() => {});
  await discord(env, 'PUT', `/channels/${row.thread}/permissions/${env.DISCORD_GUILD_ID}`, { type: 0, allow: '0', deny: DENY_SEND }).catch((e) => console.log('event chat close failed', e && e.message));
  if (row.repost) await discord(env, 'DELETE', `/channels/${channelIds(env)[0]}/messages/${row.repost}`).catch(() => {});
  await env.DB.prepare('UPDATE event_chat SET cache_at = 0 WHERE event = ?1').bind(ev.id).run();
}

// Kanal holen oder einmalig anlegen (eigener Textkanal fürs Event, für alle in der Seitenleiste sichtbar,
// in derselben Kategorie wie der Runden-Kanal). Gleichzeitige Aufrufe: nur wer die Zeile anlegt, erstellt ihn.
// Früher war der Chat ein Thread: der wird mit Hinweis auf den neuen Kanal archiviert, der Kanal neu angelegt.
async function threadOf(env, ev) {
  let moved = null, row = await env.DB.prepare('SELECT thread, kind, repost FROM event_chat WHERE event = ?1').bind(ev.id).first();
  if (row && row.thread && row.thread !== 'pending' && row.kind === 'channel') return row.thread;
  if (!discordOn(env) || !env.DISCORD_GUILD_ID) return null;
  if (row && row.thread && row.thread !== 'pending') {
    const gone = await env.DB.prepare("DELETE FROM event_chat WHERE event = ?1 AND thread = ?2 AND (kind IS NULL OR kind != 'channel')").bind(ev.id, row.thread).run();
    if (!gone.meta.changes) return null;
    const old = row.thread, ch0 = channelIds(env)[0];
    if (row.repost) await discord(env, 'DELETE', `/channels/${ch0}/messages/${row.repost}`).catch(() => {});
    moved = old;
    row = null;
  }
  // Hängengebliebenes „pending“ (Anlegen abgebrochen) nach einer Minute aufräumen.
  if (row && row.thread === 'pending') {
    const old = await env.DB.prepare("DELETE FROM event_chat WHERE event = ?1 AND thread = 'pending' AND created_at < ?2").bind(ev.id, new Date(Date.now() - 60000).toISOString()).run();
    if (!old.meta.changes) return null;
  }
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO event_chat(event, thread, created_at) VALUES(?1, 'pending', ?2)").bind(ev.id, new Date().toISOString()).run();
  if (!ins.meta.changes) return null;
  try {
    const ch = channelIds(env)[0], base = await discord(env, 'GET', `/channels/${ch}`);
    const nc = await discord(env, 'POST', `/guilds/${env.DISCORD_GUILD_ID}/channels`, { name: slug(ev.name), type: 0, topic: `Event-Chat: ${ev.name}, ${ev.date.split('-').reverse().join('.')}`, ...(base.parent_id ? { parent_id: base.parent_id } : {}) });
    await discord(env, 'POST', `/channels/${nc.id}/messages`, { content: starter(ev), allowed_mentions: { parse: [] } }).catch(() => {});
    await env.DB.prepare("UPDATE event_chat SET thread = ?2, kind = 'channel' WHERE event = ?1").bind(ev.id, nc.id).run();
    // Alten Thread (Vorversion) mit Hinweis schließen; die Startnachricht im Runden-Kanal verweist dann auf den neuen Kanal.
    if (moved) {
      const old = moved;
      await discord(env, 'POST', `/channels/${old}/messages`, { content: `➡️ Der Event-Chat ist umgezogen: <#${nc.id}>`, allowed_mentions: { parse: [] } }).catch(() => {});
      await discord(env, 'PATCH', `/channels/${old}`, { archived: true, locked: true }).catch(() => {});
    }
    return nc.id;
  } catch (e) {
    console.log('event chat thread failed', e && e.message); lastErr = String((e && e.message) || e).slice(0, 200);
    await env.DB.prepare('DELETE FROM event_chat WHERE event = ?1').bind(ev.id).run();
    return null;
  }
}

// Discord-Text lesbar machen: Erwähnungen, eigene Emojis, Kanäle.
function clean(m, names) {
  let s = String(m.content || '');
  s = s.replace(/<@!?(\d+)>/g, (_, id) => '@' + (names.get(id) || 'Discord-Nutzer'));
  s = s.replace(/<a?:(\w+):\d+>/g, ':$1:').replace(/<#\d+>/g, '#Kanal').replace(/<@&\d+>/g, '@Rolle');
  if (!s && (m.attachments || []).length) s = '📎 ' + m.attachments.length + (m.attachments.length === 1 ? ' Anhang' : ' Anhänge');
  if (!s && (m.sticker_items || []).length) s = '🏷️ Sticker';
  return s.slice(0, 2000);
}

// Nachrichten aus Discord holen und für die Seite aufbereiten (älteste zuerst).
async function fetchMessages(env, ev, thread) {
  const raw = await discord(env, 'GET', `/channels/${thread}/messages?limit=60`);
  const msgs = (Array.isArray(raw) ? raw : []).filter((m) => m.type === 0 || m.type === 19);
  const web = new Map(), names = new Map();
  if (msgs.length) {
    const ids = msgs.map((m) => m.id);
    const { results } = await env.DB.prepare(`SELECT msg_id, who, name, text FROM event_chat_web WHERE msg_id IN (${ids.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...ids).all();
    for (const r of results) web.set(r.msg_id, r);
    const users = [...new Set(msgs.flatMap((m) => [m.author && m.author.id, ...(m.mentions || []).map((u) => u.id)]).filter(Boolean))];
    if (users.length) {
      const { results: mem } = await env.DB.prepare(`SELECT m.discord_id AS id, ${PUB_SQL} AS name FROM members m WHERE m.discord_id IN (${users.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...users).all();
      for (const r of mem) names.set(r.id, r.name);
    }
  }
  let hidden = 0;
  const out = [];
  for (const m of msgs.reverse()) {
    const w = web.get(m.id);
    if (w) { out.push({ id: m.id, name: w.name, text: w.text, at: m.timestamp, web: 1, who: w.who }); continue; }
    if (m.author && m.author.bot) continue; // übrige Bot-Nachrichten (Hinweise) nicht spiegeln
    const text = clean(m, names);
    if (!text) { hidden++; continue; } // ohne „Message Content Intent“ liefert Discord leeren Text
    out.push({ id: m.id, name: names.get(m.author.id) || 'Discord-Nutzer', text, at: m.timestamp });
  }
  return { msgs: out, noContent: hidden > 0 && out.every((x) => x.web) };
}

async function load(env, ev, fresh) {
  const row = await env.DB.prepare('SELECT thread, cache, cache_at FROM event_chat WHERE event = ?1').bind(ev.id).first();
  if (!fresh && row && row.cache && Date.now() - row.cache_at < CACHE_MS) return { thread: row.thread, ...JSON.parse(row.cache) };
  // Nach dem Event keinen neuen Kanal mehr anlegen.
  const thread = today(env) > ev.date ? (row && row.thread && row.thread !== 'pending' ? row.thread : null) : await threadOf(env, ev);
  if (!thread) return { thread: null, msgs: [] };
  try {
    const d = await fetchMessages(env, ev, thread);
    await env.DB.prepare('UPDATE event_chat SET cache = ?2, cache_at = ?3 WHERE event = ?1').bind(ev.id, JSON.stringify(d), Date.now()).run();
    return { thread, ...d };
  } catch (e) {
    console.log('event chat read failed', e && e.message);
    if (/discord 404/.test(String(e && e.message)) && today(env) <= ev.date) await env.DB.prepare('DELETE FROM event_chat WHERE event = ?1 AND thread = ?2').bind(ev.id, thread).run();
    return { thread, ...(row && row.cache ? JSON.parse(row.cache) : { msgs: [] }), stale: 1 };
  }
}

const out = (env, d, who, adm) => ({
  on: !!d.thread,
  link: d.thread && env.DISCORD_GUILD_ID ? `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${d.thread}` : '',
  msgs: d.msgs.map(({ who: w, ...m }) => ({ ...m, ...(w && (w === who || adm) ? { own: 1 } : {}) })),
  ...(adm && d.noContent ? { noContent: 1 } : {}),
  ...(adm && !d.thread ? { err: discordOn(env) ? lastErr || 'pending' : 'discord_off' } : {}),
});

// Routen /event-chat/:event; null, wenn der Pfad nicht passt.
export async function eventChatRoute(req, env, ctx, path, m, ip, h) {
  const mm = path.match(/^\/event-chat\/([a-z0-9-]{1,40})(\/repost)?$/);
  if (!mm) return null;
  const { json, fail, body, allow } = h;
  const ev = EVENTS.find((e) => e.id === mm[1]); if (!ev) return fail(404, 'not_found');
  await ensureCols(env); await ensure(env);
  const adm = req.headers.has('x-admin-token') && (await h.isAdmin(req, env, ip));
  if (mm[2]) {
    if (m !== 'POST') return fail(405, 'method_not_allowed');
    if (!adm) return fail(403, 'forbidden');
    if (today(env) > ev.date) return fail(409, 'closed');
    let thread = await threadOf(env, ev);
    if (thread && !(await alive(env, ev, thread))) thread = await threadOf(env, ev);
    if (!thread) return json({ error: 'chat_off', detail: lastErr || 'Discord nicht erreichbar' }, 503);
    try { await repost(env, ev, thread); } catch (e) { return json({ error: 'discord_failed', detail: String((e && e.message) || e).slice(0, 200) }, 502); }
    return json({ ok: true, ...out(env, await load(env, ev, true), '', adm) });
  }
  if (m === 'GET') {
    if (today(env) > ev.date) await closeThread(env, ev);
    const w = await whoOf(req, env, ip, h, null, false), who = w.err ? '' : w.who;
    const r = json(out(env, await load(env, ev, false), who, adm)); r.headers.set('cache-control', 'no-store'); return r;
  }
  if (m === 'POST') {
    if (today(env) > ev.date) return fail(409, 'closed');
    if (!discordOn(env)) return fail(503, 'chat_off');
    if (!(await allow(env, 'evchat:' + ip, 20, 600))) return fail(429, 'rate_limited');
    if (!(await allow(env, 'evchat-all', 600, 86400))) return fail(429, 'rate_limited');
    const b = await body(req);
    const w = await whoOf(req, env, ip, h, b, true); if (w.err) return fail(400, w.err);
    const text = str(b.text, MAX_LEN + 1).replace(/\r/g, '');
    if (!text) return fail(400, 'invalid');
    if (text.length > MAX_LEN) return fail(400, 'too_long');
    const thread = await threadOf(env, ev); if (!thread) return fail(503, 'chat_off');
    const name = w.name.replace(/[*_`~|\\]/g, '');
    const msg = await discord(env, 'POST', `/channels/${thread}/messages`, { content: `**${name}** (Web): ${text}`, allowed_mentions: { parse: [] } });
    await env.DB.prepare('INSERT INTO event_chat_web(msg_id, event, who, name, text, created_at) VALUES(?1,?2,?3,?4,?5,?6)').bind(msg.id, ev.id, w.who, w.name, text, new Date().toISOString()).run();
    return json(out(env, await load(env, ev, true), w.who, adm));
  }
  if (m === 'DELETE') {
    // Eigene Web-Nachricht löschen; Admin: jede Nachricht (für fremde braucht der Bot „Nachrichten verwalten“).
    const id = str(new URL(req.url).searchParams.get('id'), 30);
    if (!/^\d+$/.test(id)) return fail(400, 'invalid');
    const w = adm ? { who: '' } : await whoOf(req, env, ip, h, null, false);
    const row = await env.DB.prepare('SELECT who FROM event_chat_web WHERE msg_id = ?1 AND event = ?2').bind(id, ev.id).first();
    if (!adm && (w.err || !row || row.who !== w.who)) return fail(403, 'forbidden');
    const thread = await threadOf(env, ev); if (!thread) return fail(503, 'chat_off');
    try { await discord(env, 'DELETE', `/channels/${thread}/messages/${id}`); }
    catch (e) { if (!/discord 404/.test(String(e && e.message))) return fail(502, 'discord_failed'); }
    await env.DB.prepare('DELETE FROM event_chat_web WHERE msg_id = ?1').bind(id).run();
    return json(out(env, await load(env, ev, true), w.who, adm));
  }
  return fail(405, 'method_not_allowed');
}
