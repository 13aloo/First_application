import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

const MAX_NOTES = 100;

// Обидва сховища мають однакові методи, тому серверу байдуже, де лежать дані.
export function openStorage({ databaseUrl, dataDir }) {
  return databaseUrl ? openPostgres(databaseUrl) : openFile(dataDir);
}

async function openFile(dataDir) {
  const file = join(dataDir, 'data.json');
  await mkdir(dataDir, { recursive: true });

  let data = { visits: 0, notes: [] };
  try {
    data = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error; // ENOENT: перший запуск, файлу ще немає
  }

  // Записи йдуть по черзі, а файл замінюється цілком, щоб не лишився напівзаписаним.
  let queue = Promise.resolve();
  function save() {
    const write = queue.then(async () => {
      await writeFile(`${file}.tmp`, JSON.stringify(data));
      await rename(`${file}.tmp`, file);
    });
    queue = write.catch(() => {});
    return write;
  }

  return {
    kind: 'file',
    async check() {},
    async addVisit() {
      data.visits += 1;
      const visits = data.visits; // запам'ятовуємо до await: поки пишеться файл, лічильник може зрости
      await save();
      return visits;
    },
    async listNotes() {
      return data.notes;
    },
    async addNote(text) {
      const note = { text, createdAt: new Date().toISOString() };
      data.notes = [note, ...data.notes].slice(0, MAX_NOTES);
      await save();
      return note;
    },
    async close() {
      await queue;
    },
  };
}

async function openPostgres(connectionString) {
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 3000 });
  // Без цього обробника обірване з'єднання з базою зупинило б увесь застосунок.
  pool.on('error', (error) => console.error(`З'єднання з базою обірвалося: ${error.message}`));

  await waitForDatabase(pool);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS counters (
      name text PRIMARY KEY,
      value integer NOT NULL
    );
    CREATE TABLE IF NOT EXISTS notes (
      id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      text text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  return {
    kind: 'postgres',
    async check() {
      await pool.query('SELECT 1');
    },
    async addVisit() {
      const { rows } = await pool.query(`
        INSERT INTO counters (name, value) VALUES ('visits', 1)
        ON CONFLICT (name) DO UPDATE SET value = counters.value + 1
        RETURNING value`);
      return rows[0].value;
    },
    async listNotes() {
      const { rows } = await pool.query(
        'SELECT text, created_at AS "createdAt" FROM notes ORDER BY id DESC LIMIT $1',
        [MAX_NOTES],
      );
      return rows;
    },
    async addNote(text) {
      const { rows } = await pool.query(
        'INSERT INTO notes (text) VALUES ($1) RETURNING text, created_at AS "createdAt"',
        [text],
      );
      return rows[0];
    },
    async close() {
      await pool.end();
    },
  };
}

// База часто стартує довше за застосунок, тому пробуємо кілька разів.
async function waitForDatabase(pool, attempts = 10) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (error) {
      if (attempt === attempts) throw error;
      console.log(`База ще не відповідає (${attempt}/${attempts}): ${error.message}`);
      await sleep(1000);
    }
  }
}
