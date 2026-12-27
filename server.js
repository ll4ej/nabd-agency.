import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

const app = express();
const port = Number(process.env.PORT || 3000);
const dataDir = path.resolve(process.env.DATA_DIR || './data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'nabd.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY, account TEXT NOT NULL, body TEXT NOT NULL,
  published_at TEXT, impressions INTEGER, likes INTEGER, replies INTEGER,
  reposts INTEGER, source TEXT NOT NULL DEFAULT 'manual-import',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_posts_account_date ON posts(account, published_at);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL,
  details TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);

const accounts = new Set(['بلو', 'سعودي', 'القيامة']);
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '2mb' }));
app.use('/api/', rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

function auth(req, res, next) {
  const expected = process.env.NABD_ADMIN_TOKEN;
  if (!expected || expected.length < 32) return res.status(503).json({ error: 'Server admin token is not configured securely.' });
  const supplied = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!supplied || supplied !== expected) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
function normalize(s) {
  return String(s || '').normalize('NFKC').toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '').replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي').replace(/[ـ]/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}
function similarity(a, b) {
  const A = new Set(normalize(a).split(' ').filter(Boolean));
  const B = new Set(normalize(b).split(' ').filter(Boolean));
  if (!A.size || !B.size) return 0;
  let intersection = 0;
  for (const t of A) if (B.has(t)) intersection++;
  return intersection / (A.size + B.size - intersection);
}
const insertPost = db.prepare(`INSERT INTO posts
(id,account,body,published_at,impressions,likes,replies,reposts,source)
VALUES (@id,@account,@body,@published_at,@impressions,@likes,@replies,@reposts,@source)
ON CONFLICT(id) DO UPDATE SET body=excluded.body,published_at=excluded.published_at,
impressions=excluded.impressions,likes=excluded.likes,replies=excluded.replies,reposts=excluded.reposts,source=excluded.source`);

app.get('/health', (_req, res) => res.json({ ok: true, service: 'nabd-agency', storage: 'sqlite' }));
app.use('/api', auth);
app.get('/api/overview', (_req, res) => {
  const summary = db.prepare(`SELECT account,COUNT(*) posts,
    COALESCE(SUM(impressions),0) impressions,COALESCE(SUM(likes),0) likes,
    COALESCE(SUM(replies),0) replies,COALESCE(SUM(reposts),0) reposts
    FROM posts GROUP BY account`).all();
  res.json({ accounts: ['بلو','سعودي','القيامة'], summary, totalPosts: db.prepare('SELECT COUNT(*) n FROM posts').get().n });
});
app.get('/api/posts', (req, res) => {
  const account = req.query.account;
  const rows = account && accounts.has(account)
    ? db.prepare('SELECT * FROM posts WHERE account=? ORDER BY published_at DESC LIMIT 500').all(account)
    : db.prepare('SELECT * FROM posts ORDER BY published_at DESC LIMIT 500').all();
  res.json({ posts: rows });
});
app.post('/api/posts/import', (req, res) => {
  const list = req.body?.posts;
  if (!Array.isArray(list) || list.length > 1000) return res.status(400).json({ error: 'posts must be an array of at most 1000 items' });
  let imported = 0;
  const tx = db.transaction(items => {
    for (const p of items) {
      if (!accounts.has(p.account) || typeof p.body !== 'string' || !p.body.trim()) continue;
      insertPost.run({
        id: String(p.id || `${p.account}-${Date.now()}-${imported}`),
        account: p.account, body: p.body.slice(0, 20000),
        published_at: p.published_at || null,
        impressions: Number.isFinite(+p.impressions) ? +p.impressions : null,
        likes: Number.isFinite(+p.likes) ? +p.likes : null,
        replies: Number.isFinite(+p.replies) ? +p.replies : null,
        reposts: Number.isFinite(+p.reposts) ? +p.reposts : null,
        source: 'manual-import'
      });
      imported++;
    }
  });
  tx(list);
  db.prepare('INSERT INTO audit_log(action,details) VALUES (?,?)').run('posts_imported', JSON.stringify({ imported }));
  res.json({ imported, note: 'Imported records are stored locally; no X or Buffer publishing actions are available.' });
});
app.get('/api/duplicates', (_req, res) => {
  const rows = db.prepare('SELECT id,account,body,published_at FROM posts ORDER BY published_at DESC LIMIT 500').all();
  const matches = [];
  for (let i=0;i<rows.length;i++) for (let j=i+1;j<rows.length;j++) {
    if (rows[i].account === rows[j].account || rows[i].account !== rows[j].account) {
      const score = similarity(rows[i].body, rows[j].body);
      if (rows[i].id !== rows[j].id && score >= 0.55) matches.push({ first: rows[i], second: rows[j], lexicalSimilarity: Math.round(score*100) });
    }
  }
  matches.sort((a,b)=>b.lexicalSimilarity-a.lexicalSimilarity);
  res.json({ matches: matches.slice(0,100), method: 'Arabic-normalized token Jaccard; not semantic AI review' });
});
app.use(express.static(process.cwd(), { extensions: ['html'] }));
app.listen(port, () => console.log(`Nabd Agency listening on ${port}`));
