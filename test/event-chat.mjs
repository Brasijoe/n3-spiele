// Event-Chat (Discord-Thread je Event, auf der Events-Seite gespiegelt). Mock-Discord auf :8801, Setup wie test/wanted.mjs.
import http from 'node:http';
import assert from 'node:assert/strict';
const W = 'http://localhost:8799/api', EV = '/event-chat/tmn-2027';
const USERS = { 555: { username: 'eva_x', global_name: 'Eva', nick: null, roles: ['777'] } };
const thread = [], calls = []; let n = 100, cur = '555', gone = false;
const push = (m) => { thread.unshift({ id: String(++n), type: 0, timestamp: new Date().toISOString(), attachments: [], mentions: [], ...m }); };
http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const u = new URL(req.url, 'http://x'), out = (d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (u.pathname === '/authorize') { res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=c${cur}&state=${u.searchParams.get('state')}` }); return res.end(); }
    if (u.pathname === '/oauth2/token') return out({ access_token: 'at' + new URLSearchParams(b).get('code').slice(1) });
    if (u.pathname === '/users/@me') { const id = req.headers.authorization.replace('Bearer at', ''); return out({ id, username: USERS[id].username, global_name: USERS[id].global_name }); }
    let m;
    if ((m = u.pathname.match(/^\/guilds\/g1\/members\/(\d+)$/))) { const x = USERS[m[1]]; return x ? out({ user: { id: m[1], username: x.username, global_name: x.global_name }, nick: x.nick, roles: x.roles }) : out({}, 404); }
    if (u.pathname === '/guilds/g1/roles') return out([{ id: 'g1', permissions: '1024' }, { id: '777', permissions: '0' }]);
    if (req.method === 'GET' && u.pathname === '/channels/CH1') return out({ id: 'CH1', parent_id: 'CAT1', permission_overwrites: [] });
    const j = b ? JSON.parse(b) : null; calls.push({ m: req.method, p: u.pathname + u.search, b: j });
    if (req.method === 'GET' && u.pathname === '/channels/T900/messages') return out(thread.slice(0, Number(u.searchParams.get('limit')) || 50));
    if (req.method === 'POST' && u.pathname === '/channels/CH1/messages') return out({ id: String(900 + calls.filter((c) => c.p === '/channels/CH1/messages' && c.m === 'POST').length - 1) });
    if (req.method === 'GET' && u.pathname === '/channels/T900') return gone ? out({ code: 10003 }, 404) : out({ id: 'T900' });
    if (req.method === 'PUT' && u.pathname.startsWith('/channels/T900/thread-members/')) { res.writeHead(204); return res.end(); }
    if (req.method === 'PATCH' && u.pathname === '/channels/T900') return out({ id: 'T900' });
    if (req.method === 'DELETE' && u.pathname.startsWith('/channels/CH1/messages/')) { res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && u.pathname === '/guilds/g1/channels') { gone = false; return out({ id: 'T900' }); }
    if (req.method === 'PUT' && u.pathname === '/channels/T900/permissions/g1') { res.writeHead(204); return res.end(); }
    if (req.method === 'POST' && u.pathname === '/channels/T900/messages') { push({ author: { id: 'BOT', bot: true }, content: j.content }); return out({ id: thread[0].id }); }
    if (req.method === 'DELETE' && (m = u.pathname.match(/^\/channels\/T900\/messages\/(\d+)$/))) { const i = thread.findIndex((x) => x.id === m[1]); if (i < 0) return out({}, 404); thread.splice(i, 1); res.writeHead(204); return res.end(); }
    out({}, 404);
  });
}).listen(8801);
const hex = (k) => Array.from(crypto.getRandomValues(new Uint8Array(k)), (x) => x.toString(16).padStart(2, '0')).join('');
const call = async (m, p, h = {}, body) => { const r = await fetch(W + p, { method: m, headers: { 'content-type': 'application/json', ...h }, body: body ? JSON.stringify(body) : undefined }); return { s: r.status, j: await r.json() }; };
const A = { 'x-ev-token': hex(16) }, B = { 'x-ev-token': hex(16) }, ADM = { 'x-admin-token': 'test-admin-pw' };

// Erster Aufruf legt den Thread an (Startnachricht im Runden-Kanal + Thread), zweiter nicht noch einmal.
let r = await call('GET', EV, A);
assert.equal(r.s, 200); assert.equal(r.j.on, true); assert.equal(r.j.link, 'https://discord.com/channels/g1/T900'); assert.deepEqual(r.j.msgs, []);
await call('GET', EV, A);
assert.equal(calls.filter((c) => c.p.endsWith('/threads')).length, 1, 'thread once');
assert.match(calls.find((c) => c.p === '/channels/CH1/messages').b.content, /Event-Chat: Too Many Nerds/);
// Admin: Hinweis im Kanal neu posten (nur Admin; vorheriger Neu-Post wird gelöscht, Thread wieder geöffnet).
assert.equal((await call('POST', EV + '/repost', A)).s, 403);
assert.equal((await call('POST', EV + '/repost', ADM)).s, 200);
let rp = calls.filter((c) => c.p === '/channels/CH1/messages' && c.m === 'POST').pop();
assert.match(rp.b.content, /Zum Chat: <#T900>/);
assert.ok(calls.some((c) => c.m === 'PATCH' && c.p === '/channels/T900' && c.b.archived === false));
assert.equal((await call('POST', EV + '/repost', ADM)).s, 200);
assert.ok(calls.some((c) => c.m === 'DELETE' && c.p === '/channels/CH1/messages/901'), 'old repost deleted');
// Thread in Discord gelöscht: Neu-Posten legt ihn neu an.
gone = true;
assert.equal((await call('POST', EV + '/repost', ADM)).s, 200);
assert.equal(calls.filter((c) => c.p.endsWith('/threads')).length, 2, 'thread recreated');
thread.length = 0;

// Schreiben von der Webseite: Name nötig, landet im Thread als „**Name** (Web): …“ ohne Erwähnungen.
r = await call('POST', EV, A, { text: 'Hallo', name: '' }); assert.equal(r.s, 400); assert.equal(r.j.error, 'name_required');
r = await call('POST', EV, A, { text: 'x'.repeat(501), name: 'Anna' }); assert.equal(r.j.error, 'too_long');
r = await call('POST', EV, A, { text: 'Wer bringt Azul mit? @everyone', name: 'An*na' });
assert.equal(r.s, 200);
const post = calls.filter((c) => c.p === '/channels/T900/messages' && c.m === 'POST').pop();
assert.equal(post.b.content, '**Anna** (Web): Wer bringt Azul mit? @everyone'); assert.deepEqual(post.b.allowed_mentions, { parse: [] });
assert.equal(r.j.msgs.length, 1); assert.equal(r.j.msgs[0].name, 'An*na'); assert.equal(r.j.msgs[0].text, 'Wer bringt Azul mit? @everyone'); assert.equal(r.j.msgs[0].own, 1); assert.equal(r.j.msgs[0].web, 1);

// Antworten aus Discord: unbekannte Leute als „Discord-Nutzer“, Erwähnungen lesbar, andere Bot-Nachrichten ausgeblendet.
push({ author: { id: '999', username: 'zed', global_name: 'Zed' }, content: 'Ich! <@999> <:meeple:123>' });
push({ author: { id: 'BOT', bot: true }, content: 'Systemhinweis' });
push({ author: { id: '999', username: 'zed' }, content: '', attachments: [{ id: 1 }] });
r = await call('GET', EV, B); // Zwischenspeicher (8 s) noch frisch? Dann sieht B noch den alten Stand.
await new Promise((res) => setTimeout(res, 8200));
r = await call('GET', EV, B);
assert.deepEqual(r.j.msgs.map((m) => [m.name, m.text, !!m.own]), [['An*na', 'Wer bringt Azul mit? @everyone', false], ['Discord-Nutzer', 'Ich! @Discord-Nutzer :meeple:', false], ['Discord-Nutzer', '📎 1 Anhang', false]]);

// Löschen: nur eigene Web-Nachrichten (B nicht), Admin jede Web-Nachricht.
const mid = r.j.msgs[0].id;
assert.equal((await call('DELETE', EV + '?id=' + mid, B)).s, 403);
r = await call('DELETE', EV + '?id=' + mid, A); assert.equal(r.s, 200); assert.equal(r.j.msgs.length, 2);
r = await call('POST', EV, B, { text: 'Zweite', name: 'Ben' }); const m2 = r.j.msgs.find((m) => m.text === 'Zweite').id;
r = await call('GET', EV, ADM); assert.equal(r.j.msgs.find((m) => m.id === m2).own, 1, 'admin may delete');
r = await call('DELETE', EV + '?id=' + m2, ADM); assert.equal(r.s, 200); assert.ok(!r.j.msgs.some((m) => m.id === m2));

// Ohne „Message Content Intent“: Discord liefert leeren Text -> Admin bekommt den Hinweis.
for (const x of thread) if (!x.author.bot) x.content = '', x.attachments = [];
r = await call('POST', EV, B, { text: 'Dritte', name: 'Ben' });
r = await call('GET', EV, ADM); assert.equal(r.j.noContent, 1); assert.equal(r.j.msgs.length, 1);
console.log('event chat ok');
process.exit(0);
