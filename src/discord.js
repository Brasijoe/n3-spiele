// Discord-Bot als HTTP-Interactions-Endpoint (kein dauerhaft laufender Prozess nötig).
// Befehle: /party (Spielrunde anlegen), /log (Partie eintragen). Buttons: Dabei / Absagen / Partie eintragen.
import { bggSearch } from './bgg.js';
import { warmCover } from './games.js';
import { bringButton, bringSubmit } from './membergames.js';
import { wantedButton, wantedSubmit } from './wanted.js';
import { campaignButton, campaignSubmit, openCampaignCount } from './campaigns.js';
import { votePollButton, voteAddButton, voteAddSubmit, syncVotePoll } from './votepost.js';
import { defaultAnon, setAnon, anonDefault } from './anon.js';
import { eventJoinButton } from './eventchat.js';
import { promoteWaitlist, addWait, removeWait, waitOf, waitPos } from './waitlist.js';
import { getBooking, isMember, canJoin, isStammtisch, nextStammtische, ruleText, introOk, INTRO_HELP, guestsPaused, pauseText } from './booking.js';

const enc = new TextEncoder();
const hex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 20);
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
}
export const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const codeHash = (c) => sha256('n3-member:' + normCode(c));
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne I, O, 0, 1
function newMemberCode() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(b, (x) => ALPHA[x % ALPHA.length]).join('');
}
const showCode = (c) => c.slice(0, 4) + '-' + c.slice(4);
const ownsRound = async (row, uid) => (row.host_discord && row.host_discord === uid) || (await sha256('discord:' + uid)) === row.host_key_hash;
export const reply = (data) => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
export const say = (content) => reply({ type: 4, data: { content, flags: 64 } }); // nur für die Person sichtbar

export async function verifySignature(pubKeyHex, sigHex, timestamp, bodyText) {
  if (!pubKeyHex || !sigHex || !timestamp) return false;
  try {
    let key;
    try { key = await crypto.subtle.importKey('raw', hex(pubKeyHex), { name: 'Ed25519' }, false, ['verify']); }
    catch { key = await crypto.subtle.importKey('raw', hex(pubKeyHex), { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }, false, ['verify']); }
    const algo = key.algorithm.name;
    return await crypto.subtle.verify(algo, key, hex(sigHex), enc.encode(timestamp + bodyText));
  } catch { return false; }
}

// ---- Datum (Europe/Berlin) ----
export const berlin = (d = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
};
const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export function nextTuesday(now = new Date()) {
  const b = berlin(now); let add = (2 - b.wd + 7) % 7;
  if (add === 0 && b.hour >= 18) add = 7;
  return addDays(b.date, add);
}
// Standardtermin: der nächste von „Dienstag 18:00“ und „erster Samstag im Monat 18:00“.
export function nextEventDate(now = new Date()) {
  const b = berlin(now), tue = nextTuesday(now);
  const firstSat = (y, m) => { const d = new Date(Date.UTC(y, m, 1, 12)); d.setUTCDate(1 + ((6 - d.getUTCDay() + 7) % 7)); return d.toISOString().slice(0, 10); };
  let y = +b.date.slice(0, 4), m = +b.date.slice(5, 7) - 1, sat = firstSat(y, m);
  if (sat < b.date || (sat === b.date && b.hour >= 18)) sat = firstSat(m === 11 ? y + 1 : y, (m + 1) % 12);
  return sat < tue ? sat : tue;
}
export function parseDate(input, now = new Date()) {
  const s = str(input, 20).toLowerCase(); const b = berlin(now);
  if (!s) return nextEventDate(now);
  if (s === 'heute') return b.date;
  if (s === 'morgen') return addDays(b.date, 1);
  if (isDate(s)) return s;
  const m = /^(\d{1,2})\.(\d{1,2})\.?(\d{4})?$/.exec(s);
  if (m) {
    let y = m[3] ? +m[3] : +b.date.slice(0, 4);
    let iso = `${y}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
    if (!m[3] && iso < b.date) iso = `${y + 1}${iso.slice(4)}`;
    return isDate(iso) ? iso : null;
  }
  return null;
}
export function hasStarted(r, now = new Date()) {
  return r.date <= berlin(now).date; // ab dem Tag der Runde (deutsche Zeit)
}
export const berlinToday = () => berlin().date;
// Standardtermin nach der Regel aus der Verwaltung: heute, wenn Stammtisch ist und es noch vor 18 Uhr ist, sonst der nächste.
export function nextStammtischDate(rule, now = new Date()) {
  const b = berlin(now), from = b.hour < 18 ? b.date : addDays(b.date, 1);
  return nextStammtische(from, rule, 1, 400)[0] || nextEventDate(now);
}
const fmtDay = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;
// Antwort für Nicht-Mitglieder, die einen anderen Tag wollen.
const joinMembersOnly = (rule) => `Diese Runde ist nicht an einem Stammtisch-Tag, da können nur Mitglieder (mit der Mitgliederrolle) mitspielen. Ohne Mitgliederrolle kannst du an Stammtisch-Tagen (${ruleText(rule)}) und bei Event-Runden mitspielen. Nächste Stammtisch-Termine: ${nextStammtische(berlinToday(), rule, 4).map(fmtDay).join(', ')}`;
const stammtischOnly = (rule) => `Ohne Mitgliederrolle kannst du Runden nur an Stammtisch-Tagen anbieten (${ruleText(rule)}). Nächste Termine: ${nextStammtische(berlinToday(), rule, 4).map(fmtDay).join(', ')}\nFür andere Tage brauchst du einen Event-Code oder fragst ein Mitglied.`;
// Erste Zeile der Discord-Nachricht; bei Runden mit Event-Code steht der Eventname dabei.
export const headline = (r) => `**${r.host}** sucht Mitspielende${r.event_name ? ` am Event „${r.event_name}“` : ''}!`;
export const fmtDate = (iso) => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; };
export const wdName = (iso) => ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'][new Date(iso + 'T12:00:00Z').getUTCDay()];

// ---- Mindestzahl ----
// min_players (inkl. Gastgeber, NULL = keine): Die Runde „steht“, sobald so viele fest dabei sind. Reservierte Plätze zählen
// nicht mit, weil sie noch nicht bestätigt sind. Gibt null zurück, wenn keine Mindestzahl gesetzt ist.
export function minInfo(r, now = new Date().toISOString()) {
  const min = Number(r && r.min_players) || 0; if (min < 2) return null;
  let att = {}; try { att = JSON.parse(r.attendees || '{}'); } catch { /* leer */ }
  const have = Object.values(att).filter((a) => a && !a.out && !a.res).length + 1;
  return { min, have, ok: have >= min, missing: Math.max(0, min - have) };
}
export const minText = (mi) => (mi.ok ? `✅ Mindestzahl erreicht (${mi.have}/${mi.min}) – die Runde findet statt` : `⏳ Mindestens ${mi.min}: es ${mi.missing === 1 ? 'fehlt noch 1' : `fehlen noch ${mi.missing}`}`);
// „3-5“ (mind.–max.) oder „5“ (nur Plätze) aus dem Bearbeiten-Fenster in Discord.
export function parseSeats(v) {
  const m = /^\s*(\d{1,2})\s*(?:[-–\/]\s*(\d{1,2}))?\s*$/.exec(String(v || ''));
  if (!m) return null;
  return m[2] ? { min: +m[1], seats: +m[2] } : { min: null, seats: +m[1] };
}

// ---- Nachricht ----
export function view(r, env = {}) {
  const att = JSON.parse(r.attendees || '{}'), now = new Date().toISOString();
  // Reservierte Plätze (Runde aus „Hat jemand …?“): zählen als belegt, bis bestätigt, abgesagt, abgelaufen oder freigegeben.
  const live = Object.entries(att).filter(([, a]) => !a.out && !resExpired(a, now));
  const tag = ([k, a]) => (/^d\d{5,}$/.test(k) ? `<@${k.slice(1)}>` : a.name) + (a.teach ? ' 🎓' : '');
  const people = live.filter(([, a]) => !a.res).map(tag);
  const reserved = live.filter(([, a]) => a.res).map((e) => `${tag(e)} (${e[1].until ? 'bis ' + berlinTime(e[1].until) : 'bis zur Bestätigung'})`);
  const taken = live.length + 1, free = Math.max(0, r.seats - taken);
  const logged = !!r.play_id;
  const hostTxt = r.host_discord ? `<@${r.host_discord}>` : r.host;
  const gameTxt = r.game + (r.year ? ` (${r.year})` : '');
  // Klare Felder statt langer Textzeile: Feldnamen fett, Werte normal, keine Leerräume.
  const bar = '🟧'.repeat(Math.min(taken, r.seats)) + '⬜'.repeat(Math.max(0, r.seats - taken));
  const dabei = [`👑 ${hostTxt}${r.host_teach ? ' 🎓' : ''}`, ...people.map((x) => '🙋 ' + x), ...(logged ? [] : reserved.map((x) => '⏳ ' + x + ' – reserviert'))].join('\n').slice(0, 1000);
  // Warteliste: wer nachrückt, sobald ein Platz frei wird (Reihenfolge der Anmeldung).
  const wl = logged ? [] : waitOf(r);
  const wlTxt = wl.map((e, n) => `${n + 1}. ${/^d\d{5,}$/.test(e.k) ? `<@${e.k.slice(1)}>` : e.did ? `<@${e.did}>` : e.name}`).join('\n').slice(0, 1000);
  const fields = logged
    ? [{ name: '✅ Gespielt am', value: fmtDate(r.date) }, { name: `👥 Spielende (${taken})`, value: dabei }]
    : [
      { name: '📅 Wann', value: `${wdName(r.date)}, ${fmtDate(r.date)}${r.time ? ` · ${r.time} Uhr` : ''}` },
      { name: `🪑 ${r.seats} Plätze`, value: `${bar}  ${free ? `noch ${free} frei` : '🔒 voll'}${minInfo(r) ? '\n' + minText(minInfo(r)) : ''}` },
      { name: '👥 Dabei', value: dabei },
      ...(wl.length ? [{ name: `🕒 Warteliste (${wl.length})`, value: wlTxt }] : []),
    ];
  if (r.note) fields.push({ name: '💬 Hinweis', value: r.note.slice(0, 500) });
  // Eine Karte: Titel, Angaben, darunter das große Bild (Discord setzt Bilder immer ans Ende).
  const embed = { title: '🎲 ' + gameTxt, color: logged ? 0x2e7d32 : free ? 0xe8a33d : 0x8a8a8a, fields };
  if (logged) embed.footer = { text: 'Als gespielt registriert' };
  if (r.game_id) {
    embed.url = 'https://boardgamegeek.com/boardgame/' + r.game_id;
    if (env.PUBLIC_URL) embed.image = { url: `${env.PUBLIC_URL.replace(/\/$/, '')}/api/cover/${r.game_id}-big.jpg` };
  }
  const embeds = [embed];
  const components = logged ? [] : [{ type: 1, components: [
    // Voll: derselbe Knopf setzt auf die Warteliste (reservierte Personen bestätigen damit weiterhin ihren Platz).
    free || reserved.length
      ? { type: 2, style: 3, label: 'Ich bin dabei', emoji: { name: '✋' }, custom_id: 'join:' + r.id }
      : { type: 2, style: 1, label: 'Auf die Warteliste', emoji: { name: '🕒' }, custom_id: 'join:' + r.id },
    { type: 2, style: 2, label: 'Absagen', custom_id: 'leave:' + r.id },
    { type: 2, style: 1, label: 'Verwalten (Ersteller)', emoji: { name: '⚙️' }, custom_id: 'manage:' + r.id },
  ] }];
  return { embeds, components, allowed_mentions: { parse: [] } };
}

// Nur der Ersteller sieht diese Schaltflächen (kurzlebige Nachricht, nur für ihn sichtbar).
const managePanel = (r) => ({ type: 7, data: { content: `**Runde verwalten:** ${r.game}`, embeds: [], components: [{ type: 1, components: [
  { type: 2, style: 1, label: 'Als gespielt registrieren', custom_id: 'log:' + r.id },
  { type: 2, style: 2, label: 'Bearbeiten', custom_id: 'edit:' + r.id },
  ...(hasReservations(r) ? [{ type: 2, style: 2, label: 'Reservierungen freigeben', custom_id: 'release:' + r.id }] : []),
  { type: 2, style: 4, label: 'Stornieren', custom_id: 'cancel:' + r.id },
] }] } });
// ---------- Reservierungen ----------
// Eintrag {name, at, res: 1, until: ISO|null}: Platz ist für die Person reserviert. until = null bleibt bis zur Bestätigung/Freigabe.
export const resExpired = (a, now = new Date().toISOString()) => !!(a && a.res && a.until && a.until < now);
const berlinTime = (iso) => new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', weekday: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso)).replace(',', '') + ' Uhr';
export const hasReservations = (r) => { try { return Object.values(JSON.parse(r.attendees || '{}')).some((a) => a && a.res && !a.out && !resExpired(a)); } catch { return false; } };
// Abgelaufene Reservierungen als abgesagt markieren (gibt die aktuelle Zeile zurück). all = true gibt alle frei (Gastgeber).
export async function expireReservations(env, row, all = false) {
  if (!row) return row;
  let att; try { att = JSON.parse(row.attendees || '{}'); } catch { return row; }
  const now = new Date().toISOString(); let n = 0;
  for (const a of Object.values(att)) if (a && a.res && !a.out && (all || resExpired(a, now))) { a.out = 1; n++; }
  if (!n) return row;
  const js = JSON.stringify(att);
  await env.DB.prepare('UPDATE parties SET attendees = ?1 WHERE id = ?2 AND attendees = ?3').bind(js, row.id, row.attendees).run();
  return { ...row, attendees: js };
}
// Alle 20 Minuten: abgelaufene Reservierungen freigeben und den Discord-Post aktualisieren.
export async function sweepReservations(env) {
  const { results } = await env.DB.prepare("SELECT * FROM parties WHERE attendees LIKE '%\"res\":1%' AND date >= ?1 LIMIT 50").bind(berlinToday()).all();
  let n = 0;
  for (const r of results) { const f = await expireReservations(env, r); if (f !== r) { n++; await promoteWaitlist(env, f.id); if (f.discord_msg && env.DISCORD_BOT_TOKEN) await syncParty(env, f.id, true).catch((e) => console.log('res sync failed', e && e.message)); } }
  return n;
}
const done = (text) => reply({ type: 7, data: { content: text, embeds: [], components: [] } });
function editModal(r) {
  const row = (custom_id, label, value, extra = {}) => ({ type: 1, components: [{ type: 4, custom_id, label, style: 1, value: String(value == null ? '' : value), required: true, ...extra }] });
  return { type: 9, data: { custom_id: 'edit:' + r.id, title: 'Spielrunde bearbeiten', components: [
    row('spiel', 'Spiel', r.game, { max_length: 120 }),
    row('datum', 'Datum (z. B. 17.11. oder 2026-11-17)', fmtDate(r.date), { max_length: 20 }),
    row('uhrzeit', 'Uhrzeit (HH:MM)', r.time || '18:00', { max_length: 5, min_length: 5 }),
    row('plaetze', 'Plätze (z. B. 5) oder mind.-max. (z. B. 3-5)', r.min_players ? `${r.min_players}-${r.seats}` : r.seats, { max_length: 5 }),
    row('hinweis', 'Hinweis / kurze Vorstellung', r.note || '', { required: false, max_length: 500, style: 2 }),
  ] } };
}

const modOf = (i) => { const p = BigInt((i.member && i.member.permissions) || '0'); return (p & 0x20n) !== 0n || (p & 0x8n) !== 0n; };
// i._pub: Alias, wenn die Person anonym erscheinen möchte (gesetzt in handleInteraction).
export const who = (i) => {
  const u = (i.member && i.member.user) || i.user || {};
  return { id: u.id, name: str(i._pub || (i.member && i.member.nick) || u.global_name || u.username || 'Spieler', 40) };
};
const opt = (i, name) => { const o = (i.data.options || []).find((x) => x.name === name); return o ? o.value : undefined; };

async function cmdParty(i, env, ctx) {
  const w = who(i);
  const raw = str(opt(i, 'spiel'), 160);
  if (!raw) return say('Bitte ein Spiel angeben.');
  // Autocomplete liefert "id|Name|Jahr"; freier Text bleibt möglich.
  let gameId = null, game = raw, year = null;
  const m = /^(\d+)\|(.*?)\|(\d*)$/.exec(raw);
  if (m) { gameId = +m[1]; game = m[2]; year = m[3] ? +m[3] : null; }
  const rule = await getBooking(env), roles = (i.member && i.member.roles) || [];
  const date = opt(i, 'datum') ? parseDate(opt(i, 'datum')) : nextStammtischDate(rule); if (!date) return say('Datum nicht verstanden. Beispiele: 2026-11-17, 17.11., heute, morgen.');
  const time = str(opt(i, 'uhrzeit') || '18:00', 5); if (!/^\d{2}:\d{2}$/.test(time)) return say('Uhrzeit bitte als HH:MM, z. B. 18:00.');
  const seats = Number(opt(i, 'plaetze') || 4); if (!(seats >= 2 && seats <= 30)) return say('Plätze: 2 bis 30.');
  const minP = opt(i, 'mindestens') ? Number(opt(i, 'mindestens')) : null;
  if (minP != null && !(minP >= 2 && minP <= seats)) return say(`Mindestens: 2 bis ${seats} (nicht mehr als Plätze).`);
  const note = str(opt(i, 'hinweis'), 500);
  if (!isMember(rule, roles)) {
    if (guestsPaused(rule, berlinToday())) return say(pauseText(rule));
    if (date < berlinToday()) return say('Das Datum liegt in der Vergangenheit.');
    if (!isStammtisch(date, rule)) return say(stammtischOnly(rule));
    if (!introOk(note)) return say(INTRO_HELP + ' Bitte `/party` noch einmal mit `hinweis` ausfüllen.');
  }
  const id = newId();
  await env.DB.prepare("INSERT INTO parties(id, game_id, game, guest, year, date, time, seats, host, host_key_hash, note, attendees, created_at, host_discord, min_players) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'{}',?12,?13,?14)")
    .bind(id, gameId, game.slice(0, 120), 0, year, date, time, seats, w.name, await sha256('discord:' + w.id), note, new Date().toISOString(), w.id, minP).run();
  const row = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(id).first();
  // Per REST posten, damit wir die Nachricht später aktualisieren können; sonst normale Antwort.
  try {
    if (i.channel_id && env.DISCORD_BOT_TOKEN) { await announceParty(env, id, i.channel_id, false, ctx); return say('Runde angelegt ✓ – sie steht jetzt im Kanal.'); }
  } catch (e) { console.log('announce failed', e && e.message); }
  return reply({ type: 4, data: { content: `**${w.name}** sucht Mitspielende!`, ...view(row, env) } });
}

async function cmdLog(i, env) {
  const raw = str(opt(i, 'spiel'), 160);
  let gameId = null, game = raw, year = null;
  const m = /^(\d+)\|(.*?)\|(\d*)$/.exec(raw);
  if (m) { gameId = +m[1]; game = m[2]; year = m[3] ? +m[3] : null; }
  const players = Number(opt(i, 'spieler')); if (!game || !(players >= 1 && players <= 99)) return say('Bitte Spiel und Spielerzahl angeben.');
  const date = parseDate(opt(i, 'datum') || 'heute'); if (!date) return say('Datum nicht verstanden.');
  const dur = opt(i, 'dauer');
  const w = who(i), pid = newId();
  await env.DB.prepare("INSERT INTO plays(id, game_id, game, guest, year, date, players, winner, note, duration, first_play, created_at, logged_by, via, by_discord) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,0,?11,?12,'discord',?13)")
    .bind(pid, gameId, game.slice(0, 120), 0, year, date, players, str(opt(i, 'sieger'), 80), str(opt(i, 'hinweis'), 200), dur ? Math.round(Number(dur)) : null, new Date().toISOString(), w.name, w.id).run();
  const msg = `Eingetragen: ${game}, ${players} Spielende, ${fmtDate(date)} ✓`;
  // War an dem Tag eine Runde geplant? Gleiches Spiel: direkt verknüpfen. Anderes Spiel: nachfragen, ob es diese Runde war.
  const { results: rounds } = await env.DB.prepare('SELECT id, game_id, game, date, time FROM parties WHERE date = ?1 AND play_id IS NULL ORDER BY time LIMIT 4').bind(date).all();
  if (!rounds.length) return say(msg);
  const hit = rounds.find((r) => sameGame(r, { game_id: gameId, game }));
  if (hit) {
    const r = await env.DB.prepare('UPDATE parties SET play_id = ?1 WHERE id = ?2 AND play_id IS NULL').bind(pid, hit.id).run();
    if (r.meta && r.meta.changes) { try { await syncParty(env, hit.id, true); } catch (e) { console.log('party sync after /log failed', e && e.message); } return say(`${msg}\nMit der Runde **${hit.game}** (${fmtDate(hit.date)}${hit.time ? ', ' + hit.time : ''}) verknüpft.`); }
    return say(msg);
  }
  return reply({ type: 4, data: { flags: 64, content: `${msg}\n\nAn diesem Tag war ${rounds.length === 1 ? 'eine Runde' : 'mehr als eine Runde'} geplant. **War deine Partie diese Runde?** Dann wird sie als gespielt markiert und deine Partie zählt für die Runde.`,
    components: [{ type: 1, components: rounds.map((r) => ({ type: 2, style: 1, label: `Ja: ${r.game}${r.time ? ' ' + r.time : ''}`.slice(0, 80), custom_id: `plink:${r.id}:${pid}` }))
      .concat([{ type: 2, style: 2, label: 'Nein, spontan gespielt', custom_id: `plink:-:${pid}` }]) }] } });
}

// Antwort auf die Frage nach /log: Partie mit der gewählten Runde verknüpfen (Spiel wird auf das der Runde gesetzt).
async function playLinkButton(i, env) {
  const [, partyId, playId] = String(i.data.custom_id).split(':');
  if (partyId === '-') return done('Ok, als „Spontan gespielt“ eingetragen ✓');
  const w = who(i);
  const play = await env.DB.prepare('SELECT id, by_discord FROM plays WHERE id = ?1').bind(playId).first();
  if (!play) return done('Diese Partie gibt es nicht mehr.');
  if (play.by_discord && play.by_discord !== w.id) return say('Nur wer die Partie eingetragen hat, kann das beantworten.');
  if (await env.DB.prepare('SELECT 1 FROM parties WHERE play_id = ?1').bind(playId).first()) return done('Die Partie gehört schon zu einer Runde ✓');
  const row = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(partyId).first();
  if (!row) return done('Diese Runde gibt es nicht mehr.');
  if (row.play_id) return done('Diese Runde ist schon als gespielt eingetragen.');
  const r = await env.DB.prepare('UPDATE parties SET play_id = ?1 WHERE id = ?2 AND play_id IS NULL').bind(playId, partyId).run();
  if (!r.meta || !r.meta.changes) return done('Diese Runde ist schon als gespielt eingetragen.');
  await env.DB.prepare('UPDATE plays SET game_id = ?1, game = ?2, guest = ?3, year = ?4 WHERE id = ?5').bind(row.game_id, row.game, row.guest || 0, row.year, playId).run();
  try { await syncParty(env, partyId, true); } catch (e) { console.log('party sync after link failed', e && e.message); }
  return done(`Mit der Runde **${row.game}** (${fmtDate(row.date)}) verknüpft ✓`);
}

async function button(i, env, ctx) {
  const [act, id] = String(i.data.custom_id).split(':');
  const w = who(i);
  let row = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(id).first();
  if (!row) return say('Diese Runde gibt es nicht mehr.');
  if (!row.discord_msg && i.message && i.channel_id && !(i.message.flags & 64)) await env.DB.prepare('UPDATE parties SET discord_channel = ?1, discord_msg = ?2 WHERE id = ?3').bind(i.channel_id, i.message.id, id).run();
  // Verwalten dürfen: der Ersteller (bei Runden aus Discord) und Personen mit der Serverrecht „Server verwalten“ oder Administrator
  // (bei Runden von der Webseite ist das die einzige Möglichkeit in Discord; dort verwaltet der Ersteller sie im Browser).
  const perms = BigInt((i.member && i.member.permissions) || '0');
  const isMod = (perms & 0x20n) !== 0n || (perms & 0x8n) !== 0n;
  const isHost = isMod || (await ownsRound(row, w.id));
  const isOwner = await ownsRound(row, w.id);
  const key = 'd' + w.id;
  if (act === 'join' || act === 'release') row = await expireReservations(env, row);
  if (act === 'join') {
    if (isOwner) return say('Du bist der Gastgeber und hast schon einen Platz.');
    // Frei gewordene Plätze (z. B. abgelaufene Reservierung) gehen zuerst an die Warteliste.
    if (waitOf(row).length) await promoteWaitlist(env, id, ctx);
    const rule = await getBooking(env);
    if (!canJoin(rule, row, (i.member && i.member.roles) || [])) return say(joinMembersOnly(rule));
    const r = await env.DB.prepare(`UPDATE parties SET attendees = json_set(attendees, '$.' || ?1, json(?2))
      WHERE id = ?3 AND play_id IS NULL AND (SELECT count(*) FROM json_each(parties.attendees) WHERE coalesce(json_extract(value, '$.out'), 0) = 0 AND key != ?1) + 1 < seats`)
      .bind(key, JSON.stringify({ name: w.name, at: new Date().toISOString() }), id).run();
    if (!r.meta.changes) {
      // Voll: auf die Warteliste setzen (rückt automatisch nach, sobald jemand absagt).
      const res = await addWait(env, id, { k: key, name: w.name, did: w.id });
      if (res.err === 'gone') return say('Diese Runde ist schon vorbei oder eingetragen.');
      if (res.err === 'already_in') return say('Du bist schon dabei.');
      if (res.err === 'wait_full') return say('Leider voll, und auch die Warteliste ist voll.');
      if (res.err) return say('Leider schon voll. Bitte nochmal versuchen.');
      if (ctx) ctx.waitUntil(syncParty(env, id, true).catch((e) => console.log('waitlist sync failed', e && e.message)));
      return say(res.already ? `Du stehst schon auf der Warteliste (Platz ${res.pos}).` : `🕒 Die Runde ist voll. Du stehst jetzt auf der Warteliste (Platz ${res.pos}). Wird ein Platz frei, rückst du automatisch nach und bekommst eine Direktnachricht. Mit „Absagen“ nimmst du dich wieder von der Liste.`);
    }
    await removeWait(env, id, key, w.id);
  } else if (act === 'leave') {
    if (isOwner) return say('Als Gastgeber kannst du nicht absagen, sondern die Runde über „Verwalten“ stornieren.');
    if (waitPos(row, key, w.id)) {
      await removeWait(env, id, key, w.id);
      if (ctx) ctx.waitUntil(syncParty(env, id, true).catch((e) => console.log('waitlist sync failed', e && e.message)));
      return say('Du stehst nicht mehr auf der Warteliste.');
    }
    await env.DB.prepare("UPDATE parties SET attendees = json_set(attendees, '$.' || ?1 || '.out', 1) WHERE id = ?2 AND json_type(attendees, '$.' || ?1) IS NOT NULL").bind(key, id).run();
    await promoteWaitlist(env, id, ctx);
  } else if (act === 'manage') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können die Runde verwalten.');
    if (row.play_id) return say('Die Runde ist schon als gespielt registriert.');
    return reply({ type: 4, data: { ...managePanel(row).data, flags: 64 } });
  } else if (act === 'log') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können die Runde als gespielt registrieren.');
    if (!hasStarted(row)) return say(`Das geht erst am Tag des vereinbarten Termins (${fmtDate(row.date)}).`);
    if (!row.play_id) {
      const att = Object.values(JSON.parse(row.attendees || '{}')).filter((a) => !a.out && !a.res).length + 1;
      const pid = newId();
      await env.DB.prepare("INSERT INTO plays(id, game_id, game, guest, year, date, players, winner, note, duration, first_play, created_at, logged_by, via, by_discord) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,NULL,0,?10,?11,'discord',?12)")
        .bind(pid, row.game_id, row.game, row.guest, row.year, row.date, att, '', 'Über Discord eingetragen', new Date().toISOString(), w.name, row.host_discord || w.id).run();
      await env.DB.prepare('UPDATE parties SET play_id = ?1 WHERE id = ?2 AND play_id IS NULL').bind(pid, id).run();
    }
    await syncParty(env, id, true);
    return done('Als gespielt registriert ✓');
  } else if (act === 'edit') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können die Runde bearbeiten.');
    if (row.play_id) return say('Die Runde ist schon als gespielt registriert.');
    return reply(editModal(row));
  } else if (act === 'cancel') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können die Runde stornieren.');
    return reply({ type: 7, data: { content: `**Wirklich stornieren?** ${row.game} (${fmtDate(row.date)}). Das löscht die Runde auch auf der Webseite.`, components: [{ type: 1, components: [
      { type: 2, style: 4, label: 'Ja, Runde stornieren', custom_id: 'cancelyes:' + id },
      { type: 2, style: 2, label: 'Zurück', custom_id: 'cancelno:' + id },
    ] }] } });
  } else if (act === 'release') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können Reservierungen freigeben.');
    await expireReservations(env, row, true);
    const moved = await promoteWaitlist(env, id, ctx);
    await syncParty(env, id, true);
    return done(`Reservierungen freigegeben ✓ ${moved.length ? `Von der Warteliste nachgerückt: ${moved.length}.` : 'Die Plätze sind jetzt für alle frei.'}`);
  } else if (act === 'cancelno') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können das entscheiden.');
    return reply(managePanel(row));
  } else if (act === 'cancelyes') {
    if (!isHost) return say('Nur der Ersteller oder Moderierende können die Runde stornieren.');
    await env.DB.prepare('DELETE FROM parties WHERE id = ?1').bind(id).run();
    // Im Hintergrund (Löschen, Direktnachrichten), damit die Antwort innerhalb von 3 Sekunden bleibt.
    const c = cancelPartyMessage(env, row, true).catch((e) => console.log('cancel failed', e && e.message));
    if (ctx) ctx.waitUntil(c); else await c;
    return done('Runde storniert ✓ Der Post wurde entfernt, Mitspielende bekommen eine Direktnachricht.');
  } else return say('Unbekannte Aktion.');
  const fresh = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(id).first();
  if (fresh && fresh.discord_thread && ctx) ctx.waitUntil(syncThread(env, fresh));
  if (ctx) ctx.waitUntil(refreshOverview(env).catch((e) => console.log('overview failed', e && e.message)));
  return reply({ type: 7, data: view(fresh, env) });
}

async function editSubmit(i, env) {
  const id = String(i.data.custom_id).split(':')[1];
  const w = who(i);
  const row = await env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(id).first();
  if (!row) return say('Diese Runde gibt es nicht mehr.');
  if (!(await ownsRound(row, w.id)) && !modOf(i)) return say('Nur der Ersteller oder Moderierende können die Runde bearbeiten.');
  if (row.play_id) return say('Die Runde ist schon als gespielt registriert.');
  const f = {};
  for (const r of i.data.components || []) for (const c of r.components || []) f[c.custom_id] = c.value;
  const game = str(f.spiel, 120); if (!game) return say('Das Spiel darf nicht leer sein.');
  const date = parseDate(f.datum); if (!date) return say('Datum nicht verstanden. Beispiele: 2026-11-17 oder 17.11.');
  const time = str(f.uhrzeit, 5); if (!/^\d{2}:\d{2}$/.test(time)) return say('Uhrzeit bitte als HH:MM, z. B. 18:00.');
  const sp = parseSeats(f.plaetze); if (!sp) return say('Plätze bitte als Zahl (z. B. 5) oder als mind.-max. (z. B. 3-5).');
  const seats = sp.seats, minP = sp.min;
  if (minP != null && !(minP >= 2 && minP <= seats)) return say('Mindestens: 2 bis zur Zahl der Plätze, z. B. 3-5.');
  const note = str(f.hinweis, 500);
  // Eigene Runde ohne Mitgliederrolle (Moderierende ausgenommen): neues Datum nur an Stammtisch-Tagen, Vorstellung bleibt Pflicht.
  if (!modOf(i) && !row.event_id) {
    const rule = await getBooking(env);
    if (!isMember(rule, (i.member && i.member.roles) || [])) {
      if (date !== row.date && (date < berlinToday() || !isStammtisch(date, rule))) return say(stammtischOnly(rule));
      if (!introOk(note)) return say(INTRO_HELP);
    }
  }
  const taken = Object.values(JSON.parse(row.attendees || '{}')).filter((a) => !a.out).length + 1;
  if (!(seats >= 2 && seats <= 30) || seats < taken) return say(`Plätze: 2 bis 30, mindestens ${taken} (so viele sind schon dabei).`);
  const same = game === row.game;
  await env.DB.prepare('UPDATE parties SET game = ?1, game_id = ?2, year = ?3, date = ?4, time = ?5, seats = ?6, note = ?7, min_players = ?8 WHERE id = ?9')
    .bind(game, same ? row.game_id : null, same ? row.year : null, date, time, seats, note, minP, id).run();
  // Mehr Plätze: Warteliste rückt nach.
  if (seats > row.seats) await promoteWaitlist(env, id);
  await syncParty(env, id, true);
  return done('Gespeichert ✓');
}

async function autocomplete(i, env, ctx) {
  const f = (i.data.options || []).find((o) => o.focused);
  const q = str(f && f.value, 80);
  let choices = [];
  if (q.length >= 2) {
    try {
      choices = (await bggSearch(env, ctx, q, { tries: 1 })).slice(0, 10).map((x) => {
        const label = (x.n + (x.y ? ` (${x.y})` : '') + (x.e ? ' – Erweiterung' : '')).slice(0, 100);
        return { name: label, value: `${x.id}|${x.n}|${x.y || ''}`.slice(0, 100) };
      });
    } catch { /* BGG nicht erreichbar: freie Eingabe bleibt möglich */ }
  }
  return reply({ type: 8, data: { choices } });
}

export async function handleInteraction(req, env, ctx) {
  const text = await req.text();
  if (!(await verifySignature(env.DISCORD_PUBLIC_KEY, req.headers.get('x-signature-ed25519'), req.headers.get('x-signature-timestamp'), text))) return new Response('bad signature', { status: 401 });
  const i = JSON.parse(text);
  if (i.type === 1) return reply({ type: 1 });
  // Ausnahme: Knöpfe „Mitmachen“/„Ablehnen“ an einer Kampagnen-Einladung per Direktnachricht (keine Server-/Kanalprüfung möglich).
  const dmInvite = !i.guild_id && i.type === 3 && /^camp[jd]:/.test(String((i.data && i.data.custom_id) || ''));
  if (env.DISCORD_GUILD_ID && i.guild_id !== env.DISCORD_GUILD_ID && !dmInvite) return say('Dieser Bot ist für diesen Server nicht freigeschaltet.');
  // Optional: nur ein Kanal. Buttons an alten Nachrichten gelten ebenfalls nur dort.
  const chans = botChannels(env);
  // Knöpfe in Threads (z. B. Kampagnen-Thread): der Thread gehört zum Kanal, wenn sein Elternkanal erlaubt ist.
  const parent = i.channel && i.channel.parent_id;
  if (chans.length && !dmInvite && !chans.includes(i.channel_id) && !chans.includes(parent)) {
    return i.type === 4 ? reply({ type: 8, data: { choices: [] } }) : say(`Bitte nutze den Bot nur in ${chans.map((c) => `<#${c}>`).join(', ')}.`);
  }
  try {
    await ensureCols(env);
    if (i.type === 4) return await autocomplete(i, env, ctx);
    // Anonym? Dann speichert und zeigt der Bot den Alias statt des Discord-Namens.
    // Wer die Namens-Frage noch nicht beantwortet hat, erscheint anonym und wird (höchstens einmal am Tag) gefragt.
    const uid = ((i.member && i.member.user) || i.user || {}).id;
    const cid0 = String((i.data && i.data.custom_id) || '');
    if (uid && i.type === 3 && cid0.startsWith('nmc:')) return await nameChoiceButton(i, env, ctx, String(uid), cid0 === 'nmc:anon');
    if (uid && i.type === 3 && cid0.startsWith('evjoin:')) return await eventJoinButton(env, cid0.slice(7), String(uid));
    if (uid) {
      const sel = () => env.DB.prepare('SELECT anon, alias, name_set, name_asked FROM members WHERE discord_id = ?1').bind(String(uid)).first();
      let a = await sel();
      if (anonDefault(env) && (!a || (!a.anon && !a.name_set))) {
        const d = await defaultAnon(env, uid, who({ ...i, _pub: null }).name, JSON.stringify((i.member && i.member.roles) || []));
        if (d) { syncTouched(env, ctx, d.touched); a = await sel(); }
      }
      if (a && a.anon && a.alias) i._pub = a.alias;
      if (a && anonDefault(env) && !a.name_set && Date.now() - (a.name_asked || 0) > 864e5 && i.token && env.DISCORD_APP_ID) {
        await env.DB.prepare('UPDATE members SET name_asked = ?1 WHERE discord_id = ?2').bind(Date.now(), String(uid)).run();
        ctx.waitUntil(askName(env, i, a.alias).catch((e) => console.log('name question failed', e && e.message)));
      }
    }
    if (i.type === 2) return i.data.name === 'party' ? await cmdParty(i, env, ctx) : i.data.name === 'log' ? await cmdLog(i, env) : i.data.name === 'code' ? await cmdCode(i, env) : i.data.name === 'runden' ? reply({ type: 4, data: { ...(await overviewMessage(env)), flags: 64 } }) : say('Unbekannter Befehl.');
    const cid = String((i.data && i.data.custom_id) || '');
    if (i.type === 3) return cid.startsWith('plink:') ? await playLinkButton(i, env) : cid.startsWith('bring') ? await bringButton(i, env, ctx) : cid.startsWith('camp') ? await campaignButton(i, env, ctx) : cid.startsWith('want') ? await wantedButton(i, env, ctx) : cid.startsWith('vote:') ? await votePollButton(i, env, ctx) : cid.startsWith('voteadd') ? await voteAddButton(i, env, ctx) : await button(i, env, ctx);
    if (i.type === 5) return cid === 'voteadd' ? await voteAddSubmit(i, env, ctx) : cid.startsWith('bring') ? await bringSubmit(i, env, ctx) : cid.startsWith('camp') ? await campaignSubmit(i, env, ctx) : cid.startsWith('want') ? await wantedSubmit(i, env, ctx) : await editSubmit(i, env);
  } catch (e) { console.log('discord error', e && e.message); return say('Da ist etwas schiefgelaufen. Bitte nochmal versuchen.'); }
  return say('Nicht unterstützt.');
}

// ---------- Namens-Frage (siehe anon.js) ----------
const NAME_ROW = [{ type: 1, components: [
  { type: 2, style: 1, label: 'Discord-Namen zeigen', custom_id: 'nmc:show' },
  { type: 2, style: 2, label: 'Anonym erscheinen', custom_id: 'nmc:anon' },
] }];
export const nameQuestion = (alias) => `**Wie sollen andere dich sehen?** Auf der Webseite und in den Posts des Bots (Runden, Partien, Abstimmungen, Spielesuche, Kampagnen) steht dein Name. Bis du dich entscheidest, erscheinst du anonym als „${alias}“. Du kannst das später auf der Webseite unter „Anonym erscheinen“ ändern. Wo der Bot dich direkt erwähnt (@), zeigt Discord weiter dein Konto.`;
// Als eigene, nur für die Person sichtbare Nachricht nach der eigentlichen Antwort (Follow-up über den Interaktions-Token).
async function askName(env, i, alias) {
  await new Promise((r) => setTimeout(r, 1200));
  const res = await fetch(`${api(env)}/webhooks/${env.DISCORD_APP_ID}/${i.token}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: nameQuestion(alias), flags: 64, components: NAME_ROW, allowed_mentions: { parse: [] } }) });
  if (!res.ok) console.log('name question', res.status);
}
function syncTouched(env, ctx, ids) {
  if (!discordOn(env) || !ids || !ids.length) return;
  ctx.waitUntil((async () => { for (const id of ids.slice(0, 15)) await syncParty(env, id).catch(() => {}); await syncVotePoll(env).catch(() => {}); })());
}
async function nameChoiceButton(i, env, ctx, uid, anon) {
  if (!(await env.DB.prepare('SELECT 1 FROM members WHERE discord_id = ?1').bind(uid).first())) await defaultAnon(env, uid, who({ ...i, _pub: null }).name, JSON.stringify((i.member && i.member.roles) || []));
  const r = await setAnon(env, uid, anon);
  if (!r) return say('Da ist etwas schiefgelaufen. Bitte nochmal versuchen.');
  syncTouched(env, ctx, r.touched);
  const content = anon ? `Alles klar: Du erscheinst als „${r.alias}“. Ändern kannst du das auf der Webseite unter „Anonym erscheinen“.`
    : `Alles klar: Andere sehen deinen Discord-Namen „${r.name}“. Ändern kannst du das auf der Webseite unter „Anonym erscheinen“.`;
  return reply({ type: 7, data: { content, components: [], allowed_mentions: { parse: [] } } });
}

const GAME = { type: 3, name: 'spiel', description: 'Spielname (Vorschläge von BoardGameGeek)', required: true, autocomplete: true };
export const COMMANDS = [
  { name: 'code', description: 'Persönlichen Code für die Webseite abholen (nur für dich sichtbar)' },
  { name: 'runden', description: 'Übersicht der offenen Spielrunden und freien Plätze (nur für dich sichtbar)' },
  { name: 'party', description: 'Spielrunde anlegen und Mitspielende suchen', options: [
    GAME,
    { type: 3, name: 'datum', description: 'Standard: nächster Stammtisch. Format 2026-11-17, 17.11., heute, morgen' },
    { type: 3, name: 'uhrzeit', description: 'HH:MM, Standard 18:00' },
    { type: 4, name: 'plaetze', description: 'Plätze inkl. dir, Standard 4', min_value: 2, max_value: 30 },
    { type: 4, name: 'mindestens', description: 'So viele (inkl. dir) müssen dabei sein, damit die Runde stattfindet', min_value: 2, max_value: 30 },
    { type: 3, name: 'hinweis', description: 'Zusatzinfo. Ohne Mitgliederrolle Pflicht: stell dich kurz vor', max_length: 500 },
  ] },
  { name: 'log', description: 'Eine gespielte Partie eintragen', options: [
    GAME,
    { type: 4, name: 'spieler', description: 'Anzahl Spielende', required: true, min_value: 1, max_value: 99 },
    { type: 3, name: 'datum', description: 'Standard: heute' },
    { type: 3, name: 'sieger', description: 'Wer hat gewonnen?' },
    { type: 4, name: 'dauer', description: 'Dauer in Minuten', min_value: 1, max_value: 1440 },
    { type: 3, name: 'hinweis', description: 'Notiz' },
  ] },
];

export async function registerCommands(env) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_APP_ID) throw Object.assign(new Error('no_discord'), { code: 'no_discord' });
  const base = `https://discord.com/api/v10/applications/${env.DISCORD_APP_ID}`;
  const url = env.DISCORD_GUILD_ID ? `${base}/guilds/${env.DISCORD_GUILD_ID}/commands` : `${base}/commands`;
  const res = await fetch(url, { method: 'PUT', headers: { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN, 'content-type': 'application/json' }, body: JSON.stringify(COMMANDS) });
  if (!res.ok) throw Object.assign(new Error('discord ' + res.status + ' ' + (await res.text()).slice(0, 200)), { code: 'discord_' + res.status });
  return (await res.json()).length;
}

// ---- Nachrichten über die REST-API (Webseite -> Kanal, Aktualisierungen) ----
const api = (env) => env.DISCORD_API_BASE || 'https://discord.com/api/v10';
export async function discord(env, method, path, body) {
  const res = await fetch(api(env) + path, { method, headers: { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error('discord ' + res.status + ' ' + (await res.text()).slice(0, 160));
  // 204 (z. B. Thread-Mitglied hinzufügen/entfernen) hat keinen Inhalt.
  const t = res.status === 204 ? '' : await res.text();
  return t ? JSON.parse(t) : {};
}
// DISCORD_CHANNEL_ID: eine oder mehrere Kanal-IDs, durch Komma getrennt. Der erste Kanal ist das Ziel für Runden von der Webseite.
export const channelIds = (env) => String(env.DISCORD_CHANNEL_ID || '').split(',').map((x) => x.trim()).filter(Boolean);
// DISCORD_WANTED_CHANNEL_ID: eigener Kanal für „Hat jemand …?“ (leer = erster DISCORD_CHANNEL_ID).
export const wantedChannel = (env) => String(env.DISCORD_WANTED_CHANNEL_ID || '').trim() || channelIds(env)[0];
// DISCORD_CAMPAIGN_CHANNEL_ID: Kanal für Kampagnen (leer = erster DISCORD_CHANNEL_ID). Daran hängen die privaten Kampagnen-Threads.
export const campaignChannel = (env) => String(env.DISCORD_CAMPAIGN_CHANNEL_ID || '').trim() || channelIds(env)[0];
// Alle Kanäle, in denen der Bot reagiert: Runden-Kanäle plus Such- und Kampagnen-Kanal.
export const botChannels = (env) => { const c = channelIds(env).slice(); for (const x of [env.DISCORD_WANTED_CHANNEL_ID, env.DISCORD_CAMPAIGN_CHANNEL_ID]) { const w = String(x || '').trim(); if (w && !c.includes(w)) c.push(w); } return c; };
export const discordOn = (env) => !!(env.DISCORD_BOT_TOKEN && channelIds(env).length);

// Spalten für die Verknüpfung mit der Discord-Nachricht (einmal pro Worker-Instanz prüfen).
let colsOk = false;
export async function ensureCols(env) {
  if (colsOk) return;
  const { results } = await env.DB.prepare("SELECT name FROM pragma_table_info('parties')").all();
  const have = new Set(results.map((r) => r.name));
  if (!have.has('discord_channel')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN discord_channel TEXT').run();
  if (!have.has('discord_msg')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN discord_msg TEXT').run();
  if (!have.has('host_discord')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN host_discord TEXT').run();
  if (!have.has('event_id')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN event_id TEXT').run();
  if (!have.has('event_name')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN event_name TEXT').run();
  if (!have.has('bring_id')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN bring_id TEXT').run();
  // Discord-Thread zur Runde: ID und Stand (JSON {m: Mitglieder-IDs, n: Name, a: archiviert}).
  if (!have.has('discord_thread')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN discord_thread TEXT').run();
  if (!have.has('thread_state')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN thread_state TEXT').run();
  // Mindestzahl (inkl. Gastgeber) und das Datum, für das schon am Vortag erinnert wurde.
  if (!have.has('min_players')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN min_players INTEGER').run();
  if (!have.has('min_warn')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN min_warn TEXT').run();
  // Warteliste für volle Runden: JSON [{k, name, did?, at}] (siehe waitlist.js).
  if (!have.has('waitlist')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN waitlist TEXT').run();
  // Gastgeber kann das Spiel erklären (Mitspieler: Feld teach im attendees-JSON).
  if (!have.has('host_teach')) await env.DB.prepare('ALTER TABLE parties ADD COLUMN host_teach INTEGER').run();
  // Spiele, die Mitglieder selbst besitzen (Besitzer = Discord-Name, mit Zustimmung), und Anfragen „Bitte mitbringen“.
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS member_games (id TEXT PRIMARY KEY, discord_id TEXT NOT NULL, game_id INTEGER, game TEXT NOT NULL, year INTEGER, note TEXT NOT NULL DEFAULT \'\', data TEXT, consent_at TEXT NOT NULL, created_at TEXT NOT NULL)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS member_games_owner ON member_games(discord_id)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS bring_requests (id TEXT PRIMARY KEY, mgame_id TEXT NOT NULL, owner_discord TEXT NOT NULL, owner_name TEXT NOT NULL, req_discord TEXT NOT NULL, req_name TEXT NOT NULL, game TEXT NOT NULL, game_id INTEGER, year INTEGER, seats INTEGER, dates TEXT NOT NULL, note TEXT NOT NULL DEFAULT \'\', status TEXT NOT NULL DEFAULT \'open\', chosen_date TEXT, party_id TEXT, answer TEXT, discord_channel TEXT, discord_msg TEXT, created_at TEXT NOT NULL)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, valid_until TEXT NOT NULL, date_from TEXT NOT NULL, date_to TEXT NOT NULL, created_at TEXT NOT NULL)').run();
  const pc = new Set((await env.DB.prepare("SELECT name FROM pragma_table_info('plays')").all()).results.map((r) => r.name));
  for (const c of ['logged_by', 'via', 'by_discord', 'names']) if (!pc.has(c)) await env.DB.prepare(`ALTER TABLE plays ADD COLUMN ${c} TEXT`).run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS members (discord_id TEXT PRIMARY KEY, name TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, blocked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0)').run();
  // Discord-Rollen (JSON) für die Mitgliederregel beim Runden-Anbieten.
  const mc = new Set((await env.DB.prepare("SELECT name FROM pragma_table_info('members')").all()).results.map((r) => r.name));
  if (!mc.has('roles')) await env.DB.prepare('ALTER TABLE members ADD COLUMN roles TEXT').run();
  if (!mc.has('bgg_user')) await env.DB.prepare('ALTER TABLE members ADD COLUMN bgg_user TEXT').run();
  // Anonym erscheinen (siehe anon.js): anon = 1 schaltet es ein, alias ist der fest ausgeloste, eindeutige Name.
  if (!mc.has('anon')) await env.DB.prepare('ALTER TABLE members ADD COLUMN anon INTEGER NOT NULL DEFAULT 0').run();
  if (!mc.has('alias')) await env.DB.prepare('ALTER TABLE members ADD COLUMN alias TEXT').run();
  await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS members_alias ON members(alias)').run();
  // Namens-Frage (siehe anon.js): name_set = Zeitpunkt der Antwort (NULL = noch nicht gefragt/geantwortet, dann anonym),
  // name_asked = wann der Bot zuletzt nachgefragt hat (ms).
  if (!mc.has('name_set')) await env.DB.prepare('ALTER TABLE members ADD COLUMN name_set TEXT').run();
  if (!mc.has('name_asked')) await env.DB.prepare('ALTER TABLE members ADD COLUMN name_asked INTEGER').run();
  // Herkunft der Mitgliederspiele ('bgg' = aus der BGG-Sammlung importiert; nur diese entfernt ein Abgleich automatisch).
  const gc = new Set((await env.DB.prepare("SELECT name FROM pragma_table_info('member_games')").all()).results.map((r) => r.name));
  if (!gc.has('src')) {
    await env.DB.prepare('ALTER TABLE member_games ADD COLUMN src TEXT').run();
    // Bisherige Importe erkennen: mehrere Spiele derselben Person mit identischem Zeitstempel stammen aus einem BGG-Import.
    await env.DB.prepare("UPDATE member_games SET src = 'bgg' WHERE (discord_id, created_at) IN (SELECT discord_id, created_at FROM member_games GROUP BY discord_id, created_at HAVING COUNT(*) > 1)").run();
  }
  // Mehrere Besitzer desselben Spiels: alle werden gefragt (owners = JSON [{id, name, mg}]), wer zuerst annimmt, bringt es mit.
  const bc = new Set((await env.DB.prepare("SELECT name FROM pragma_table_info('bring_requests')").all()).results.map((r) => r.name));
  if (!bc.has('owners')) await env.DB.prepare('ALTER TABLE bring_requests ADD COLUMN owners TEXT').run();
  if (!bc.has('declined')) await env.DB.prepare('ALTER TABLE bring_requests ADD COLUMN declined TEXT').run();
  colsOk = true;
}

const getParty = (env, id) => env.DB.prepare('SELECT * FROM parties WHERE id = ?1').bind(id).first();

// Schutz vor Spam über die Webseite: globale Obergrenzen für Nachrichten des Bots (Tabelle `rate`).
// Neue Runden: max. 5 pro Stunde und 15 pro Tag. Aktualisierungen: max. 60 pro Stunde. Darüber schweigt der Bot,
// die Webseite funktioniert unverändert weiter.
async function budget(env, name, max, windowSec) {
  const k = 'dc:' + name + ':' + Math.floor(Date.now() / 1000 / windowSec);
  const row = await env.DB.prepare('INSERT INTO rate(k, n, ts) VALUES(?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n').bind(k, Date.now()).first();
  return row.n <= max;
}
export async function announceParty(env, id, channelId, fromWeb = false, ctx = null) {
  if (fromWeb && !((await budget(env, 'new-h', 5, 3600)) && (await budget(env, 'new-d', 15, 86400)))) { console.log('discord: announce limit reached, skipped'); return null; }
  channelId = channelId || channelIds(env)[0];
  const row = await getParty(env, id); if (!row) return null;
  if (row.game_id) { try { await Promise.race([warmCover(env, row.game_id), new Promise((r) => setTimeout(r, 4000))]); } catch { /* ohne Vorwärmen */ } }
  const msg = await discord(env, 'POST', `/channels/${channelId}/messages`, { content: headline(row), ...view(row, env) });
  await env.DB.prepare('UPDATE parties SET discord_channel = ?1, discord_msg = ?2 WHERE id = ?3').bind(channelId, msg.id, id).run();
  // Aus einem Discord-Befehl im Hintergrund, damit die Antwort innerhalb von 3 Sekunden bleibt.
  const th = openPartyThread(env, row, channelId, msg.id).then(() => refreshOverview(env, channelId === channelIds(env)[0])).catch((e) => console.log('overview failed', e && e.message));
  if (ctx) ctx.waitUntil(th); else await th;
  return msg.id;
}

// ---------- Thread pro Runde ----------
// Öffentlicher Thread am Runden-Post: Ersteller und alle Mitspielenden (mit Discord) werden hinzugefügt, wer austritt, wird entfernt.
// Nach dem Spieltag (nächtlich) oder bei Absage wird er archiviert und gesperrt. Braucht die Bot-Rechte
// „Öffentliche Threads erstellen“, „Nachrichten in Threads senden“ und „Threads verwalten“. Fehler hier stören die Runde nie.
// Name: „Dienstag - Spiel“, wenn die Runde in weniger als einer Woche ist (heute bis +6 Tage), sonst „24.11. - Spiel“.
// Wird nächtlich angepasst, sobald der Tag näher rückt.
const WD_LONG = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
export function threadName(row, today = berlinToday()) {
  const days = Math.round((Date.parse(row.date + 'T12:00:00Z') - Date.parse(today + 'T12:00:00Z')) / 864e5);
  const [, m, d] = row.date.split('-');
  const day = days >= 0 && days < 7 ? WD_LONG[new Date(row.date + 'T12:00:00Z').getUTCDay()] : `${d}.${m}.`;
  return `${day} - ${row.game}`.slice(0, 100);
}
const tState = (row) => { try { return JSON.parse(row.thread_state || '{}') || {}; } catch { return {}; } };
export function partyDiscordIds(row) {
  const ids = new Set(row.host_discord ? [row.host_discord] : []);
  let att = {}; try { att = JSON.parse(row.attendees || '{}'); } catch { /* leer */ }
  for (const [k, a] of Object.entries(att)) { if (a && a.out) continue; const id = (a && a.did) || (k.startsWith('d') && /^d\d+$/.test(k) ? k.slice(1) : null); if (id) ids.add(String(id)); }
  return [...ids];
}
export async function openPartyThread(env, row, channelId, msgId) {
  if (!env.DISCORD_BOT_TOKEN || !channelId || !msgId) return;
  try {
    const name = threadName(row);
    const th = await discord(env, 'POST', `/channels/${channelId}/messages/${msgId}/threads`, { name, auto_archive_duration: 10080 });
    const mi = minInfo(row), st0 = JSON.stringify({ m: [], n: name, ...(mi && mi.ok ? { k: 1 } : {}) });
    await env.DB.prepare('UPDATE parties SET discord_thread = ?1, thread_state = ?2 WHERE id = ?3').bind(th.id, st0, row.id).run();
    await discord(env, 'POST', `/channels/${th.id}/messages`, { content: `Absprachen zur Runde hier: wer bringt was mit, kleine Änderungen, Fragen. Alle, die dabei sind, werden automatisch hinzugefügt.${mi ? `\nDie Runde findet statt, sobald mindestens ${mi.min} dabei sind (inkl. Gastgeber). Ich sage hier Bescheid.` : ''}`, allowed_mentions: { parse: [] } });
    await syncThread(env, { ...row, discord_thread: th.id, thread_state: st0 });
  } catch (e) { console.log('party thread failed', e && e.message); }
}
// Mitglieder und Name des Threads an die Runde angleichen (nur Änderungen werden an Discord geschickt).
export async function syncThread(env, row) {
  if (!row || !row.discord_thread || !env.DISCORD_BOT_TOKEN) return;
  const st = tState(row); if (st.a) return;
  const want = partyDiscordIds(row), have = new Set(st.m || []);
  const add = want.filter((x) => !have.has(x)), rem = [...have].filter((x) => !want.includes(x));
  const name = threadName(row), t = row.discord_thread;
  try {
    if (name !== st.n) { await discord(env, 'PATCH', `/channels/${t}`, { name }); st.n = name; }
    for (const id of add.slice(0, 30)) { await discord(env, 'PUT', `/channels/${t}/thread-members/${id}`); have.add(id); }
    for (const id of rem.slice(0, 30)) { await discord(env, 'DELETE', `/channels/${t}/thread-members/${id}`); have.delete(id); }
    // Mindestzahl: im Thread Bescheid sagen, sobald sie erreicht ist oder durch eine Absage wieder unterschritten wird.
    const mi = minInfo(row), was = !!st.k;
    if (mi && mi.ok !== was && !row.play_id && row.date >= berlinToday()) {
      const txt = mi.ok ? `✅ **Mindestzahl erreicht:** ${mi.have} von mindestens ${mi.min} sind dabei – die Runde findet statt!`
        : `⚠️ **Wieder unter der Mindestzahl:** nur noch ${mi.have} von mindestens ${mi.min} dabei, es ${mi.missing === 1 ? 'fehlt 1' : `fehlen ${mi.missing}`}.`;
      await discord(env, 'POST', `/channels/${t}/messages`, { content: txt, allowed_mentions: { parse: [] } });
    }
    if (mi && mi.ok) st.k = 1; else delete st.k;
  } catch (e) { console.log('party thread sync failed', e && e.message); }
  st.m = [...have];
  await env.DB.prepare('UPDATE parties SET thread_state = ?1 WHERE id = ?2').bind(JSON.stringify(st), row.id).run();
}
// Thread schließen: optional mit Abschlussnachricht, dann archivieren und sperren.
export async function closeThread(env, row, text) {
  if (!row || !row.discord_thread || !env.DISCORD_BOT_TOKEN) return;
  const st = tState(row); if (st.a) return;
  try {
    if (text) await discord(env, 'POST', `/channels/${row.discord_thread}/messages`, { content: text, allowed_mentions: { parse: [] } });
    await discord(env, 'PATCH', `/channels/${row.discord_thread}`, { archived: true, locked: true });
  } catch (e) { console.log('party thread close failed', e && e.message); }
  st.a = 1;
  try { await env.DB.prepare('UPDATE parties SET thread_state = ?1 WHERE id = ?2').bind(JSON.stringify(st), row.id).run(); } catch { /* Runde schon gelöscht */ }
}
// Nächtlich: Threads von Runden, deren Spieltag vorbei ist, archivieren (höchstens 40 pro Lauf).
// Nächtlich: Namen offener Threads anpassen (Datum → Wochentag, sobald die Runde weniger als eine Woche entfernt ist).
export async function renameThreads(env) {
  const { results } = await env.DB.prepare("SELECT * FROM parties WHERE discord_thread IS NOT NULL AND date >= ?1 AND coalesce(json_extract(thread_state, '$.a'), 0) = 0 ORDER BY date LIMIT 40").bind(berlinToday()).all();
  let n = 0;
  for (const r of results) if (tState(r).n !== threadName(r)) { await syncThread(env, r); n++; }
  return n;
}
export async function archiveOldThreads(env) {
  const { results } = await env.DB.prepare("SELECT * FROM parties WHERE discord_thread IS NOT NULL AND date < ?1 AND coalesce(json_extract(thread_state, '$.a'), 0) = 0 LIMIT 40").bind(berlinToday()).all();
  for (const r of results) await closeThread(env, r, null);
  return results.length;
}
export async function syncParty(env, id, internal = false) {
  if (!internal && !(await budget(env, 'upd-h', 60, 3600))) { console.log('discord: update limit reached, skipped'); return; }
  const row = await getParty(env, id);
  if (!row || !row.discord_msg) return;
  await discord(env, 'PATCH', `/channels/${row.discord_channel}/messages/${row.discord_msg}`, { content: headline(row), ...view(row, env) });
  await syncThread(env, row);
  await refreshOverview(env).catch((e) => console.log('overview failed', e && e.message));
}
// Absage: Runden-Post und Thread löschen (kein „storniert“-Rest im Kanal), Mitspielende per Direktnachricht informieren.
// Eigene Nachrichten darf der Bot ohne Zusatzrecht löschen; den Thread löschen braucht „Threads verwalten“ (wie schon fürs Archivieren).
export async function cancelPartyMessage(env, row, internal = false) {
  if (!row || !env.DISCORD_BOT_TOKEN) return;
  if (!row.discord_msg) { await refreshOverview(env).catch(() => {}); return; }
  if (!internal && !(await budget(env, 'upd-h', 60, 3600))) { console.log('discord: update limit reached, skipped'); return; }
  if (row.discord_thread) { try { await discord(env, 'DELETE', `/channels/${row.discord_thread}`); } catch (e) { console.log('party thread delete failed', e && e.message); } }
  try { await discord(env, 'DELETE', `/channels/${row.discord_channel}/messages/${row.discord_msg}`); }
  catch (e) {
    // Fallback (z. B. Nachricht nicht mehr löschbar): wie früher als storniert markieren.
    console.log('party message delete failed', e && e.message);
    try { await discord(env, 'PATCH', `/channels/${row.discord_channel}/messages/${row.discord_msg}`, { content: `~~${row.game}~~ – die Runde von **${row.host}** wurde storniert.`, embeds: [], components: [] }); } catch { /* egal */ }
  }
  await notifyCancel(env, row);
  await refreshOverview(env).catch((e) => console.log('overview failed', e && e.message));
}
// Direktnachricht an alle Mitspielenden mit Discord (ohne Gastgeber). Fehler (DMs gesperrt) werden ignoriert.
async function notifyCancel(env, row) {
  const wl = waitOf(row).map((e) => e.did || (/^d\d{5,}$/.test(e.k) ? e.k.slice(1) : null)).filter(Boolean);
  const ids = [...new Set([...partyDiscordIds(row), ...wl])].filter((x) => x !== String(row.host_discord || '')).slice(0, 30);
  const text = `❌ Die Runde **${row.game}** am ${wdName(row.date)}, ${fmtDate(row.date)}${row.time ? ` um ${row.time} Uhr` : ''} von **${row.host}** wurde abgesagt.`;
  for (const id of ids) {
    try { const dm = await discord(env, 'POST', '/users/@me/channels', { recipient_id: id }); await discord(env, 'POST', `/channels/${dm.id}/messages`, { content: text, allowed_mentions: { parse: [] } }); }
    catch (e) { console.log('cancel dm failed', e && e.message); }
  }
}

// ---------- Mindestzahl: Erinnerung am Vortag ----------
// Alle 20 Minuten, ab 12 Uhr am Vortag (Berlin): Runden, die die Mindestzahl noch nicht erreicht haben, bekommen einmal einen
// Hinweis im Thread (an alle, die dabei sind), der Gastgeber zusätzlich eine Direktnachricht. Die Runde wird nicht automatisch
// abgesagt: der Gastgeber entscheidet (mit weniger spielen, verschieben oder stornieren). min_warn = Datum, für das erinnert wurde.
export async function warnMinPlayers(env, now = new Date()) {
  const b = berlin(now); if (b.hour < 12) return 0;
  const tomorrow = addDays(b.date, 1);
  const { results } = await env.DB.prepare("SELECT * FROM parties WHERE min_players IS NOT NULL AND date = ?1 AND play_id IS NULL AND coalesce(min_warn, '') != date LIMIT 40").bind(tomorrow).all();
  let n = 0;
  for (const r of results) {
    await env.DB.prepare('UPDATE parties SET min_warn = ?1 WHERE id = ?2').bind(r.date, r.id).run();
    const mi = minInfo(r); if (!mi || mi.ok || !env.DISCORD_BOT_TOKEN) continue;
    n++;
    const when = `morgen (${wdName(r.date)}, ${fmtDate(r.date)}${r.time ? `, ${r.time} Uhr` : ''})`;
    const miss = mi.missing === 1 ? 'fehlt noch 1 Person' : `fehlen noch ${mi.missing} Personen`;
    if (r.discord_thread && !tState(r).a) {
      try { await discord(env, 'POST', `/channels/${r.discord_thread}/messages`, { content: `⏳ Die Runde ist ${when}: ${mi.have} von mindestens ${mi.min} sind dabei, es ${miss}. Kennt ihr noch jemanden? Weitersagen hilft!`, allowed_mentions: { parse: [] } }); }
      catch (e) { console.log('min warn thread failed', e && e.message); }
    }
    if (r.host_discord) {
      try {
        const dm = await discord(env, 'POST', '/users/@me/channels', { recipient_id: r.host_discord });
        await discord(env, 'POST', `/channels/${dm.id}/messages`, { content: `⏳ Deine Runde **${r.game}** ist ${when}, es ${miss} bis zur Mindestzahl (${mi.have}/${mi.min}). Du kannst sie trotzdem spielen, die Mindestzahl über „Verwalten“ → „Bearbeiten“ ändern, verschieben oder stornieren.`, allowed_mentions: { parse: [] } });
      } catch (e) { console.log('min warn dm failed', e && e.message); }
    }
  }
  return n;
}

// ---------- Übersicht offener Runden ----------
// Eine Nachricht des Bots im Runden-Kanal (erster DISCORD_CHANNEL_ID), die sich selbst aktualisiert. Bei jeder neuen Runde
// wird sie gelöscht und neu gepostet, damit sie unten bleibt. Gespeichert in config 'dc_overview' = {ch, msg, h}.
// Kein Anheften: das erzeugt eine zusätzliche Systemnachricht im Kanal.
export function seatInfo(r, now = new Date().toISOString()) {
  let att = {}; try { att = JSON.parse(r.attendees || '{}'); } catch { /* leer */ }
  const taken = Object.values(att).filter((a) => a && !a.out && !resExpired(a, now)).length + 1;
  return { taken, free: Math.max(0, r.seats - taken) };
}
const msgLink = (env, r) => (r.discord_msg && env.DISCORD_GUILD_ID ? `https://discord.com/channels/${env.DISCORD_GUILD_ID}/${r.discord_channel}/${r.discord_msg}` : '');
export async function overviewMessage(env) {
  const { results } = await env.DB.prepare('SELECT * FROM parties WHERE date >= ?1 AND play_id IS NULL ORDER BY date, time LIMIT 60').bind(berlinToday()).all();
  const lines = [];
  let day = '';
  for (const r of results) {
    if (r.date !== day) { day = r.date; lines.push(`\n**📅 ${wdName(r.date)}, ${fmtDate(r.date)}**`); }
    const { taken, free } = seatInfo(r), l = msgLink(env, r);
    const game = r.game.replace(/[[\]*_~`|]/g, '');
    const mi = minInfo(r), mt = mi ? (mi.ok ? ' · ✅ steht' : ` · ⏳ mind. ${mi.min}, ${mi.missing === 1 ? 'fehlt 1' : `fehlen ${mi.missing}`}`) : '';
    lines.push(`${r.time ? r.time + ' · ' : ''}${l ? `[${game}](${l})` : `**${game}**`} · 👑 ${r.host.replace(/[*_~`|]/g, '')} · ${taken}/${r.seats} dabei · ${free ? `**noch ${free} frei**` : '🔒 voll'}${mt}${waitOf(r).length ? ` · 🕒 ${waitOf(r).length} auf Warteliste` : ''}`);
  }
  let desc = '';
  for (const x of lines) { if ((desc + '\n' + x).length > 3700) { desc += '\n… weitere auf der Webseite'; break; } desc += (desc ? '\n' : '') + x; }
  if (!results.length) desc = 'Gerade ist keine Runde geplant. Leg eine an: `/party` oder auf der Webseite.';
  const free = results.reduce((n, r) => n + seatInfo(r).free, 0);
  let wanted = 0;
  try { wanted = (await env.DB.prepare("SELECT count(*) AS n FROM wanted WHERE status = 'open' AND expires_at >= ?1").bind(berlinToday()).first()).n; } catch { /* Tabelle fehlt noch */ }
  const wc = wantedChannel(env);
  if (wanted) desc += `\n\n🔎 ${wanted} offene Spielesuche${wanted === 1 ? '' : 'n'}${wc && wc !== channelIds(env)[0] ? ` in <#${wc}>` : ''}`;
  let camps = 0;
  try { camps = await openCampaignCount(env); } catch { /* Tabelle fehlt noch */ }
  const cc = campaignChannel(env);
  if (camps) desc += `${wanted ? '\n' : '\n\n'}🗺️ ${camps} Kampagne${camps === 1 ? '' : 'n'} ${camps === 1 ? 'sucht' : 'suchen'} Mitspielende${cc && cc !== channelIds(env)[0] ? ` in <#${cc}>` : ''}`;
  const embed = { title: '📋 Offene Runden', description: desc.trim(), color: 0xe8a33d, footer: { text: `${results.length} Runde${results.length === 1 ? '' : 'n'} · ${free} freie Plätze · Neue Runde: /party` } };
  const web = env.PUBLIC_URL ? env.PUBLIC_URL.replace(/\/$/, '') + '/#partys' : '';
  const components = web ? [{ type: 1, components: [{ type: 2, style: 5, label: 'Auf der Webseite ansehen', url: web }] }] : [];
  return { content: '', embeds: [embed], components, allowed_mentions: { parse: [] } };
}
async function getOv(env) { const r = await env.DB.prepare("SELECT value FROM config WHERE key = 'dc_overview'").first(); try { return r ? JSON.parse(r.value) : {}; } catch { return {}; } }
const setOv = (env, v) => env.DB.prepare("INSERT INTO config(key, value) VALUES('dc_overview', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(v)).run();
// bump = neu unten posten (nach einer neuen Runde). Sonst nur bearbeiten, wenn sich der Inhalt geändert hat.
export async function refreshOverview(env, bump = false) {
  const ch = channelIds(env)[0];
  if (!env.DISCORD_BOT_TOKEN || !ch) return;
  const body = await overviewMessage(env), h = JSON.stringify(body);
  const ov = await getOv(env), same = ov.ch === ch && ov.msg;
  if (same && !bump) {
    if (ov.h === h) return;
    try { await discord(env, 'PATCH', `/channels/${ch}/messages/${ov.msg}`, body); await setOv(env, { ch, msg: ov.msg, h }); return; }
    catch (e) { if (!/discord 404/.test(e.message)) throw e; } // gelöscht: neu posten
  }
  const msg = await discord(env, 'POST', `/channels/${ch}/messages`, body);
  await setOv(env, { ch, msg: msg.id, h });
  if (ov.msg && ov.msg !== msg.id) { try { await discord(env, 'DELETE', `/channels/${ov.ch}/messages/${ov.msg}`); } catch { /* schon weg */ } }
}
// Nächtlich: alte „storniert“-Reste und doppelte Übersichten des Bots aus den letzten 100 Nachrichten entfernen.
export async function tidyChannel(env) {
  const ch = channelIds(env)[0];
  if (!env.DISCORD_BOT_TOKEN || !ch || !env.DISCORD_APP_ID) return 0;
  const ov = await getOv(env);
  const list = await discord(env, 'GET', `/channels/${ch}/messages?limit=100`);
  let n = 0;
  for (const m of Array.isArray(list) ? list : []) {
    if (!m.author || m.author.id !== env.DISCORD_APP_ID || m.id === ov.msg) continue;
    const old = /wurde storniert\.$/.test(m.content || '') && !(m.embeds || []).length;
    const dup = (m.embeds || []).some((e) => e.title === '📋 Offene Runden');
    if (old || dup) { try { await discord(env, 'DELETE', `/channels/${ch}/messages/${m.id}`); n++; } catch (e) { console.log('tidy delete failed', e && e.message); } }
  }
  return n;
}

// Prüft (höchstens alle 10 Minuten pro Person), ob jemand noch auf dem Server ist. Wer ihn verlassen hat, verliert den Code.
export async function stillMember(env, m) {
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return true;
  if (Date.now() - m.checked_at < 600000) return true;
  const res = await fetch(`${api(env)}/guilds/${env.DISCORD_GUILD_ID}/members/${m.discord_id}`, { headers: { Authorization: 'Bot ' + env.DISCORD_BOT_TOKEN } });
  if (res.status === 404) { await env.DB.prepare('DELETE FROM members WHERE discord_id = ?1').bind(m.discord_id).run(); return false; }
  if (res.ok) await env.DB.prepare('UPDATE members SET checked_at = ?1 WHERE discord_id = ?2').bind(Date.now(), m.discord_id).run();
  return true;
}

async function cmdCode(i, env) {
  const w = who({ ...i, _pub: null }); // members.name bleibt der echte Name
  const code = newMemberCode();
  await env.DB.prepare('INSERT INTO members(discord_id, name, code_hash, blocked, created_at, checked_at, roles) VALUES(?1, ?2, ?3, 0, ?4, ?5, ?6) ON CONFLICT(discord_id) DO UPDATE SET name = excluded.name, code_hash = excluded.code_hash, checked_at = excluded.checked_at, roles = excluded.roles')
    .bind(w.id, w.name, await codeHash(code), new Date().toISOString(), Date.now(), JSON.stringify((i.member && i.member.roles) || [])).run();
  return say(`**Dein persönlicher Code: \`${showCode(code)}\`**\nGib ihn auf der Webseite ein, um Spielrunden anzulegen oder Partien einzutragen. Er gehört zu deinem Discord-Konto (Name: ${w.name}). Gib ihn nicht weiter. Mit einem neuen \`/code\` wird der alte ungültig.`);
}

// ---------- Partien ohne Runden-Bezug zuordnen ----------
// Wird eine Partie ohne Runde eingetragen (z. B. per QR-Code oder über „Partie eintragen“), gilt eine noch offene Runde
// als gespielt, wenn dasselbe Spiel am Rundentag oder am Tag danach eingetragen wurde. Dann verschwindet sie aus der
// Übersicht, die Seite zeigt „eingetragen“, und der Discord-Post wird aktualisiert. Jede Partie zählt nur für eine Runde.
// „Dasselbe Spiel“: gleiche BGG-ID, gleicher Name oder ein Name ist der Grundname des anderen
// („Everdell“ passt zu „Everdell: Collector's Edition“, aber „Unlock: Star Wars“ nicht zu „Unlock: Exoplanets“).
const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
export const baseName = (s) => normName(s).split(/\s*(?::| [–—-] |\()/)[0].trim();
export function sameGame(a, b) {
  if (a.game_id != null && b.game_id != null && Number(a.game_id) === Number(b.game_id)) return true;
  const x = normName(a.game), y = normName(b.game);
  if (!x || !y) return false;
  return x === y || x === baseName(y) || y === baseName(x);
}
export async function linkLoggedPlays(env, sync = true) {
  const today = berlinToday(), from = addDays(today, -30);
  const { results: rounds } = await env.DB.prepare('SELECT id, game_id, game, date FROM parties WHERE play_id IS NULL AND date >= ?1 AND date <= ?2 ORDER BY date, time LIMIT 60').bind(from, today).all();
  if (!rounds.length) return 0;
  const { results: plays } = await env.DB.prepare(`SELECT pl.id, pl.game_id, pl.game, pl.date FROM plays pl
      WHERE pl.date >= ?1 AND pl.date <= ?2 AND NOT EXISTS (SELECT 1 FROM parties o WHERE o.play_id = pl.id)
      ORDER BY pl.date, pl.created_at LIMIT 400`).bind(from, addDays(today, 1)).all();
  const linked = [], used = new Set();
  for (const r of rounds) {
    const next = addDays(r.date, 1);
    const pl = plays.find((x) => !used.has(x.id) && x.date >= r.date && x.date <= next && sameGame(x, r));
    if (!pl) continue;
    const res = await env.DB.prepare('UPDATE parties SET play_id = ?1 WHERE id = ?2 AND play_id IS NULL').bind(pl.id, r.id).run();
    if (res.meta && res.meta.changes === 0) continue;
    used.add(pl.id); linked.push(r.id);
  }
  if (sync && linked.length && discordOn(env)) for (const id of linked) { try { await syncParty(env, id, true); } catch (e) { console.log('party sync after link failed', e && e.message); } }
  return linked.length;
}
