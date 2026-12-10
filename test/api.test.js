'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer } = require('../server');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-test-'));
let srv, base;
test.before(async () => { srv = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1' }); base = `http://127.0.0.1:${srv.port}`; });
test.after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function client() {
  let cookie = '';
  return async (method, url, body, headers = { 'X-Study-Desk': '1' }) => {
    const h = { ...headers, cookie };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    const r = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    let data = {}; try { data = await r.json(); } catch (e) {}
    return { status: r.status, data };
  };
}
const state = (extra = {}) => ({
  topics: [{ id: 'math1', name: 'Math', goal: 60, color: '#1f6f5c' }],
  log: [{ id: 'l1', t: 'math1', s: 1000, e: 61000 }],
  todos: [{ id: 'td1', text: 'Read chapter 3', q: 1, done: false }],
  run: null, pause: null, notified: {}, pomo: { focus: 25, brk: 5, topic: 'math1', phase: 'idle', end: 0, count: 0, day: '' },
  ...extra,
});

test('serves the web app', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Study Desk/);
});

test('register, state sync, conflicts and logout', async () => {
  const a = client();
  assert.equal((await a('GET', '/api/me')).status, 401);
  assert.equal((await a('POST', '/api/register', { username: 'al', password: 'longenough' })).status, 400);
  assert.equal((await a('POST', '/api/register', { username: 'alice', password: 'short' })).status, 400);
  const reg = await a('POST', '/api/register', { username: 'alice', password: 'correct horse' });
  assert.equal(reg.status, 201);
  assert.equal((await a('GET', '/api/me')).data.user.username, 'alice');
  assert.equal((await client()('POST', '/api/register', { username: 'ALICE', password: 'correct horse' })).status, 409);

  let s = await a('GET', '/api/state');
  assert.equal(s.data.rev, 0);
  assert.deepEqual(s.data.state.topics, []);

  // CSRF header is required
  assert.equal((await a('PUT', '/api/state', { baseRev: 0, state: state() }, {})).status, 403);

  const put = await a('PUT', '/api/state', { baseRev: 0, state: state() });
  assert.equal(put.data.rev, 1);
  s = await a('GET', '/api/state');
  assert.equal(s.data.state.topics[0].name, 'Math');
  assert.deepEqual(s.data.state.log, [{ id: 'l1', t: 'math1', s: 1000, e: 61000 }]);
  assert.equal(s.data.state.todos[0].done, false);
  assert.equal(s.data.state.pomo.topic, 'math1');
  assert.equal((await a('GET', '/api/state?rev=1')).data.unchanged, true);

  // settings round-trip; bad values fall back to defaults
  await a('PUT', '/api/state', { baseRev: 1, state: state({ settings: { tz: 'Europe/Berlin', clock: '24', pop: 'bottom' } }) });
  assert.deepEqual((await a('GET', '/api/state')).data.state.settings, { tz: 'Europe/Berlin', clock: '24', pop: 'bottom' });
  await a('PUT', '/api/state', { baseRev: 2, state: state({ settings: { tz: 'Not/AZone', clock: 'x', pop: 'y' } }) });
  assert.deepEqual((await a('GET', '/api/state')).data.state.settings, { tz: '', clock: 'auto', pop: 'float' });

  // stale write from another device is rejected and returns the newer state
  const stale = await a('PUT', '/api/state', { baseRev: 1, state: state({ topics: [] }) });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.state.topics.length, 1);

  // invalid records are dropped
  await a('PUT', '/api/state', { baseRev: 3, state: state({ log: [{ id: 'x', t: 'math1', s: 5, e: 1 }, { id: '<bad>', t: 'math1', s: 1, e: 5 }] }) });
  assert.equal((await a('GET', '/api/state')).data.state.log.length, 0);

  // another user cannot see alice's data
  const b = client();
  await b('POST', '/api/register', { username: 'bob', password: 'another pass' });
  assert.equal((await b('GET', '/api/state')).data.state.topics.length, 0);

  await a('POST', '/api/logout', {});
  assert.equal((await a('GET', '/api/state')).status, 401);
});

test('login, password change and account deletion', async () => {
  const a = client();
  await a('POST', '/api/register', { username: 'carol', password: 'first password' });
  const other = client();
  assert.equal((await other('POST', '/api/login', { username: 'carol', password: 'wrong password' })).status, 401);
  assert.equal((await other('POST', '/api/login', { username: 'Carol', password: 'first password' })).status, 200);

  assert.equal((await a('POST', '/api/password', { current: 'nope', next: 'second password' })).status, 400);
  assert.equal((await a('POST', '/api/password', { current: 'first password', next: 'second password' })).status, 200);
  assert.equal((await other('GET', '/api/me')).status, 401, 'other devices are signed out');
  assert.equal((await a('GET', '/api/me')).status, 200, 'current device stays signed in');

  assert.equal((await a('DELETE', '/api/account', { password: 'first password' })).status, 400);
  assert.equal((await a('DELETE', '/api/account', { password: 'second password' })).status, 200);
  assert.equal((await client()('POST', '/api/login', { username: 'carol', password: 'second password' })).status, 401);
});

test('data persists to the SQLite file', async () => {
  srv.db.flush();
  const { openDb } = require('../server/db');
  const db = await openDb(path.join(dir, 'studydesk.sqlite'));
  assert.ok(db.get("SELECT id FROM users WHERE username = 'alice'"));
  assert.equal(db.get("SELECT COUNT(*) AS n FROM users WHERE username = 'carol'").n, 0);
  db.close();
});

test('deleted topics keep their history', async () => {
  const a = client();
  await a('POST', '/api/register', { username: 'archiver', password: 'correct horse battery' });
  const topics = [{ id: 'math1', name: 'Math', goal: 60, color: '#1f6f5c', archived: true }, { id: 'cs1', name: 'CS', goal: 30, color: '#3b6fb6' }];
  const r = await a('PUT', '/api/state', { baseRev: 0, state: state({ topics }) });
  assert.equal(r.status, 200);
  const s = (await a('GET', '/api/state')).data.state;
  assert.deepEqual(s.topics, topics);
  assert.equal(s.log.length, 1);
  assert.equal(s.log[0].t, 'math1');
});

test('upgrades a 1.1 database', async () => {
  const { openDb } = require('../server/db');
  const f = path.join(dir, 'old', 'studydesk.sqlite');
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();
  const old = new SQL.Database();
  old.run('CREATE TABLE topics(user_id INTEGER NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, goal INTEGER NOT NULL, color TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY(user_id, id))');
  old.run("INSERT INTO topics VALUES(1,'t1','Old',60,'#1f6f5c',0)");
  old.run('CREATE TABLE todos(user_id INTEGER NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, quadrant INTEGER NOT NULL, done INTEGER NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY(user_id, id))');
  old.run("INSERT INTO todos VALUES(1,'d1','Old task',1,0,0)");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, Buffer.from(old.export()));
  const db = await openDb(f);
  assert.deepEqual(db.all('SELECT id, archived FROM topics'), [{ id: 't1', archived: 0 }]);
  assert.deepEqual(db.all('SELECT id, day, cleared FROM todos'), [{ id: 'd1', day: '', cleared: 0 }]);
  assert.deepEqual(db.all('SELECT * FROM day_notes'), []);
  db.close();
});

test('tracker notes and planned days', async () => {
  const a = client();
  await a('POST', '/api/register', { username: 'tracker', password: 'correct horse battery' });
  const todos = [{ id: 'p1', text: 'Eigenvalues', q: 1, done: false, day: '2026-12-12' }, { id: 'p2', text: 'Old plan', q: 0, done: true, day: '2026-12-01', cleared: true }, { id: 'p3', text: 'Undated', q: 2, done: false }];
  const notes = { '2026-12-09': 'Learned about determinants\nand rank' };
  await a('PUT', '/api/state', { baseRev: 0, state: state({ todos, notes: { ...notes, 'not-a-day': 'x', '2026-12-10': '   ' } }) });
  let s = (await a('GET', '/api/state')).data.state;
  assert.deepEqual(s.todos, todos);
  assert.deepEqual(s.notes, notes);
  // a client that knows nothing about notes does not erase them; an empty object does
  await a('PUT', '/api/state', { baseRev: 1, state: state({ todos: [{ id: 'p1', text: 'x', q: 1, done: false, day: 'soon' }] }) });
  s = (await a('GET', '/api/state')).data.state;
  assert.deepEqual(s.notes, notes);
  assert.equal(s.todos[0].day, undefined);
  await a('PUT', '/api/state', { baseRev: 2, state: state({ notes: {} }) });
  assert.deepEqual((await a('GET', '/api/state')).data.state.notes, {});
});
