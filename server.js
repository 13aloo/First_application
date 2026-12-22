import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { openStorage } from './storage.js';

// Налаштування приходять зі змінних середовища: той самий код працює
// і на вашому комп'ютері, і на хостингу, який сам призначає порт.
const PORT = Number(process.env.PORT) || 3000;

const MAX_BODY_BYTES = 10_000;
const MAX_NOTE_LENGTH = 200;

const page = await readFile(new URL('./public/index.html', import.meta.url));

// Є DATABASE_URL: дані в PostgreSQL. Немає: у файлі, як і раніше.
const storage = await openStorage({
  databaseUrl: process.env.DATABASE_URL,
  dataDir: process.env.DATA_DIR || './data',
});

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

class BadRequest extends Error {}

async function readNoteText(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BadRequest('Запит завеликий');
    chunks.push(chunk);
  }
  let text;
  try {
    text = JSON.parse(Buffer.concat(chunks).toString('utf8')).text;
  } catch {
    throw new BadRequest('Очікую JSON з полем text');
  }
  if (typeof text !== 'string' || !text.trim()) throw new BadRequest('Нотатка порожня');
  if (text.length > MAX_NOTE_LENGTH) {
    throw new BadRequest(`Нотатка довша за ${MAX_NOTE_LENGTH} символів`);
  }
  return text.trim();
}

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  // HEAD — це GET без тіла відповіді; ним часто користуються сервіси перевірки.
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const route = `${method} ${pathname}`;

  switch (route) {
    case 'GET /':
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page);

    // Хостинг регулярно питає цю адресу, щоб знати, чи застосунок живий.
    case 'GET /health':
      try {
        await storage.check();
      } catch (error) {
        console.error(`База недоступна: ${error.message}`);
        return sendJson(res, 503, { status: 'error', storage: storage.kind });
      }
      return sendJson(res, 200, {
        status: 'ok',
        storage: storage.kind,
        uptimeSeconds: Math.round(process.uptime()),
      });

    case 'POST /api/visits':
      return sendJson(res, 200, { visits: await storage.addVisit() });

    case 'GET /api/notes':
      return sendJson(res, 200, await storage.listNotes());

    case 'POST /api/notes':
      return sendJson(res, 201, await storage.addNote(await readNoteText(req)));

    default:
      return sendJson(res, 404, { error: 'Не знайдено' });
  }
}

const server = createServer(async (req, res) => {
  res.on('finish', () => console.log(`${req.method} ${req.url} ${res.statusCode}`));
  try {
    await handle(req, res);
  } catch (error) {
    if (error instanceof BadRequest) return sendJson(res, 400, { error: error.message });
    console.error(error);
    sendJson(res, 500, { error: 'Помилка сервера' });
  }
});

// 0.0.0.0 означає «приймати запити ззовні», а не лише з цієї ж машини.
server.listen(PORT, '0.0.0.0', () => console.log(`Застосунок слухає порт ${PORT}, сховище: ${storage.kind}`));

// Хостинг надсилає SIGTERM перед зупинкою: дописуємо дані й виходимо спокійно.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`Отримано ${signal}, завершую роботу`);
    server.close(async () => {
      await storage.close();
      process.exit(0);
    });
    server.closeIdleConnections();
  });
}
