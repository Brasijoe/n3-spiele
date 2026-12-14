// Event-Spielwünsche (/api/event-picks): offen ohne Discord, Name nötig, erklären/spielen getrennt umschaltbar. Worker per test/reset.sh.
import assert from 'node:assert/strict';
const W = 'http://localhost:8799/api/event-picks/tmn-2027';
const post = async (b) => { const r = await fetch(W, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); return { s: r.status, d: await r.json() }; };
assert.equal((await post({ game: 'Azul', gameId: 230802, kind: 'teach' })).d.error, 'name_required');
await post({ game: 'Azul', gameId: 230802, year: 2017, kind: 'teach', name: 'Anna' });
await post({ game: 'Azul', gameId: 230802, kind: 'play', name: 'anna' });
await post({ game: 'Azul', gameId: 230802, kind: 'play', name: 'Bob' });
let r = await post({ game: 'Heat', kind: 'play', name: 'Bob' });
assert.equal(r.d.list.length, 2);
r = await post({ game: 'Heat', kind: 'play', on: false, name: 'Bob' });
assert.deepEqual(r.d.list.map((x) => x.key), ['230802']);
const az = (await (await fetch(W + '?name=Anna')).json()).list[0];
assert.equal(az.teach.length, 1); assert.equal(az.play.length, 2);
assert.ok(az.teach[0].me && az.play.find((p) => p.name === 'anna').me && !az.play.find((p) => p.name === 'Bob').me);
assert.equal((await fetch('http://localhost:8799/api/event-picks/nope')).status, 404);
console.log('event picks ok');
