// Event-Chat: ein Discord-Thread je Event, gespiegelt auf der Events-Seite.
// Der Bot legt den Thread beim ersten Aufruf im Runden-Kanal an (Startnachricht + öffentlicher Thread).
// Die Seite liest die letzten Nachrichten (zwischengespeichert, damit nicht jeder Besucher Discord abfragt).
// Wer nicht in Discord ist, schreibt auf der Seite; der Bot postet das im Thread als „**Name** (Web): …“.
// Lesen fremder Nachrichten braucht im Discord Developer Portal die Option „Message Content Intent“.
// Namen auf der Seite: wer auf der Seite angemeldet war, mit dem öffentlichen Namen (Pseudonym bei „Anonym“),
// alle anderen Discord-Leute als „Discord-Nutzer“ (Seite ist öffentlich, Discord-Namen nicht ungefragt zeigen).
import { EVENTS, whoOf } from './eventpicks.js';
import { discord, discordOn, channelIds, ensureCols } from './discord.js';
import { PUB_SQL } from './anon.js';

const CACHE_MS = 8000, MAX_LEN = 500;
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
let tableOk = false, lastErr = '';
async function ensure(env) {
  if (tableOk) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_chat (event TEXT PRIMARY KEY, thread TEXT, cache TEXT, cache_at INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)').run();
  // Nachrichten von der Webseite: wer sie geschrieben hat (eigene löschen) und der Text ohne „(Web)“-Vorsatz.
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS event_chat_web (msg_id TEXT PRIMARY KEY, event TEXT NOT NULL, who TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL)').run();
  const { results: cols } = await env.DB.prepare('PRAGMA table_info(event_chat)').all();
  if (!cols.some((c) => c.name === 'sched')) await env.DB.prepare('ALTER TABLE event_chat ADD COLUMN sched TEXT').run();
  tableOk = true;
}

// Ortszeit Europe/Berlin -> ISO-Zeit (UTC), z. B. ('2027-01-30', '15:00').
function berlinIso(date, time) {
  const guess = Date.parse(`${date}T${time}:00Z`);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const shown = Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`);
  return new Date(guess - (shown - guess)).toISOString();
}
async function coverImage(env, origin) {
  try {
    if (!env.ASSETS) return null;
    const r = await env.ASSETS.fetch(new Request(origin + '/event/discord-cover.jpg'));
    if (!r.ok) return null;
    const u = new Uint8Array(await r.arrayBuffer()); let bin = '';
    for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return 'data:image/jpeg;base64,' + btoa(bin);
  } catch { return null; }
}
// Offizielles Discord-Server-Event (oben in der Seitenleiste unter „Events“), einmal je Event; verlinkt Seite und Chat-Thread.
// Bot braucht dafür die Berechtigung „Events erstellen“ (bzw. „Events verwalten“).
async function ensureScheduled(env, ev, thread, origin) {
  const guild = String(env.DISCORD_GUILD_ID || '').trim(); if (!guild || !thread) return;
  const lock = await env.DB.prepare("UPDATE event_chat SET sched = 'pending' WHERE event = ?1 AND sched IS NULL").bind(ev.id).run();
  if (!lock.meta.changes) return;
  try {
    const site = String(env.PUBLIC_URL || origin).replace(/\/$/, '');
    const body = {
      name: ev.name, privacy_level: 2, entity_type: 3,
      entity_metadata: { location: String(env.EVENT_LOCATION || 'Nerd Nexus Nürnberg').slice(0, 100) },
      scheduled_start_time: berlinIso(ev.date, ev.start), scheduled_end_time: berlinIso(ev.date, ev.end || '23:00'),
      description: `Nerd Nexus × Too Many Games: Spieleabend, Einlass ab ${ev.doors} Uhr, Start ${ev.start} Uhr.\nSpiele wünschen und sagen, was du erklären kannst: ${site}/#events\nChat zum Event: https://discord.com/channels/${guild}/${thread}`.slice(0, 1000),
    };
    const img = await coverImage(env, origin); if (img) body.image = img;
    const r = await discord(env, 'POST', `/guilds/${guild}/scheduled-events`, body);
    await env.DB.prepare('UPDATE event_chat SET sched = ?2 WHERE event = ?1').bind(ev.id, r.id).run();
    await discord(env, 'POST', `/channels/${thread}/messages`, { content: `📅 Das Event steht jetzt auch oben unter „Events“: https://discord.com/events/${guild}/${r.id}`, allowed_mentions: { parse: [] } }).catch(() => {});
  } catch (e) {
    console.log('scheduled event failed', e && e.message); lastErr = 'Server-Event: ' + String((e && e.message) || e).slice(0, 180);
    await env.DB.prepare('UPDATE event_chat SET sched = NULL WHERE event = ?1').bind(ev.id).run();
  }
}

// Thread holen oder einmalig anlegen. Gleichzeitige Aufrufe: nur wer die Zeile anlegt, erstellt den Thread.
async function threadOf(env, ev) {
  const row = await env.DB.prepare('SELECT thread FROM event_chat WHERE event = ?1').bind(ev.id).first();
  if (row && row.thread && row.thread !== 'pending') return row.thread;
  if (!discordOn(env)) return null;
  if (row && row.thread === 'pending') return null;
  const ins = await env.DB.prepare("INSERT OR IGNORE INTO event_chat(event, thread, created_at) VALUES(?1, 'pending', ?2)").bind(ev.id, new Date().toISOString()).run();
  if (!ins.meta.changes) return null;
  try {
    const ch = channelIds(env)[0], d = ev.date.split('-').reverse().join('.');
    const msg = await discord(env, 'POST', `/channels/${ch}/messages`, { content: `💬 **Event-Chat: ${ev.name}** (${d}, ab ${ev.doors} Uhr)\nFragen, Absprachen, wer bringt was mit: alles im Thread. Nachrichten von der Webseite erscheinen dort mit „(Web)“.`, allowed_mentions: { parse: [] } });
    const th = await discord(env, 'POST', `/channels/${ch}/messages/${msg.id}/threads`, { name: `${ev.name} · Event-Chat`.slice(0, 100), auto_archive_duration: 10080 });
    await env.DB.prepare('UPDATE event_chat SET thread = ?2 WHERE event = ?1').bind(ev.id, th.id).run();
    return th.id;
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

async function load(env, ev, fresh, origin) {
  const row = await env.DB.prepare('SELECT thread, cache, cache_at, sched FROM event_chat WHERE event = ?1').bind(ev.id).first();
  if (!fresh && row && row.cache && Date.now() - row.cache_at < CACHE_MS) return { thread: row.thread, ...JSON.parse(row.cache) };
  const thread = await threadOf(env, ev);
  if (!thread) return { thread: null, msgs: [] };
  if (!row || !row.sched) await ensureScheduled(env, ev, thread, origin);
  try {
    const d = await fetchMessages(env, ev, thread);
    await env.DB.prepare('UPDATE event_chat SET cache = ?2, cache_at = ?3 WHERE event = ?1').bind(ev.id, JSON.stringify(d), Date.now()).run();
    return { thread, ...d };
  } catch (e) {
    console.log('event chat read failed', e && e.message);
    return { thread, ...(row && row.cache ? JSON.parse(row.cache) : { msgs: [] }), stale: 1 };
  }
}

const out = (env, d, who, adm) => ({
  on: !!d.thread,
  link: d.thread && env.DISCORD_GUILD_ID ? `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${d.thread}` : '',
  msgs: d.msgs.map(({ who: w, ...m }) => ({ ...m, ...(w && (w === who || adm) ? { own: 1 } : {}) })),
  ...(adm && d.noContent ? { noContent: 1 } : {}),
  ...(adm && d.thread && lastErr ? { warn: lastErr } : {}),
  ...(adm && !d.thread ? { err: discordOn(env) ? lastErr || 'pending' : 'discord_off' } : {}),
});

// Routen /event-chat/:event; null, wenn der Pfad nicht passt.
export async function eventChatRoute(req, env, ctx, path, m, ip, h) {
  const mm = path.match(/^\/event-chat\/([a-z0-9-]{1,40})$/);
  if (!mm) return null;
  const { json, fail, body, allow } = h;
  const ev = EVENTS.find((e) => e.id === mm[1]); if (!ev) return fail(404, 'not_found');
  await ensureCols(env); await ensure(env);
  const adm = req.headers.has('x-admin-token') && (await h.isAdmin(req, env, ip));
  if (m === 'GET') {
    const w = await whoOf(req, env, ip, h, null, false), who = w.err ? '' : w.who;
    const r = json(out(env, await load(env, ev, false, new URL(req.url).origin), who, adm)); r.headers.set('cache-control', 'no-store'); return r;
  }
  if (m === 'POST') {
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
    return json(out(env, await load(env, ev, true, new URL(req.url).origin), w.who, adm));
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
    return json(out(env, await load(env, ev, true, new URL(req.url).origin), w.who, adm));
  }
  return fail(405, 'method_not_allowed');
}
