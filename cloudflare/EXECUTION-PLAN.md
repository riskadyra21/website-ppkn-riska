# Rencana Eksekusi — Menyambungkan Website ke Cloudflare D1 (Fase 1)

**Status file kerja (9 Des 2026):** desain + kode selesai, BELUM di-push, BELUM dieksekusi di dashboard.
**Dasar kode:** `src/data/ppknData.js` dari GitHub HEAD `abb3c62` (foto profil `/foto-profil.jpg` + WA `6282215009626` sudah di dalamnya dan TIDAK diubah — patch bersifat aditif murni: 0 baris dihapus, 296 baris ditambah, sintaks terverifikasi esbuild).
**Database:** D1 `website-ppkn-riska`, ID `212d9081-8fdc-4a28-9113-79737d9af030`, akun Cloudflare `Riska.dyra21@gmail.com`, masih 0 tabel.

File kerja (semua di `cloudflare/` dalam salinan lokal repo):
- `schema-phase1.sql` — DDL + seed leaderboard/komentar (dijalankan di konsol D1)
- `worker.js` — Worker API (lapisan di depan D1)
- `wrangler.toml` — konfigurasi Worker + binding D1
- `schema-phase2-draft.sql` — DRAF fase 2, JANGAN dijalankan
- `EXECUTION-PLAN.md` — file ini

---

## Langkah 1 — Buat tabel di D1 (browser, dashboard Cloudflare)

1. Buka tab Cloudflare yang sudah login (`Riska.dyra21@gmail.com`).
2. Workers & Pages → D1 → klik database `website-ppkn-riska` → tab **Console**.
3. Salin SELURUH isi `cloudflare/schema-phase1.sql`, tempel, klik **Execute**.
4. Verifikasi dengan query ini di konsol yang sama:
   ```sql
   SELECT 'articles' AS tabel, COUNT(*) AS jumlah FROM articles
   UNION ALL SELECT 'article_comments', COUNT(*) FROM article_comments
   UNION ALL SELECT 'consultations', COUNT(*) FROM consultations
   UNION ALL SELECT 'leaderboard', COUNT(*) FROM leaderboard;
   ```
   **Harapan:** articles `0`, article_comments `3`, consultations `0`, leaderboard `6`.
   Bila ada error, JANGAN lanjut — catat pesan errornya.

## Langkah 2 — Buat token admin (sekali saja, jangan ditulis di mana pun)

1. Di perangkat yang sama, jalankan di terminal:
   ```bash
   openssl rand -hex 32
   ```
   Salin hasilnya — itulah `ADMIN_TOKEN`. Simpan sementara di password manager user.
2. Token ini akan dimasukkan di **dua tempat saja**:
   - Secret Worker (Langkah 3).
   - Browser admin, lewat UI website (Langkah 5) — tersimpan di localStorage browser admin sebagai `d1_admin_token`, TIDAK PERNAH masuk repo/kode.

## Langkah 3 — Deploy Worker (browser dashboard ATAU terminal)

**Opsi A — lewat terminal (lebih cepat):**
```bash
cd cloudflare
npx wrangler login        # bila belum login
npx wrangler secret put ADMIN_TOKEN   # tempel token dari Langkah 2
npx wrangler deploy
```
Catat URL Worker yang tampil, mis. `https://ruang-ppkn-api.<subdomain>.workers.dev`.

**Opsi B — lewat dashboard (tanpa terminal):**
Workers & Pages → Create → Create Worker → nama `ruang-ppkn-api` → Deploy → Edit Code → tempel isi `worker.js` → Deploy.
Lalu Settings → Variables → **D1 Database Bindings** → Add binding: Variable name `DB`, pilih database `website-ppkn-riska` → Deploy lagi.
Lalu Settings → Variables → **Secrets** → Add secret: `ADMIN_TOKEN` = token Langkah 2 → Save → Deploy lagi.
Catat URL Worker dari halaman Worker.

**Verifikasi:** buka `<URL_WORKER>/api/health` di browser — harus menjawab `{"ok":true,"articles":0}`.

## Langkah 4 — Isi URL Worker ke Vercel (tanpa token!)

1. Vercel → project `website-ppkn-riska` (tim Riska Puspita) → Settings → Environment Variables.
2. Tambah: `VITE_D1_API_URL` = URL Worker dari Langkah 3. Terapkan ke **Production**.
3. JANGAN menambahkan token apa pun di sini — `VITE_*` ikut terkirim ke semua pengunjung.
4. Redeploy tidak diperlukan di langkah ini (deploy ulang terjadi di Langkah 6 bersama push kode).

## Langkah 5 — Masukkan token admin lewat UI website

Setelah Langkah 6 (deploy dengan kode baru), di browser admin:
1. Login admin → buka modal pengaturan Supabase (tombol pengaturan database di dashboard).
2. Tambahkan satu field input **"Token Admin D1"** di `src/components/admin/SupabaseModal.jsx` (cuplikan di bawah, di bawah field kredensial Supabase yang sudah ada) — atau, bila mau paling cepat, jalankan sekali di console browser admin:
   ```js
   localStorage.setItem('d1_admin_token', '<TOKEN_Langkah_2>')
   ```
   lalu refresh. (Cara console hanya untuk sekali jalan; field UI tetap disarankan supaya token bisa diganti tanpa console.)
3. Cuplikan field UI (di dalam form kredensial modal, dekat tombol Simpan):
   ```jsx
   import { setD1AdminToken } from '../../data/ppknData';
   const [d1Token, setD1Token] = useState(() => localStorage.getItem('d1_admin_token') || '');
   {/* di dalam form, di bawah input Supabase key: */}
   <label>Token Admin D1 (Cloudflare)</label>
   <input type="password" value={d1Token} onChange={(e) => setD1Token(e.target.value)}
     placeholder="Token dari wrangler secret (ADMIN_TOKEN)" />
   {/* di handler Simpan, bersama setSupabaseCredentials(url, key): */}
   setD1AdminToken(d1Token);
   ```

## Langkah 6 — Push kode + wiring halaman (GitHub + Vercel auto-deploy)

**6a. Push file yang sudah disiapkan (jangan edit ulang isinya):**
- `src/data/ppknData.js` (sudah dipatch, berbasis HEAD `abb3c62`) — via GitHub MCP `create_or_update_file`.
- Folder `cloudflare/` (`worker.js`, `wrangler.toml`, `schema-phase1.sql`, `schema-phase2-draft.sql`, `EXECUTION-PLAN.md`) — boleh ikut di-push sebagai dokumentasi (tidak ada secret di dalamnya; periksa ulang sebelum push).

**6b. Wiring halaman (edit kecil, wajib supaya data D1 tampil; cuplikan persis di bawah):**

1. **`src/pages/ArticlesPage.jsx`** — daftar artikel harus diperbarui saat sync latar selesai (saat ini `const allArticles = getStoredArticles()` dibaca sekali saat render):
   ```jsx
   import React, { useState, useEffect } from 'react';
   // ...
   const [allArticles, setAllArticles] = useState(() => getStoredArticles());
   useEffect(() => {
     const refresh = () => setAllArticles(getStoredArticles());
     window.addEventListener('articles-updated', refresh);
     return () => window.removeEventListener('articles-updated', refresh);
   }, []);
   ```
2. **`src/pages/ArticleDetailPage.jsx`** — pola yang sama untuk `allArticles` (baris 139); file ini sudah mengimpor `useEffect`.
3. **`src/pages/HomePage.jsx`** — `const articles = getStoredArticles().slice(0, 3)` → ubah ke state + listener `articles-updated` yang sama.
4. **`src/components/ArticleCommentsSection.jsx`** dan **`src/pages/admin/AdminDashboard.jsx`** — ganti pemanggilan `syncArticleCommentsFromSupabase()` menjadi `syncArticleComments()` (pembungkus baru yang mengutamakan D1 bila terkonfigurasi).
5. **`src/pages/ContactPage.jsx`** — setelah baris `saveStoredConsultations([newInquiry, ...existing]);` tambahkan:
   ```jsx
   submitConsultationToD1({ ...newInquiry, created_at: new Date().toISOString() }).catch(() => {});
   ```
   dan tambahkan `submitConsultationToD1` ke import dari `../data/ppknData`.
6. **`src/components/ContactSection.jsx`** — di kedua cabang (Supabase dan fallback lokal), setelah data tersimpan tambahkan:
   ```jsx
   submitConsultationToD1({ id: `inq-${Date.now()}`, student_name: studentName.trim(), grade: studentGrade, contact: contactInfo.trim() || 'Tidak dicantumkan', message: message.trim(), status: 'Belum Dibaca' }).catch(() => {});
   ```
7. **`src/components/QuizArena.jsx`** — di `handleSubmitScore`, setelah `localStorage.setItem('local_leaderboard', ...)` tambahkan:
   ```jsx
   submitLeaderboardScoreToD1({ name: studentName.trim(), grade: studentGrade, school: 'SMP', score, badge }).catch(() => {});
   ```
   dan tambahkan importnya dari `../data/ppknData`.
8. **`src/components/GamificationZone.jsx`** — di `loadLeaderboardData`, sebelum blok `// Fallback Local Storage`, tambahkan:
   ```jsx
   const fromD1 = await syncLeaderboardFromD1();
   if (fromD1 && fromD1.length > 0) { setLeaderboardList(fromD1); setIsLoadingLeaderboard(false); return; }
   ```
   dan tambahkan `syncLeaderboardFromD1` ke import dari `../data/ppknData`.

**6c. Tunggu auto-deploy Vercel selesai** (push ke `main` memicu deploy). Pastikan build sukses dan `VITE_D1_API_URL` sudah terisi sebelum deploy ini (Langkah 4).

## Langkah 7 — Seed artikel bawaan ke D1 (sekali saja, dari browser admin)

1. Di browser admin (yang sudah login dan sudah mengisi token D1 di Langkah 5), buka website.
2. Buka panel admin → **Artikel & SEO AI** → buka satu artikel lalu klik **Simpan** (tanpa mengubah isi) — `saveStoredArticles` akan mengirim SELURUH array artikel ke `POST /api/articles/sync`.
   - Alternatif bila tidak mau menyentuh artikel: jalankan sekali di console browser admin:
     ```js
     const a = JSON.parse(localStorage.getItem('admin_custom_articles') || 'null');
     ```
     lalu kirim manual — TIDAK disarankan; cara panel admin di atas sudah cukup.
3. Verifikasi di konsol D1:
   ```sql
   SELECT COUNT(*) FROM articles;  -- harapan: 4 (artikel bawaan)
   SELECT slug, status FROM articles;
   ```

## Langkah 8 — Verifikasi end-to-end (checklist)

- [ ] `GET <URL_WORKER>/api/health` → `{"ok":true,...}`.
- [ ] `GET <URL_WORKER>/api/articles` (tanpa token) → 4 artikel published/terjadwal-lewat; `draft` TIDAK muncul.
- [ ] `GET https://website-ppkn-riska-tau.vercel.app/foto-profil.jpg` tetap 200 (foto tidak terganggu).
- [ ] Browser bersih (tanpa localStorage admin): beranda + `/artikel` menampilkan 4 artikel bawaan; foto profil tampil.
- [ ] **Uji artikel harian:** di admin, buat artikel tes (judul mis. `TES D1 — hapus setelah verifikasi`, status `published`, isi satu paragraf) → Simpan → cek di konsol D1: `SELECT id, slug, status FROM articles WHERE slug LIKE 'tes-d1%';` harus ada 1 baris → buka `/artikel` di browser bersih: artikel tes TAMPIL → hapus artikel tes dari admin → cek D1: baris hilang → browser bersih: artikel hilang.
- [ ] **Uji komentar:** di browser bersih, kirim komentar di artikel → cek D1: `SELECT COUNT(*) FROM article_comments WHERE article_slug = '<slug>';` bertambah → balas dari admin → komentar tampil dengan balasan di browser bersih.
- [ ] **Uji konsultasi:** kirim form di `/kontak` (browser bersih) → cek D1: `SELECT * FROM consultations ORDER BY created_at DESC LIMIT 1;` ada → cek Kotak Masuk admin: pesan tampil.
- [ ] **Uji leaderboard:** mainkan kuis, kirim skor → cek D1: `SELECT * FROM leaderboard ORDER BY score DESC LIMIT 3;` → refresh zona gamifikasi: skor tampil.
- [ ] **Uji fallback (penting):** matikan sementara Worker (atau hapus `VITE_D1_API_URL` di Vercel + redeploy) → website tetap tampil normal dari cache/default lokal, tanpa halaman error. (Lalu kembalikan.)

## Rollback (bila ada masalah)

- Hapus `VITE_D1_API_URL` di Vercel → redeploy → website kembali 100% localStorage seperti sebelum fase 1 (kode D1 tidak aktif bila URL kosong).
- Data di D1 tetap tersimpan dan tidak hilang; bisa disambungkan lagi kapan saja.
- Jangan hapus database D1 atau Worker-nya saat rollback — keduanya tidak memengaruhi website bila URL dicabut.

## Keputusan desain yang sudah diambil (tidak perlu ditanya lagi)

- Waktu disimpan sebagai TEXT ISO 8601 (sama seperti kode sekarang).
- `seo` artikel disimpan sebagai TEXT JSON string.
- `rank` leaderboard dihitung saat dibaca (`ORDER BY score DESC`), bukan disimpan.
- Artikel `draft`/`scheduled` yang belum waktunya TIDAK bisa dibuka publik via URL langsung (perilaku lama yang membiarkan draft dibuka lewat slug dianggap celah dan diperbaiki di Worker).
- Bulk sync artikel memakai semantik "array admin adalah sumber kebenaran" (upsert + hapus yang tidak ada di array).

## Pertanyaan yang masih perlu jawaban user (bukan blocker fase 1)

1. **Alur balasan konsultasi:** saat ini teks balasan admin TIDAK disimpan di mana pun (hanya status berubah jadi `Selesai`). Kolom `reply_content`/`reply_author`/`replied_at` sudah disiapkan di tabel `consultations`. Apakah balasan admin nantinya harus tersimpan + terkirim ke murid (via apa — WA/email)? Jawaban ini menentukan wiring `InquiriesManagerTab` di fase berikut.
2. **Inkonsistensi `grade` konsultasi:** form `/kontak` mengisi `grade` dengan PERAN (`Guru PPKn`, `Orang Tua Siswa`, ...), sedangkan form beranda mengisi `grade` dengan KELAS (`Kelas 7/8/9`). Di D1 keduanya disimpan apa adanya. Apakah perlu dipisah menjadi dua kolom (`grade` + `role`)? Bila ya, ubah formnya dulu sebelum data menumpuk.
3. **Status konsultasi:** tiga nilai beredar (`Belum Dibaca`, `Menunggu Balasan Bu Riska`, tanpa status). Filter admin memakai `Belum Dibaca | Dalam Proses | Selesai`. Diseragamkan ke mana? Usulan: `Belum Dibaca` (baru) → `Dalam Proses` → `Selesai`.
4. **`LeaderboardManagerTab` yatim:** komponen admin leaderboard tidak terpasang di dashboard. Apakah perlu dipasang (supaya admin bisa hapus/tambah skor manual)? Bila ya, hubungkan ke endpoint D1 yang sudah ada (`DELETE /api/leaderboard/:id`, tambah manual lewat `POST /api/leaderboard`).
5. **Foto cover artikel:** upload cover di admin menyimpan dataURL base64 (maks 3 MB) di `coverImage`. Bila artikel harian memakai foto besar, baris artikel membengkak dan sync melambat. Apakah cover sebaiknya diunggah sebagai file (mis. Cloudflare R2 / repo `public/`) di fase berikut?
