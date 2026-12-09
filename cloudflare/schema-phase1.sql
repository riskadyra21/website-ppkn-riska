-- ==============================================================================
-- SKEMA D1 FASE 1 — Ruang PPKn Interaktif (website-ppkn-riska)
-- Database Cloudflare D1: website-ppkn-riska
-- ID: 212d9081-8fdc-4a28-9113-79737d9af030
-- Cara pakai: salin SELURUH isi file ini, tempel di D1 Console
-- (Dashboard Cloudflare > Workers & Pages > D1 > website-ppkn-riska > Console),
-- lalu klik Execute. Aman dijalankan ulang (IF NOT EXISTS).
--
-- CATATAN DESAIN:
-- * Semua waktu disimpan sebagai TEXT ISO 8601 (mis. 2026-09-20T08:00:00.000Z),
--   persis seperti yang dipakai kode website sekarang — TIDAK memakai format
--   'YYYY-MM-DD HH:MM:SS' bawaan SQLite, supaya lapisan JS tidak perlu konversi.
-- * Kolom created_at / updated_at TIDAK diberi DEFAULT di database; Worker API
--   yang mengisinya (new Date().toISOString()). Ini disengaja.
-- * Kolom seo (artikel) disimpan sebagai TEXT berisi JSON string, sama seperti
--   cara localStorage menyimpannya sekarang (JSON.stringify).
-- * Tabel articles BARU — di skema Supabase lama tidak ada tabel articles sama
--   sekali (artikel selama ini hanya localStorage).
-- * Seed data: hanya leaderboard + article_comments bawaan yang di-seed di sini.
--   Artikel (4 artikel bawaan) TIDAK di-seed lewat SQL — isinya markdown panjang
--   dan rawan salah escape; artikel di-seed lewat endpoint sinkronisasi Worker
--   (POST /api/articles/sync) dari browser admin, sekali saja (lihat
--   EXECUTION-PLAN.md). Konsultasi TIDAK di-seed: 2 contoh di kode (inq-1/inq-2)
--   adalah data contoh dengan nama murid, bukan data nyata.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. ARTIKEL — PRIORITAS UTAMA (artikel harian user masuk ke sini)
--    Bentuk data mengikuti objek defaultArticles di src/data/ppknData.js.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS articles (
  id            TEXT PRIMARY KEY,
  slug          TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  category      TEXT,
  author        TEXT,
  author_role   TEXT,
  cover_image   TEXT,
  excerpt       TEXT,
  reading_time  TEXT,
  status        TEXT NOT NULL DEFAULT 'draft'
                CHECK (status IN ('published', 'scheduled', 'draft')),
  published_at  TEXT,
  scheduled_at  TEXT,
  seo           TEXT,              -- JSON string: metaTitle, metaDescription,
                                   -- keywords, aiTargetQuery, aiKeyTakeaways[]
  content       TEXT NOT NULL DEFAULT '',  -- markdown artikel
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_articles_status_published
  ON articles (status, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_articles_created
  ON articles (created_at DESC);

-- ------------------------------------------------------------------------------
-- 2. KOMENTAR ARTIKEL
--    Bentuk data mengikuti addArticleComment() di src/data/ppknData.js.
--    Tambahan kolom reply_author_role: di JS, balasan menyimpan authorRole
--    ("Pendidik PPKn SMP"); di skema Supabase lama kolom ini tidak ada.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS article_comments (
  id                TEXT PRIMARY KEY,
  article_slug      TEXT NOT NULL,
  article_title     TEXT,
  author_name       TEXT NOT NULL,
  content           TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'Menunggu Balasan',
  created_at        TEXT NOT NULL,
  reply_author      TEXT,
  reply_author_role TEXT,
  reply_content     TEXT,
  replied_at        TEXT
);

CREATE INDEX IF NOT EXISTS idx_comments_article_slug
  ON article_comments (article_slug, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_created
  ON article_comments (created_at DESC);

-- ------------------------------------------------------------------------------
-- 3. KONSULTASI ("Sapa Bu Riska" / Kotak Masuk)
--    Bentuk data mengikuti skema Supabase lama (consultations) + seed
--    getStoredConsultations() di ppknData.js.
--    Status yang dipakai aplikasi: 'Belum Dibaca' | 'Dalam Proses' |
--    'Sudah Dibalas' (lihat InquiriesManagerTab). Sengaja TANPA CHECK supaya
--    tidak mengunci bila admin menambah status baru.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS consultations (
  id            TEXT PRIMARY KEY,
  student_name  TEXT NOT NULL,
  grade         TEXT,
  contact       TEXT,
  message       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'Belum Dibaca',
  created_at    TEXT NOT NULL,
  -- Kolom balasan disiapkan untuk perbaikan alur balasan admin berikutnya.
  -- Saat ini InquiriesManagerTab TIDAK menyimpan teks balasan ke mana pun
  -- (hanya mengubah status menjadi 'Selesai'), jadi kolom ini belum dipakai.
  reply_content TEXT,
  reply_author  TEXT,
  replied_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_consultations_created
  ON consultations (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_consultations_status
  ON consultations (status, created_at DESC);

-- ------------------------------------------------------------------------------
-- 4. LEADERBOARD KUIS
--    Bentuk data mengikuti defaultLeaderboard di ppknData.js + skema Supabase
--    lama. `rank` TIDAK disimpan — rank dihitung dari urutan skor
--    (ORDER BY score DESC) saat dibaca, sama seperti sekarang.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS leaderboard (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  grade      TEXT,
  school     TEXT,
  score      INTEGER NOT NULL DEFAULT 0,
  badge      TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_leaderboard_score
  ON leaderboard (score DESC);

-- ==============================================================================
-- SEED DATA (data bawaan yang sama dengan yang tampil di website sekarang)
-- ==============================================================================

-- Leaderboard bawaan (6 baris, sama dengan defaultLeaderboard)
INSERT OR IGNORE INTO leaderboard (id, name, grade, school, score, badge, created_at) VALUES
  ('lb-seed-1', 'Ahmad Farhan',      'Kelas 8B', 'SMPN 1', 980, 'Pilar Negara',       '2026-09-01T08:00:00.000Z'),
  ('lb-seed-2', 'Nayla Putri Kirana', 'Kelas 9A', 'SMPN 3', 940, 'Ksatria Konstitusi', '2026-09-01T08:00:00.000Z'),
  ('lb-seed-3', 'Bima Arya Wijaya',   'Kelas 7C', 'SMPN 2', 910, 'Duta Bhinneka',       '2026-09-01T08:00:00.000Z'),
  ('lb-seed-4', 'Siti Rahmawati',     'Kelas 8A', 'SMPN 1', 870, 'Siswa Teladan',       '2026-09-01T08:00:00.000Z'),
  ('lb-seed-5', 'Kevin Jonathan',     'Kelas 9C', 'SMPN 4', 850, 'Pelajar Pancasila',   '2026-09-01T08:00:00.000Z'),
  ('lb-seed-6', 'Dewi Sekar Ayu',     'Kelas 7A', 'SMPN 1', 820, 'Pelajar Pancasila',   '2026-09-01T08:00:00.000Z');

-- Komentar artikel bawaan (3 baris, sama dengan defaultArticleComments).
-- Perhatian: kolom reply dipisah menjadi reply_author / reply_author_role /
-- reply_content / replied_at. Slug di seed mengikuti data di ppknData.js
-- (catatan: slug contoh ini tidak cocok dengan slug 4 artikel bawaan —
-- begitu pula di data aslinya — jadi dibiarkan apa adanya, bukan diperbaiki).
INSERT OR IGNORE INTO article_comments
  (id, article_slug, article_title, author_name, content, status, created_at,
   reply_author, reply_author_role, reply_content, replied_at) VALUES
  ('comm-1', 'membumikan-pancasila-di-era-digital-panduan-etika-berinternet-siswa-smp',
   'Membumikan Pancasila di Era Digital: Panduan Etika Berinternet Siswa SMP',
   'Farhan Maulana (Siswa Kelas 8B)',
   'Penjelasan mengenai pengamalan Sila ke-2 di media sosial sangat mengena Bu. Terkadang di grup chat kelas suka ada yang saling ledek berlebihan sampai menyinggung perasaan, sekarang saya jadi lebih paham pentingnya kesantunan siber.',
   'Dibalas', '2026-09-20T08:00:00.000Z',
   'Riska Puspita, S.Pd.', 'Pendidik PPKn SMP',
   'Terima kasih Farhan! Hebat sekali refleksinya. Menjaga ketikan dan saling menghormati di grup kelas adalah bukti nyata Pelajar Pancasila sejati. Terus tularkan teladan baik ini ke kelasmu ya!',
   '2026-09-20T16:00:00.000Z'),
  ('comm-2', 'menghidupkan-semangat-gotong-royong-lewat-proyek-p5-di-sekolah',
   'Menghidupkan Semangat Gotong Royong Lewat Proyek P5 di Sekolah',
   'Nayla Putri Kirana (Siswa Kelas 7A)',
   'Bu Riska, untuk gelar karya proyek P5 bertema Bhinneka Tunggal Ika nanti, apakah kelompok kami diperbolehkan membuat video dokumenter wawancara kerukunan antarumat beragama di lingkungan sekitar sekolah?',
   'Menunggu Balasan', '2026-09-21T08:00:00.000Z',
   NULL, NULL, NULL, NULL),
  ('comm-3', 'membumikan-pancasila-di-era-digital-panduan-etika-berinternet-siswa-smp',
   'Membumikan Pancasila di Era Digital: Panduan Etika Berinternet Siswa SMP',
   'Pak Hendra (Guru PPKn SMP)',
   'Materi dan infografisnya sangat terstruktur dan aplikatif untuk anak didik zaman sekarang Bu Riska. Izin saya jadikan referensi diskusi di kelas kami ya.',
   'Dibalas', '2026-09-19T08:00:00.000Z',
   'Riska Puspita, S.Pd.', 'Pendidik PPKn SMP',
   'Dengan senang hati Pak Hendra, silakan digunakan seluas-luasnya untuk kebaikan pembelajaran peserta didik kita bersama. Salam hangat sesama pengabdi pendidikan!',
   '2026-09-19T12:00:00.000Z');

-- ------------------------------------------------------------------------------
-- VERIFIKASI (jalankan setelah Execute; hasilnya harus 4 baris):
--   SELECT 'articles' AS tabel, COUNT(*) AS jumlah FROM articles
--   UNION ALL SELECT 'article_comments', COUNT(*) FROM article_comments
--   UNION ALL SELECT 'consultations', COUNT(*) FROM consultations
--   UNION ALL SELECT 'leaderboard', COUNT(*) FROM leaderboard;
-- Harapan awal: articles 0, article_comments 3, consultations 0, leaderboard 6.
-- (articles menjadi 4+ setelah seed lewat POST /api/articles/sync dari admin.)
-- ------------------------------------------------------------------------------
