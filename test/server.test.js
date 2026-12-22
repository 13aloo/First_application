import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DATABASE_URL: '', ...env, PORT: String(port) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`Сервер завершився з кодом ${child.exitCode}`);
    try {
      await fetch(`${url}/health`);
      return { url, child };
    } catch {
      await sleep(100);
    }
  }
  child.kill('SIGKILL');
  throw new Error('Сервер не запустився за 10 секунд');
}

async function stopServer({ child }) {
  if (child.exitCode !== null) return child.exitCode;
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  return code;
}

const storages = [
  {
    kind: 'file',
    async setup() {
      const dir = await mkdtemp(join(tmpdir(), 'first-app-'));
      return { env: { DATA_DIR: dir }, cleanup: () => rm(dir, { recursive: true }) };
    },
  },
  {
    kind: 'postgres',
    skip: !TEST_DATABASE_URL && 'не задано TEST_DATABASE_URL',
    async setup() {
      const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
      await client.connect();
      await client.query('DROP TABLE IF EXISTS notes, counters');
      await client.end();
      return { env: { DATABASE_URL: TEST_DATABASE_URL }, cleanup: async () => {} };
    },
  },
];

for (const { kind, skip, setup } of storages) {
  describe(`сховище: ${kind}`, { skip }, () => {
    let context;
    let server;

    const get = (path) => fetch(server.url + path);
    const post = (path, body) => fetch(server.url + path, { method: 'POST', body });

    before(async () => {
      context = await setup();
      server = await startServer(context.env);
    });

    after(async () => {
      if (server) await stopServer(server);
      await context?.cleanup();
    });

    test('сторінка відкривається', async () => {
      const res = await get('/');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type'), /text\/html/);
    });

    test('перевірка стану називає сховище', async () => {
      const res = await get('/health');
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'ok');
      assert.equal(body.storage, kind);
    });

    test('одночасні відвідування не губляться', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, async () => (await post('/api/visits')).json()),
      );
      const counts = results.map(({ visits }) => visits).sort((a, b) => a - b);
      assert.deepEqual(counts, [1, 2, 3, 4, 5]);
    });

    test('нові нотатки стоять першими', async () => {
      const first = await post('/api/notes', JSON.stringify({ text: '  перша  ' }));
      assert.equal(first.status, 201);
      assert.equal((await first.json()).text, 'перша');
      await post('/api/notes', JSON.stringify({ text: "друга'; DROP TABLE notes; --" }));

      const notes = await (await get('/api/notes')).json();
      assert.deepEqual(notes.map(({ text }) => text), ["друга'; DROP TABLE notes; --", 'перша']);
      assert.ok(!Number.isNaN(Date.parse(notes[0].createdAt)));
    });

    test('неправильні нотатки відхиляються', async () => {
      const invalid = ['не JSON', 'null', '{}', '{"text":"   "}', JSON.stringify({ text: 'а'.repeat(201) })];
      for (const body of invalid) {
        assert.equal((await post('/api/notes', body)).status, 400, body);
      }
    });

    test('невідома адреса дає 404', async () => {
      assert.equal((await get('/nope')).status, 404);
    });

    test('дані лишаються після перезапуску', async () => {
      const notesBefore = await (await get('/api/notes')).json();
      assert.equal(await stopServer(server), 0);
      server = await startServer(context.env);
      assert.deepEqual(await (await get('/api/notes')).json(), notesBefore);
      assert.equal((await (await post('/api/visits')).json()).visits, 6);
    });
  });
}
