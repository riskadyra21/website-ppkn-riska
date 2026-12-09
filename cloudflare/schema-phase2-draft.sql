-- ==============================================================================
-- DRAF — SKEMA D1 FASE 2 (RENCANA SAJA, JANGAN DIJALANKAN DULU)
-- ==============================================================================
-- Koleksi-koleksi di bawah ini MASIH localStorage di fase 1 dan sengaja TIDAK
-- dibuatkan tabel dulu, karena masing-masing punya catatan yang harus
-- diputuskan bersama user sebelum dimigrasikan:
--
-- * profile / timeline: berisi foto profil sebagai dataURL base64 (besar,
--   tidak cocok disimpan sebagai TEXT di D1; foto sudah benar sebagai file
--   public/foto-profil.jpg). Profil cukup jadi 1 baris JSON.
-- * questions (bank soal interaktif): dipakai kuis; bentuk options = JSON.
-- * bank_soal_downloads: downloadUrl semua masih '#download' (file soal
--   belum ada) — migrasi percuma sebelum file soal asli tersedia.
-- * digital_products: harga/penjualan; hati-hati, data penjualan sensitif.
-- * portfolio (p5Projects + modules + certificates): bentuk bersarang.
-- * page_settings: 1 objek JSON besar (pengaturan tampilan + kontak).
--
-- Bila fase 2 disetujui, pola yang dipakai sama seperti fase 1: satu tabel
-- per koleksi, kolom JSON TEXT untuk struktur bersarang, endpoint Worker
-- menyusul. Draf di bawah ini hanya kerangka — HARUS ditinjau ulang saat
-- eksekusi fase 2, jangan dianggap final.
-- ==============================================================================

-- Profil guru (1 baris, id selalu 'teacher')
CREATE TABLE IF NOT EXISTS teacher_profile (
  id         TEXT PRIMARY KEY,   -- selalu 'teacher'
  data       TEXT NOT NULL,      -- JSON: seluruh objek teacherProfile KECUALI avatarUrl (file)
  updated_at TEXT NOT NULL
);

-- Timeline perjalanan guru (array -> baris per item)
CREATE TABLE IF NOT EXISTS teacher_timeline (
  id          TEXT PRIMARY KEY,
  year        TEXT,
  title       TEXT NOT NULL,
  subtitle    TEXT,
  description TEXT,
  tag         TEXT,
  icon        TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

-- Bank soal interaktif / kuis berwaktu (options = JSON array)
CREATE TABLE IF NOT EXISTS questions (
  id          TEXT PRIMARY KEY,
  grade       TEXT,
  topic       TEXT,
  question    TEXT NOT NULL,
  options     TEXT NOT NULL,     -- JSON array
  answer      INTEGER NOT NULL,  -- indeks jawaban benar
  explanation TEXT,
  created_at  TEXT NOT NULL
);

-- Katalog bank soal unduhan (CATATAN: downloadUrl masih '#download';
-- isi dulu dengan URL file asli sebelum tabel ini dipakai publik)
CREATE TABLE IF NOT EXISTS bank_soal_downloads (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  grade         TEXT,
  semester      TEXT,
  format        TEXT,
  file_size     TEXT,
  download_url  TEXT,
  download_count INTEGER NOT NULL DEFAULT 0,
  rating        REAL,
  reviews       INTEGER NOT NULL DEFAULT 0
);

-- Produk digital
CREATE TABLE IF NOT EXISTS digital_products (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  category      TEXT,
  price         INTEGER NOT NULL DEFAULT 0,
  original_price INTEGER,
  rating        REAL,
  sales_count   INTEGER NOT NULL DEFAULT 0,
  badge         TEXT,
  thumbnail_text TEXT,
  color         TEXT,
  description   TEXT,
  features      TEXT,            -- JSON array
  created_at    TEXT NOT NULL
);

-- Portofolio P5 (proyek + modul; certificates = JSON array di tabel terpisah
-- atau digabung — diputuskan saat eksekusi)
CREATE TABLE IF NOT EXISTS portfolio_projects (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  theme       TEXT,
  date_info   TEXT,
  description TEXT,
  impact      TEXT,
  tag         TEXT,
  sort_order  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS portfolio_modules (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  grade         TEXT,
  format        TEXT,
  features      TEXT,
  download_note TEXT,
  sort_order    INTEGER NOT NULL DEFAULT 0
);

-- Pengaturan halaman (1 baris, id selalu 'site')
CREATE TABLE IF NOT EXISTS page_settings (
  id         TEXT PRIMARY KEY,   -- selalu 'site'
  data       TEXT NOT NULL,      -- JSON: seluruh objek defaultPageSettings
  updated_at TEXT NOT NULL
);
