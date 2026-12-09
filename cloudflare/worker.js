/**
 * Worker API — Ruang PPKn Interaktif (website-ppkn-riska)
 * =======================================================
 * Lapisan API di depan database Cloudflare D1 `website-ppkn-riska`.
 * Browser pengunjung TIDAK BISA mengakses D1 langsung, jadi semua baca/tulis
 * data (artikel, komentar, konsultasi, leaderboard) lewat Worker ini.
 *
 * Deploy: `npx wrangler deploy` dari folder cloudflare/ (lihat wrangler.toml).
 * Secret yang WAJIB diisi sebelum dipakai (jangan tulis nilainya di file ini!):
 *   npx wrangler secret put ADMIN_TOKEN
 *   -> token acak panjang, mis. hasil `openssl rand -hex 32`.
 *   Token ini HANYA disimpan di browser admin (localStorage `d1_admin_token`,
 *   diisi lewat UI admin) dan di secret Worker — JANGAN dimasukkan ke
 *   environment variable VITE_* (itu ikut terkirim ke semua pengunjung!).
 *
 * Aturan akses:
 *   Publik (tanpa token):  GET artikel published/terjadwal-lewat, GET detail
 *     artikel published, GET/POST komentar, POST konsultasi, GET/POST leaderboard.
 *   Admin (Bearer token):  semua di atas + CRUD artikel (termasuk draft),
 *     bulk sync artikel, balas/hapus komentar, baca/ubah/hapus konsultasi,
 *     hapus skor leaderboard.
 *   Bila ADMIN_TOKEN belum di-set di Worker, endpoint admin menjawab 503
 *   (fail closed — tidak pernah terbuka tanpa token).
 */

const ALLOWED_ORIGINS = [
  'https://website-ppkn-riska-tau.vercel.app',
  'https://buriska.my.id',
  'https://www.buriska.my.id',
  'http://localhost:5173', // dev lokal (vite). Hapus baris ini bila sudah tidak perlu.
];

// ---------------------------------------------------------------------------
// Util
// ---------------------------------------------------------------------------

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function json(data, status = 200, origin = '') {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  });
}

function error(message, status, origin = '') {
  return json({ error: message }, status, origin);
}

function nowIso() {
  return new Date().toISOString();
}

/** Perbandingan token yang tidak bocor lewat timing. */
function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAdmin(request, env) {
  if (!env.ADMIN_TOKEN) return false; // secret belum di-set -> admin terkunci
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return tokensEqual(token, env.ADMIN_TOKEN);
}

function requireAdmin(request, env, origin) {
  if (!env.ADMIN_TOKEN) {
    return error('Admin belum dikonfigurasi (secret ADMIN_TOKEN belum di-set)', 503, origin);
  }
  if (!isAdmin(request, env)) return error('Tidak diizinkan', 401, origin);
  return null;
}

async function readBody(request) {
  try {
    const body = await request.json();
    return (body && typeof body === 'object' && !Array.isArray(body)) ? body : null;
  } catch {
    return null;
  }
}

// Artikel layak tampil untuk publik: published, atau scheduled yang
// waktunya sudah lewat (aturan yang sama dengan ArticlesPage.jsx).
function publicVisibilityClause() {
  return `(status = 'published' OR (status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ?))`;
}

// ---------------------------------------------------------------------------
// Pemetaan baris D1 <-> objek JS (bentuk yang dipakai ppknData.js)
// ---------------------------------------------------------------------------

function parseSeo(raw) {
  if (!raw) return { metaTitle: '', metaDescription: '', keywords: '', aiTargetQuery: '', aiKeyTakeaways: [] };
  try {
    const parsed = JSON.parse(raw);
    return {
      metaTitle: parsed.metaTitle || '',
      metaDescription: parsed.metaDescription || '',
      keywords: parsed.keywords || '',
      aiTargetQuery: parsed.aiTargetQuery || '',
      aiKeyTakeaways: Array.isArray(parsed.aiKeyTakeaways) ? parsed.aiKeyTakeaways : [],
    };
  } catch {
    return { metaTitle: '', metaDescription: '', keywords: '', aiTargetQuery: '', aiKeyTakeaways: [] };
  }
}

function articleFromRow(r) {
  return {
    id: r.id,
    slug: r.slug,
    title: r.title,
    category: r.category || '',
    author: r.author || '',
    authorRole: r.author_role || '',
    coverImage: r.cover_image || '',
    excerpt: r.excerpt || '',
    readingTime: r.reading_time || '',
    status: r.status,
    publishedAt: r.published_at || null,
    scheduledAt: r.scheduled_at || null,
    seo: parseSeo(r.seo),
    content: r.content || '',
  };
}

function articleToColumns(a, now) {
  return {
    id: a.id,
    slug: a.slug,
    title: a.title,
    category: a.category || null,
    author: a.author || null,
    author_role: a.authorRole || null,
    cover_image: a.coverImage || null,
    excerpt: a.excerpt || null,
    reading_time: a.readingTime || null,
    status: ['published', 'scheduled', 'draft'].includes(a.status) ? a.status : 'draft',
    published_at: a.publishedAt || null,
    scheduled_at: a.scheduledAt || null,
    seo: JSON.stringify(a.seo || {}),
    content: a.content || '',
    created_at: a.createdAt || now,
    updated_at: now,
  };
}

function commentFromRow(r) {
  return {
    id: r.id,
    articleSlug: r.article_slug,
    articleTitle: r.article_title || '',
    authorName: r.author_name,
    content: r.content,
    status: r.status,
    createdAt: r.created_at,
    reply: r.reply_content
      ? {
          author: r.reply_author || 'Riska Puspita, S.Pd.',
          authorRole: r.reply_author_role || 'Pendidik PPKn SMP',
          content: r.reply_content,
          repliedAt: r.replied_at || r.created_at,
        }
      : null,
  };
}

function consultationFromRow(r) {
  return {
    id: r.id,
    student_name: r.student_name,
    grade: r.grade || '',
    contact: r.contact || '',
    message: r.message,
    status: r.status,
    created_at: r.created_at,
    // `date` dipertahankan untuk kompatibilitas InquiriesManagerTab yang
    // menampilkan item.date (format id-ID). Nilai ISO tetap ada di created_at.
    date: r.created_at ? new Date(r.created_at).toLocaleDateString('id-ID') : '',
  };
}

// ---------------------------------------------------------------------------
// Handler: Artikel
// ---------------------------------------------------------------------------

async function listArticles(env, url, admin, origin) {
  const status = url.searchParams.get('status') || '';
  const q = (url.searchParams.get('q') || '').trim();
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 100);
  const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
  const now = nowIso();

  let where = '';
  const params = [];
  if (admin && status) {
    where = 'WHERE status = ?';
    params.push(status);
  } else if (admin) {
    where = '';
  } else {
    where = `WHERE ${publicVisibilityClause()}`;
    params.push(now);
  }
  if (q) {
    where += (where ? ' AND ' : 'WHERE ') + '(title LIKE ? OR excerpt LIKE ? OR seo LIKE ?)';
    const like = `%${q}%`;
    params.push(like, like, like);
  }

  const rows = await env.DB.prepare(
    `SELECT * FROM articles ${where} ORDER BY COALESCE(published_at, created_at) DESC LIMIT ? OFFSET ?`
  ).bind(...params, limit, offset).all();
  const total = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM articles ${where}`
  ).bind(...params).first();

  return json({ articles: (rows.results || []).map(articleFromRow), total: total ? total.n : 0 }, 200, origin);
}

async function getArticle(env, slug, admin, origin) {
  const now = nowIso();
  const row = admin
    ? await env.DB.prepare('SELECT * FROM articles WHERE slug = ?').bind(slug).first()
    : await env.DB.prepare(
        `SELECT * FROM articles WHERE slug = ? AND ${publicVisibilityClause()}`
      ).bind(slug, now).first();
  if (!row) return error('Artikel tidak ditemukan', 404, origin);
  return json({ article: articleFromRow(row) }, 200, origin);
}

async function upsertArticle(env, a) {
  const now = nowIso();
  const c = articleToColumns(a, now);
  await env.DB.prepare(
    `INSERT INTO articles
       (id, slug, title, category, author, author_role, cover_image, excerpt,
        reading_time, status, published_at, scheduled_at, seo, content,
        created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       slug = excluded.slug, title = excluded.title, category = excluded.category,
       author = excluded.author, author_role = excluded.author_role,
       cover_image = excluded.cover_image, excerpt = excluded.excerpt,
       reading_time = excluded.reading_time, status = excluded.status,
       published_at = excluded.published_at, scheduled_at = excluded.scheduled_at,
       seo = excluded.seo, content = excluded.content, updated_at = excluded.updated_at`
  ).bind(
    c.id, c.slug, c.title, c.category, c.author, c.author_role, c.cover_image,
    c.excerpt, c.reading_time, c.status, c.published_at, c.scheduled_at,
    c.seo, c.content, c.created_at, c.updated_at
  ).run();
  return c;
}

async function createArticle(env, request, origin) {
  const body = await readBody(request);
  if (!body || !body.title || !body.slug) {
    return error('title dan slug wajib diisi', 400, origin);
  }
  const existing = await env.DB.prepare('SELECT id FROM articles WHERE slug = ?').bind(body.slug).first();
  if (existing) return error('Slug sudah dipakai artikel lain', 409, origin);
  const article = { ...body, id: body.id || `art-${Date.now()}` };
  await upsertArticle(env, article);
  const row = await env.DB.prepare('SELECT * FROM articles WHERE id = ?').bind(article.id).first();
  return json({ article: articleFromRow(row) }, 201, origin);
}

async function updateArticle(env, slug, request, origin) {
  const body = await readBody(request);
  if (!body) return error('Body JSON tidak valid', 400, origin);
  const existing = await env.DB.prepare('SELECT * FROM articles WHERE slug = ?').bind(slug).first();
  if (!existing) return error('Artikel tidak ditemukan', 404, origin);
  const merged = { ...articleFromRow(existing), ...body, id: existing.id, slug: body.slug || existing.slug };
  if (body.slug && body.slug !== slug) {
    const clash = await env.DB.prepare('SELECT id FROM articles WHERE slug = ? AND id != ?').bind(body.slug, existing.id).first();
    if (clash) return error('Slug sudah dipakai artikel lain', 409, origin);
  }
  await upsertArticle(env, merged);
  const row = await env.DB.prepare('SELECT * FROM articles WHERE id = ?').bind(existing.id).first();
  return json({ article: articleFromRow(row) }, 200, origin);
}

async function deleteArticle(env, slug, origin) {
  const res = await env.DB.prepare('DELETE FROM articles WHERE slug = ?').bind(slug).run();
  if (!res.meta || res.meta.changes === 0) return error('Artikel tidak ditemukan', 404, origin);
  // Komentar ikut terhapus agar tidak jadi yatim (tidak ada FK di D1 fase 1).
  await env.DB.prepare('DELETE FROM article_comments WHERE article_slug = ?').bind(slug).run();
  return json({ ok: true }, 200, origin);
}

// Sinkronisasi massal dari array lokal admin (dipakai saveStoredArticles).
// Array admin adalah sumber kebenaran: baris yang tidak ada di array dihapus.
async function syncArticles(env, request, origin) {
  const body = await readBody(request);
  if (!body || !Array.isArray(body.articles)) {
    return error('Body harus { articles: [...] }', 400, origin);
  }
  const articles = body.articles;
  const ids = [];
  // D1 batch: upsert semua, lalu hapus yang tidak ada di array.
  const stmts = [];
  for (const a of articles) {
    if (!a || !a.title || !a.slug) continue;
    const now = nowIso();
    const c = articleToColumns({ ...a, id: a.id || `art-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }, now);
    ids.push(c.id);
    stmts.push(env.DB.prepare(
      `INSERT INTO articles
         (id, slug, title, category, author, author_role, cover_image, excerpt,
          reading_time, status, published_at, scheduled_at, seo, content,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         slug = excluded.slug, title = excluded.title, category = excluded.category,
         author = excluded.author, author_role = excluded.author_role,
         cover_image = excluded.cover_image, excerpt = excluded.excerpt,
         reading_time = excluded.reading_time, status = excluded.status,
         published_at = excluded.published_at, scheduled_at = excluded.scheduled_at,
         seo = excluded.seo, content = excluded.content, updated_at = excluded.updated_at`
    ).bind(
      c.id, c.slug, c.title, c.category, c.author, c.author_role, c.cover_image,
      c.excerpt, c.reading_time, c.status, c.published_at, c.scheduled_at,
      c.seo, c.content, c.created_at, c.updated_at
    ));
  }
  // D1 membatasi 1 batch; potong per 50 statement agar tetap aman saat
  // jumlah artikel sudah ratusan (artikel harian).
  for (let i = 0; i < stmts.length; i += 50) {
    await env.DB.batch(stmts.slice(i, i + 50));
  }
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    await env.DB.prepare(`DELETE FROM articles WHERE id NOT IN (${placeholders})`).bind(...ids).run();
  } else {
    await env.DB.prepare('DELETE FROM articles').run();
  }
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM articles').first();
  return json({ ok: true, synced: stmts.length, total: total ? total.n : 0 }, 200, origin);
}

// ---------------------------------------------------------------------------
// Handler: Komentar artikel
// ---------------------------------------------------------------------------

async function listComments(env, slug, origin) {
  const rows = await env.DB.prepare(
    'SELECT * FROM article_comments WHERE article_slug = ? ORDER BY created_at DESC'
  ).bind(slug).all();
  return json({ comments: (rows.results || []).map(commentFromRow) }, 200, origin);
}

async function createComment(env, slug, request, origin) {
  const body = await readBody(request);
  if (!body || !body.authorName || !String(body.authorName).trim() || !body.content || !String(body.content).trim()) {
    return error('authorName dan content wajib diisi', 400, origin);
  }
  const article = await env.DB.prepare('SELECT slug, title FROM articles WHERE slug = ?').bind(slug).first();
  if (!article) return error('Artikel tidak ditemukan', 404, origin);
  const id = body.id || `comm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const createdAt = nowIso();
  await env.DB.prepare(
    `INSERT INTO article_comments
       (id, article_slug, article_title, author_name, content, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'Menunggu Balasan', ?)`
  ).bind(id, slug, article.title || body.articleTitle || 'Artikel PPKn', String(body.authorName).trim(), String(body.content).trim(), createdAt).run();
  const row = await env.DB.prepare('SELECT * FROM article_comments WHERE id = ?').bind(id).first();
  return json({ comment: commentFromRow(row) }, 201, origin);
}

async function listAllComments(env, url, origin) {
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1), 500);
  const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
  const rows = await env.DB.prepare(
    'SELECT * FROM article_comments ORDER BY created_at DESC LIMIT ? OFFSET ?'
  ).bind(limit, offset).all();
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM article_comments').first();
  return json({ comments: (rows.results || []).map(commentFromRow), total: total ? total.n : 0 }, 200, origin);
}

async function replyComment(env, id, request, origin) {
  const body = await readBody(request);
  if (!body || !body.content || !String(body.content).trim()) {
    return error('content balasan wajib diisi', 400, origin);
  }
  const existing = await env.DB.prepare('SELECT id FROM article_comments WHERE id = ?').bind(id).first();
  if (!existing) return error('Komentar tidak ditemukan', 404, origin);
  const repliedAt = nowIso();
  await env.DB.prepare(
    `UPDATE article_comments SET status = 'Dibalas', reply_content = ?,
       reply_author = ?, reply_author_role = ?, replied_at = ? WHERE id = ?`
  ).bind(
    String(body.content).trim(),
    body.author || 'Riska Puspita, S.Pd.',
    body.authorRole || 'Pendidik PPKn SMP',
    repliedAt,
    id
  ).run();
  const row = await env.DB.prepare('SELECT * FROM article_comments WHERE id = ?').bind(id).first();
  return json({ comment: commentFromRow(row) }, 200, origin);
}

async function deleteComment(env, id, origin) {
  const res = await env.DB.prepare('DELETE FROM article_comments WHERE id = ?').bind(id).run();
  if (!res.meta || res.meta.changes === 0) return error('Komentar tidak ditemukan', 404, origin);
  return json({ ok: true }, 200, origin);
}

// ---------------------------------------------------------------------------
// Handler: Konsultasi
// ---------------------------------------------------------------------------

async function createConsultation(env, request, origin) {
  const body = await readBody(request);
  if (!body || !body.student_name || !String(body.student_name).trim() || !body.message || !String(body.message).trim()) {
    return error('student_name dan message wajib diisi', 400, origin);
  }
  // Normalisasi dua bentuk form yang ada di website:
  // - ContactPage: grade berisi PERAN ('Guru PPKn', ...), id 'inq-<timestamp>'.
  // - ContactSection: grade berisi KELAS, id number Date.now().
  // Keduanya disimpan apa adanya di kolom grade; id selalu string.
  const rawId = body.id;
  const id = typeof rawId === 'string' && rawId ? rawId
    : typeof rawId === 'number' ? `inq-${rawId}` : `inq-${Date.now()}`;
  const createdAt = body.created_at || nowIso();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO consultations
       (id, student_name, grade, contact, message, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id,
    String(body.student_name).trim(),
    body.grade ? String(body.grade) : null,
    body.contact ? String(body.contact) : null,
    String(body.message).trim(),
    body.status ? String(body.status) : 'Belum Dibaca',
    createdAt
  ).run();
  const row = await env.DB.prepare('SELECT * FROM consultations WHERE id = ?').bind(id).first();
  return json({ consultation: consultationFromRow(row) }, 201, origin);
}

async function listConsultations(env, url, origin) {
  const status = url.searchParams.get('status') || '';
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 100);
  const offset = Math.max(parseInt(url.searchParams.get('offset') || '0', 10) || 0, 0);
  const where = status ? 'WHERE status = ?' : '';
  const params = status ? [status] : [];
  const rows = await env.DB.prepare(
    `SELECT * FROM consultations ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).bind(...params, limit, offset).all();
  const total = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM consultations ${where}`
  ).bind(...params).first();
  return json({ consultations: (rows.results || []).map(consultationFromRow), total: total ? total.n : 0 }, 200, origin);
}

async function updateConsultation(env, id, request, origin) {
  const body = await readBody(request);
  if (!body) return error('Body JSON tidak valid', 400, origin);
  const existing = await env.DB.prepare('SELECT id FROM consultations WHERE id = ?').bind(id).first();
  if (!existing) return error('Konsultasi tidak ditemukan', 404, origin);
  const sets = [];
  const params = [];
  if (typeof body.status === 'string') { sets.push('status = ?'); params.push(body.status); }
  if (typeof body.reply_content === 'string') { sets.push('reply_content = ?'); params.push(body.reply_content); }
  if (typeof body.reply_author === 'string') { sets.push('reply_author = ?'); params.push(body.reply_author); }
  if (body.reply_content !== undefined) { sets.push('replied_at = ?'); params.push(nowIso()); }
  if (sets.length === 0) return error('Tidak ada field yang diubah', 400, origin);
  await env.DB.prepare(`UPDATE consultations SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id).run();
  const row = await env.DB.prepare('SELECT * FROM consultations WHERE id = ?').bind(id).first();
  return json({ consultation: consultationFromRow(row) }, 200, origin);
}

async function deleteConsultation(env, id, origin) {
  const res = await env.DB.prepare('DELETE FROM consultations WHERE id = ?').bind(id).run();
  if (!res.meta || res.meta.changes === 0) return error('Konsultasi tidak ditemukan', 404, origin);
  return json({ ok: true }, 200, origin);
}

// ---------------------------------------------------------------------------
// Handler: Leaderboard
// ---------------------------------------------------------------------------

async function listLeaderboard(env, url, origin) {
  const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '10', 10) || 10, 1), 50);
  const rows = await env.DB.prepare(
    'SELECT * FROM leaderboard ORDER BY score DESC, created_at ASC LIMIT ?'
  ).bind(limit).all();
  // rank dihitung dari urutan skor di sini (bukan dari kolom yang disimpan).
  const board = (rows.results || []).map((r, idx) => ({
    rank: idx + 1,
    id: r.id,
    name: r.name,
    grade: r.grade || '',
    school: r.school || 'SMP',
    score: r.score,
    badge: r.badge || 'Pelajar Pancasila',
  }));
  return json({ leaderboard: board }, 200, origin);
}

async function submitLeaderboard(env, request, origin) {
  const body = await readBody(request);
  if (!body || !body.name || !String(body.name).trim() || typeof body.score !== 'number') {
    return error('name dan score (angka) wajib diisi', 400, origin);
  }
  const score = Math.max(0, Math.floor(body.score));
  const id = `lb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await env.DB.prepare(
    `INSERT INTO leaderboard (id, name, grade, school, score, badge, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id,
    String(body.name).trim(),
    body.grade ? String(body.grade) : null,
    body.school ? String(body.school) : 'SMP',
    score,
    body.badge ? String(body.badge) : 'Pelajar Pancasila',
    nowIso()
  ).run();
  return json({ ok: true, id }, 201, origin);
}

async function deleteLeaderboardEntry(env, id, origin) {
  const res = await env.DB.prepare('DELETE FROM leaderboard WHERE id = ?').bind(id).run();
  if (!res.meta || res.meta.changes === 0) return error('Entri tidak ditemukan', 404, origin);
  return json({ ok: true }, 200, origin);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // Preflight CORS
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    try {
      // Kesehatan (dipakai cek koneksi dari admin)
      if (path === '/api/health' && request.method === 'GET') {
        const probe = await env.DB.prepare('SELECT COUNT(*) AS n FROM articles').first();
        return json({ ok: true, articles: probe ? probe.n : 0 }, 200, origin);
      }

      // --- Artikel ---
      if (path === '/api/articles' && request.method === 'GET') {
        return listArticles(env, url, isAdmin(request, env), origin);
      }
      if (path === '/api/articles/sync' && request.method === 'POST') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return syncArticles(env, request, origin);
      }
      if (path === '/api/articles' && request.method === 'POST') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return createArticle(env, request, origin);
      }
      const articleSlug = path.match(/^\/api\/articles\/([^/]+)$/);
      if (articleSlug) {
        const slug = decodeURIComponent(articleSlug[1]);
        if (request.method === 'GET') return getArticle(env, slug, isAdmin(request, env), origin);
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        if (request.method === 'PUT') return updateArticle(env, slug, request, origin);
        if (request.method === 'DELETE') return deleteArticle(env, slug, origin);
        return error('Method tidak didukung', 405, origin);
      }

      // --- Komentar artikel ---
      if (path === '/api/comments' && request.method === 'GET') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return listAllComments(env, url, origin);
      }
      const commentsOf = path.match(/^\/api\/articles\/([^/]+)\/comments$/);
      if (commentsOf) {
        const slug = decodeURIComponent(commentsOf[1]);
        if (request.method === 'GET') return listComments(env, slug, origin);
        if (request.method === 'POST') return createComment(env, slug, request, origin);
        return error('Method tidak didukung', 405, origin);
      }
      const replyMatch = path.match(/^\/api\/comments\/([^/]+)\/reply$/);
      if (replyMatch && request.method === 'PUT') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return replyComment(env, decodeURIComponent(replyMatch[1]), request, origin);
      }
      const commentMatch = path.match(/^\/api\/comments\/([^/]+)$/);
      if (commentMatch && request.method === 'DELETE') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return deleteComment(env, decodeURIComponent(commentMatch[1]), origin);
      }

      // --- Konsultasi ---
      if (path === '/api/consultations' && request.method === 'POST') {
        return createConsultation(env, request, origin);
      }
      if (path === '/api/consultations' && request.method === 'GET') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return listConsultations(env, url, origin);
      }
      const consultationMatch = path.match(/^\/api\/consultations\/([^/]+)$/);
      if (consultationMatch) {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        const id = decodeURIComponent(consultationMatch[1]);
        if (request.method === 'PATCH') return updateConsultation(env, id, request, origin);
        if (request.method === 'DELETE') return deleteConsultation(env, id, origin);
        return error('Method tidak didukung', 405, origin);
      }

      // --- Leaderboard ---
      if (path === '/api/leaderboard' && request.method === 'GET') {
        return listLeaderboard(env, url, origin);
      }
      if (path === '/api/leaderboard' && request.method === 'POST') {
        return submitLeaderboard(env, request, origin);
      }
      const lbMatch = path.match(/^\/api\/leaderboard\/([^/]+)$/);
      if (lbMatch && request.method === 'DELETE') {
        const denied = requireAdmin(request, env, origin);
        if (denied) return denied;
        return deleteLeaderboardEntry(env, decodeURIComponent(lbMatch[1]), origin);
      }

      return error('Endpoint tidak ditemukan', 404, origin);
    } catch (err) {
      console.error('Worker error:', err);
      return error('Kesalahan server', 500, origin);
    }
  },
};
