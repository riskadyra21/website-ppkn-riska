import { supabase, isConfigured } from '../lib/supabaseClient';

// ==============================================================================
// LAPISAN API CLOUDFLARE D1 (WORKER) — FASE 1
// ==============================================================================
// Website ini sekarang memakai database Cloudflare D1 `website-ppkn-riska`
// lewat Worker API (lihat folder cloudflare/: worker.js + wrangler.toml).
// Browser pengunjung tidak bisa mengakses D1 langsung, jadi semua baca/tulis
// data di bawah ini lewat Worker.
//
// KONFIGURASI (di Vercel: Project Settings > Environment Variables):
//   VITE_D1_API_URL = URL Worker, mis. https://ruang-ppkn-api.<subdomain>.workers.dev
//   (URL ini BOLEH publik — Worker-lah yang menjaga datanya.)
//   Token admin TIDAK BOLEH dimasukkan ke env VITE_* (itu ikut terkirim ke
//   semua pengunjung!). Token admin disimpan di localStorage browser admin
//   (key `d1_admin_token`) lewat setD1AdminToken(), dan di secret Worker.
//
// POLA: localStorage tetap menjadi cache sinkron (semua getStored* tetap
// sinkron seperti sebelumnya, supaya tidak ada komponen yang harus diubah),
// D1 menjadi sumber kebenaran. Setiap simpan admin juga dikirim ke D1
// (best-effort: bila API tidak terjangkau, data lokal tetap tersimpan dan
// tidak ada error yang dilempar ke pengguna).
// ==============================================================================

const D1_API_URL =
  (typeof import.meta !== 'undefined' &&
    import.meta.env &&
    import.meta.env.VITE_D1_API_URL) ||
  '';
const D1_ADMIN_TOKEN_KEY = 'd1_admin_token';

export function isD1Configured() {
  return typeof window !== 'undefined' && Boolean(D1_API_URL);
}

function getD1AdminToken() {
  if (typeof window === 'undefined') return '';
  try {
    return localStorage.getItem(D1_ADMIN_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

// Simpan token admin D1 di browser ini saja (dipanggil sekali dari UI admin).
// Token TIDAK PERNAH ditulis ke repo/kode.
export function setD1AdminToken(token) {
  if (typeof window === 'undefined') return;
  try {
    if (token && String(token).trim()) {
      localStorage.setItem(D1_ADMIN_TOKEN_KEY, String(token).trim());
    } else {
      localStorage.removeItem(D1_ADMIN_TOKEN_KEY);
    }
  } catch {
    // abaikan bila localStorage tidak tersedia
  }
}

// Panggil API Worker. Mengembalikan null (bukan throw) bila API belum
// dikonfigurasi, token admin belum diisi, atau API tidak terjangkau —
// pemanggil selalu jatuh ke data lokal.
async function d1Fetch(path, { method = 'GET', body, admin = false } = {}) {
  if (!isD1Configured()) return null;
  const headers = { 'Content-Type': 'application/json' };
  if (admin) {
    const token = getD1AdminToken();
    if (!token) return null;
    headers.Authorization = `Bearer ${token}`;
  }
  try {
    const res = await fetch(`${D1_API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Cek cepat apakah Worker + D1 bisa dihubungi (dipakai status di admin).
export async function checkD1Connection() {
  if (!isD1Configured()) return false;
  const res = await d1Fetch('/api/health');
  return Boolean(res && res.ok);
}

// --- Artikel <-> D1 ---------------------------------------------------------

let d1ArticlesSyncStarted = false;
let d1ArticlesSyncInFlight = null;

// Tulis cache artikel lokal TANPA memicu sync balik ke D1 (mencegah loop).
function writeArticlesCache(articles) {
  if (typeof window === 'undefined') return;
  localStorage.setItem('admin_custom_articles', JSON.stringify(articles));
  window.dispatchEvent(new CustomEvent('articles-updated', { detail: articles }));
}

// Ambil artikel dari D1 lalu gabungkan ke cache lokal (server menang untuk
// id yang sama; artikel lokal yang belum ada di server tetap dipertahankan).
export async function syncArticlesFromD1() {
  if (!isD1Configured()) return getStoredArticles();
  if (d1ArticlesSyncInFlight) return d1ArticlesSyncInFlight;
  d1ArticlesSyncInFlight = (async () => {
    try {
      const withToken = Boolean(getD1AdminToken());
      const data = await d1Fetch('/api/articles?limit=100', { admin: withToken });
      if (!data || !Array.isArray(data.articles)) return getStoredArticles();
      const server = data.articles;
      const serverIds = new Set(server.map((a) => a && a.id).filter(Boolean));
      const localOnly = getStoredArticles().filter((a) => a && a.id && !serverIds.has(a.id));
      // Artikel lokal yang belum tersinkron (mis. draf baru) tetap di depan,
      // sisanya mengikuti urutan server (published terbaru dulu).
      const merged = [...localOnly, ...server];
      writeArticlesCache(merged);
      return merged;
    } catch {
      return getStoredArticles();
    } finally {
      d1ArticlesSyncInFlight = null;
    }
  })();
  return d1ArticlesSyncInFlight;
}

// --- Komentar artikel <-> D1 -----------------------------------------------

export async function syncArticleCommentsFromD1() {
  if (!isD1Configured()) return getStoredArticleComments();
  const data = await d1Fetch('/api/comments?limit=200', { admin: Boolean(getD1AdminToken()) });
  if (!data || !Array.isArray(data.comments)) return getStoredArticleComments();
  const server = data.comments;
  const local = getStoredArticleComments();
  const map = new Map();
  local.forEach((c) => { if (c && c.id) map.set(c.id, c); });
  server.forEach((c) => { if (c && c.id) map.set(c.id, c); }); // server menang
  const merged = Array.from(map.values()).sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
  saveStoredArticleComments(merged);
  return merged;
}

// Pembungkus yang dipakai komponen: utamakan D1 bila terkonfigurasi,
// bila tidak, pakai jalur Supabase lama.
export async function syncArticleComments() {
  if (isD1Configured()) {
    const fromD1 = await syncArticleCommentsFromD1();
    if (fromD1) return fromD1;
  }
  return syncArticleCommentsFromSupabase();
}

// --- Konsultasi <-> D1 ------------------------------------------------------

export async function submitConsultationToD1(inquiry) {
  if (!isD1Configured() || !inquiry) return null;
  const data = await d1Fetch('/api/consultations', {
    method: 'POST',
    body: {
      id: inquiry.id,
      student_name: inquiry.student_name,
      grade: inquiry.grade,
      contact: inquiry.contact,
      message: inquiry.message,
      status: inquiry.status || 'Belum Dibaca',
      created_at: inquiry.created_at || null,
    },
  });
  return data ? data.consultation : null;
}

export async function syncConsultationsFromD1() {
  if (!isD1Configured() || !getD1AdminToken()) return getStoredConsultations();
  const data = await d1Fetch('/api/consultations?limit=100', { admin: true });
  if (!data || !Array.isArray(data.consultations)) return getStoredConsultations();
  const local = getStoredConsultations();
  const map = new Map();
  local.forEach((c) => { if (c && c.id) map.set(String(c.id), c); });
  data.consultations.forEach((c) => { if (c && c.id) map.set(String(c.id), c); });
  const merged = Array.from(map.values()).sort(
    (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)
  );
  if (typeof window !== 'undefined') {
    localStorage.setItem('local_consultations', JSON.stringify(merged));
    window.dispatchEvent(new CustomEvent('consultations-updated', { detail: merged }));
  }
  return merged;
}

// --- Leaderboard <-> D1 -----------------------------------------------------

export async function submitLeaderboardScoreToD1(entry) {
  if (!isD1Configured() || !entry) return null;
  return d1Fetch('/api/leaderboard', {
    method: 'POST',
    body: {
      name: entry.name,
      grade: entry.grade,
      school: entry.school || 'SMP',
      score: entry.score,
      badge: entry.badge,
    },
  });
}

export async function syncLeaderboardFromD1() {
  if (!isD1Configured()) return getStoredLeaderboard();
  const data = await d1Fetch('/api/leaderboard?limit=10');
  if (!data || !Array.isArray(data.leaderboard) || data.leaderboard.length === 0) {
    return getStoredLeaderboard();
  }
  if (typeof window !== 'undefined') {
    localStorage.setItem('local_leaderboard', JSON.stringify(data.leaderboard));
    window.dispatchEvent(new CustomEvent('leaderboard-updated', { detail: data.leaderboard }));
  }
  return data.leaderboard;
}

export const teacherProfile = {
  name: "Riska Puspita, S.Pd.",
  role: "Guru Mata Pelajaran PPKn SMP",
  school: "SMP Negeri 4 Cikarang Utara, Kabupaten Bekasi",
  avatarUrl: "/foto-profil.jpg",
  avatarZoom: 1,
  avatarX: 0,
  avatarY: 0,
  motto: "“Pancasila bukan sekadar untaian kata untuk dihafal saat upacara, melainkan denyut nadi dan panduan budi pekerti kita setiap hari.”",
  bio: "Halo anak-anak hebat dan rekan pendidik! Saya Riska Puspita, lahir di Tasikmalaya dan mengajar Pendidikan Pancasila dan Kewarganegaraan di SMP Negeri 4 Cikarang Utara, Kabupaten Bekasi. Saya lulusan S1 Pendidikan Kewarganegaraan UPI dengan predikat cumlaude dan program PPG, serta penulis 13 karya antologi. Di ruang belajar digital ini, saya ingin mengajak kalian menjelajahi indahnya keberagaman Indonesia, memahami hak dan kewajiban warga negara, serta menumbuhkan karakter Pelajar Pancasila yang tangguh, adil, dan berintegritas.",
  stats: [
    { label: "Tahun Mengabdi", value: "7+ Tahun" },
    { label: "Siswa Terbimbing", value: "1.200+" },
    { label: "Proyek P5 Terselenggara", value: "14 Proyek" },
    { label: "Modul Ajar Kreatif", value: "25+ Modul" },
  ],
  badges: [
    "Fasilitator Pembelajaran Mendalam Kabupaten Bekasi (2025)",
    "Pengurus MGMP Pendidikan Pancasila Kabupaten Bekasi, Bidang Kurikulum & Asesmen (2026–2030)",
    "Sahabat Teknologi Jawa Barat 2024",
  ],
  socials: {
    instagram: "https://www.instagram.com/buriskapkn",
    youtube: "https://www.youtube.com/@riska.puspita21",
    tiktok: "https://www.tiktok.com/@riska.puspita",
    email: "riska.dyra21@gmail.com",
    whatsapp: "https://wa.me/6282215009626"
  }
};

export const teacherTimeline = [
  {
    year: "2017",
    title: "Lulus Sarjana Pendidikan (S.Pd.) PPKn",
    subtitle: "Universitas Negeri Terkemuka",
    description: "Menyelesaikan studi dengan fokus riset pada metode pembelajaran kewarganegaraan berbasis kasus kontekstual (*Contextual Teaching and Learning*) untuk siswa tingkat remaja.",
    tag: "Akademik & Fondasi",
    icon: "GraduationCap"
  },
  {
    year: "2019",
    title: "Awal Pengabdian di Sekolah Menengah Pertama",
    subtitle: "Dedikasi Penuh untuk Karakter Remaja",
    description: "Mulai mengajar PPKn di jenjang SMP. Menggagas pojok 'Klinik Konstitusi Cilik' di mana siswa dapat berkonsultasi tentang tata tertib sekolah dan musyawarah kelas.",
    tag: "Pengabdian",
    icon: "HeartHandshake"
  },
  {
    year: "2021",
    title: "Pembina OSIS & Gerakan Sekolah Ramah Remaja",
    subtitle: "Kepemimpinan Demokrasi Siswa",
    description: "Mendampingi pemilihan ketua OSIS dengan sistem pemilu langsung yang mengadopsi prinsip Luber Jurdil, mengajarkan demokrasi langsung sejak usia SMP.",
    tag: "Kepemimpinan",
    icon: "Users"
  },
  {
    year: "2023",
    title: "Koordinator & Fasilitator Proyek P5",
    subtitle: "Implementasi Kurikulum Merdeka",
    description: "Memimpin proyek Profil Pelajar Pancasila tema 'Bhinneka Tunggal Ika' dan 'Suara Demokrasi', melibatkan lebih dari 300 siswa kelas 7 dan 8.",
    tag: "Inovasi Kurikulum",
    icon: "Award"
  },
  {
    year: "2024 - Sekarang",
    title: "Pelopor Portal Belajar PPKn Digital",
    subtitle: "Transformasi Pembelajaran Interaktif",
    description: "Mengembangkan media edukasi berbasis gamifikasi, kuis berwaktu, dan bank soal digital agar siswa SMP belajar konstitusi dengan antusias dan tanpa rasa jenuh.",
    tag: "Inovasi Masa Kini",
    icon: "Sparkles"
  }
];

export const questionBank = [
  {
    id: "q-7-1",
    grade: "7",
    topic: "Pancasila",
    question: "Dalam sidang BPUPKI pertama tanggal 1 Juni 1945, Ir. Soekarno menyampaikan gagasan tentang lima dasar negara yang kemudian dinamai Pancasila. Sikap para pendiri bangsa yang patut kita teladani saat proses perumusan tersebut adalah...",
    options: [
      "Mengutamakan kepentingan golongan masing-masing di atas segalanya",
      "Mengutamakan musyawarah untuk mufakat serta rela berkorban demi persatuan bangsa",
      "Memaksakan kehendak kelompok mayoritas agar keputusan cepat diambil",
      "Menolak pandangan anggota lain yang tidak sepaham"
    ],
    answer: 1,
    explanation: "Nilai luhur para pendiri bangsa saat merumuskan Pancasila adalah jiwa toleransi yang tinggi, mengutamakan musyawarah mufakat, dan mendahulukan persatuan bangsa di atas kepentingan pribadi atau golongan."
  },
  {
    id: "q-7-2",
    grade: "7",
    topic: "Norma & UUD 1945",
    question: "Di lingkungan sekolah, kamu melihat ada teman yang lupa mengembalikan buku perpustakaan padahal sudah lewat batas waktu. Norma yang paling relevan dengan situasi tersebut dan sanksi yang timbul adalah...",
    options: [
      "Norma agama dengan sanksi dikucilkan teman",
      "Norma kesopanan dengan sanksi hukuman penjara",
      "Norma hukum/aturan tata tertib sekolah dengan sanksi teguran atau denda keterlambatan",
      "Norma kesusilaan dengan sanksi pemanggilan oleh pihak kepolisian"
    ],
    answer: 2,
    explanation: "Tata tertib perpustakaan sekolah merupakan bagian dari norma hukum institusi/tata tertib yang memiliki aturan tertulis dan sanksi tegas berupa teguran atau denda sesuai ketentuan sekolah."
  },
  {
    id: "q-8-1",
    grade: "8",
    topic: "UUD NRI 1945",
    question: "Kedudukan Pembukaan UUD Negara Republik Indonesia Tahun 1945 memiliki sifat tetap dan tidak dapat diubah oleh siapapun, termasuk oleh MPR hasil pemilu, karena...",
    options: [
      "Memuat cita-cita luhur dan pokok kaidah fundamental berdirinya Negara Kesatuan Republik Indonesia",
      "Disusun dalam bahasa yang sangat sulit untuk diperbarui",
      "Tidak ada anggota dewan yang berani mengusulkan perubahannya",
      "Jumlah pasalnya terlalu sedikit dibandingkan batang tubuh UUD 1945"
    ],
    answer: 0,
    explanation: "Pembukaan UUD NRI 1945 memuat dasar filsafat negara (Pancasila), tujuan nasional, dan staatsfundamentalnorm (pokok kaidah negara yang fundamental). Mengubah Pembukaan berarti membubarkan negara proklamasi 17 Agustus 1945."
  },
  {
    id: "q-8-2",
    grade: "8",
    topic: "Bhinneka Tunggal Ika",
    question: "Sumpah Pemuda pada tanggal 28 Oktober 1928 menjadi tonggak bersejarah persatuan bangsa. Makna utama ikrar 'Menjunjung bahasa persatuan, bahasa Indonesia' bagi pelajar saat ini adalah...",
    options: [
      "Melarang penggunaan bahasa daerah sama sekali dalam pergaulan sehari-hari",
      "Menjadikan bahasa Indonesia sebagai alat pemersatu komunikasi antar suku tanpa melupakan bahasa daerah",
      "Hanya berkomunikasi menggunakan bahasa asing agar terlihat modern",
      "Menolak mempelajari bahasa internasional untuk menunjukkan nasionalisme"
    ],
    answer: 1,
    explanation: "Bahasa Indonesia adalah jembatan persatuan keberagaman suku di nusantara. Kita wajib bangga menggunakannya dengan baik dan benar, sekaligus tetap melestarikan bahasa daerah sebagai kekayaan budaya."
  },
  {
    id: "q-9-1",
    grade: "9",
    topic: "Pancasila",
    question: "Pancasila sebagai ideologi terbuka memiliki dimensi fleksibilitas, realitas, dan idealisme. Maksud dari dimensi fleksibilitas adalah...",
    options: [
      "Pancasila dapat diubah nilai-nilai dasarnya setiap pergantian presiden",
      "Pancasila mampu berinteraksi dan menyesuaikan diri dengan perkembangan zaman tanpa kehilangan nilai hakikinya",
      "Nilai-nilai Pancasila diambil seluruhnya dari ideologi negara-negara lain",
      "Pancasila boleh ditafsirkan bebas sesuai kepentingan pribadi masing-masing"
    ],
    answer: 1,
    explanation: "Dimensi fleksibilitas bermakna ideologi Pancasila memiliki keluwesan intelektual dan keterbukaan dalam menyerap inovasi kemajuan ilmu pengetahuan tanpa pernah mengubah nilai-nilai dasarnya yang abadi."
  },
  {
    id: "q-9-2",
    grade: "9",
    topic: "NKRI",
    question: "Upaya bela negara bukan hanya tugas TNI dan POLRI, melainkan hak dan kewajiban seluruh warga negara (Pasal 27 ayat 3 UUD NRI 1945). Wujud nyata bela negara yang paling tepat dilakukan oleh seorang pelajar SMP adalah...",
    options: [
      "Ikut serta dalam operasi militer perbatasan negara",
      "Belajar sungguh-sungguh, menaati tata tertib, dan menjaga kerukunan serta nama baik sekolah",
      "Membeli senjata mainan untuk berjaga-jaga di lingkungan rumah",
      "Mengabaikan tugas sekolah demi mengikuti aksi demonstrasi di jalanan"
    ],
    answer: 1,
    explanation: "Bagi pelajar, bentuk bela negara non-fisik diwujudkan melalui pengabdian sesuai profesi: tekun belajar, menjauhi narkoba, tidak terlibat perundungan (bullying), serta mengharumkan nama bangsa melalui prestasi."
  },
  {
    id: "q-9-3",
    grade: "9",
    topic: "Bhinneka Tunggal Ika",
    question: "Dalam masyarakat majemuk, sikap primordialisme dan etnosentrisme yang berlebihan dapat memicu disintegrasi bangsa. Cara paling efektif untuk menangkal sikap tersebut di sekolah adalah...",
    options: [
      "Hanya berteman akrab dengan kawan yang berasal dari satu daerah asal saja",
      "Mengadakan kegiatan kolaborasi antarseluruh siswa yang beragam serta membiasakan sikap empati lintas latar belakang",
      "Menghindari diskusi tentang kebudayaan daerah lain",
      "Membanding-bandingkan tarian daerah sendiri dengan tarian daerah kawan"
    ],
    answer: 1,
    explanation: "Kolaborasi positif dalam kegiatan belajar, proyek P5, dan interaksi sosial harian melatih siswa melihat keberagaman sebagai keindahan pelangi nusantara, bukan sebagai pemecah belah."
  }
];

export const timedQuizPool = [
  {
    id: "tq-1",
    question: "Siapakah tokoh yang mengusulkan rumusan dasar negara 'Peri Kebangsaan, Peri Kemanusiaan, Peri Ketuhanan, Peri Kerakyatan, dan Kesejahteraan Rakyat' pada 29 Mei 1945?",
    options: ["Mr. Soepomo", "Mr. Mohammad Yamin", "Ir. Soekarno", "Drs. Mohammad Hatta"],
    answer: 1,
    points: 20
  },
  {
    id: "tq-2",
    question: "Sila kedua Pancasila, 'Kemanusiaan yang Adil dan Beradab', dilambangkan dengan simbol...",
    options: ["Bintang Emas", "Pohon Beringin", "Rantai Emas Berbentuk Bulat dan Persegi", "Kepala Banteng"],
    answer: 2,
    points: 20
  },
  {
    id: "tq-3",
    question: "Pasal dalam UUD NRI 1945 yang menegaskan bahwa 'Negara Indonesia adalah negara hukum' termaktub dalam...",
    options: ["Pasal 1 ayat (1)", "Pasal 1 ayat (2)", "Pasal 1 ayat (3)", "Pasal 2 ayat (1)"],
    answer: 2,
    points: 20
  },
  {
    id: "tq-4",
    question: "Perilaku yang mencerminkan pengamalan sila ke-3 Pancasila 'Persatuan Indonesia' dalam kehidupan bertetangga adalah...",
    options: [
      "Mengadakan ronda malam bersama dan gotong royong membersihkan saluran air",
      "Membunyikan musik keras saat tetangga sedang beribadah",
      "Hanya menyapa tetangga yang memiliki status sosial sama",
      "Menolak ikut kerja bakti dengan alasan sibuk bermain game"
    ],
    answer: 0,
    points: 20
  },
  {
    id: "tq-5",
    question: "Prinsip utama dalam musyawarah untuk mufakat sesuai sila ke-4 Pancasila adalah...",
    options: [
      "Keputusan diambil berdasarkan siapa yang bicaranya paling lantang",
      "Mengutamakan kepentingan bersama dengan akal sehat dan hati nurani yang luhur",
      "Memaksakan pandangan pribadi sampai orang lain menyerah",
      "Menerima keputusan hanya jika sesuai dengan keinginan diri sendiri"
    ],
    answer: 1,
    points: 20
  }
];

export const pancasilaMatchingData = [
  {
    sila: 1,
    nama: "Ketuhanan Yang Maha Esa",
    simbol: "Bintang Emas",
    iconName: "Star",
    deskripsi: "Cahaya kerohanian yang dipancarkan Tuhan Yang Maha Esa kepada setiap insan manusia.",
    pengamalanSekolah: "Menghormati teman yang sedang beribadah atau berpuasa, tidak memaksakan keyakinan kepada orang lain."
  },
  {
    sila: 2,
    nama: "Kemanusiaan yang Adil dan Beradab",
    simbol: "Rantai Emas",
    iconName: "Link",
    deskripsi: "Mata rantai bulat (wanita) dan persegi (pria) yang saling bertautan melambangkan hubungan sesama manusia yang bersatu padu.",
    pengamalanSekolah: "Menolong teman yang terjatuh atau kesulitan, serta menjunjung tinggi sikap anti-perundungan (stop bullying)."
  },
  {
    sila: 3,
    nama: "Persatuan Indonesia",
    simbol: "Pohon Beringin",
    iconName: "TreePine",
    deskripsi: "Pohon besar berakar tunjang kuat tempat berteduh seluruh rakyat Indonesia yang majemuk dalam naungan satu bangsa.",
    pengamalanSekolah: "Berteman tanpa membeda-bedakan suku dan daerah, serta bangga menyanyikan lagu Indonesia Raya saat upacara."
  },
  {
    sila: 4,
    nama: "Kerakyatan yang Dipimpin oleh Hikmat Kebijaksanaan dalam Permusyawaratan/Perwakilan",
    simbol: "Kepala Banteng",
    iconName: "ShieldAlert",
    deskripsi: "Hewan sosial yang suka berkumpul, melambangkan budaya musyawarah saat mengambil keputusan bersama.",
    pengamalanSekolah: "Musyawarah pembagian jadwal piket kelas dan pemilihan pengurus kelas secara tertib dan sportif."
  },
  {
    sila: 5,
    nama: "Keadilan Sosial bagi Seluruh Rakyat Indonesia",
    simbol: "Padi dan Kapas",
    iconName: "Wheat",
    deskripsi: "Pangan (padi) dan sandang (kapas) sebagai kebutuhan pokok dasar demi terwujudnya kemakmuran merata.",
    pengamalanSekolah: "Menghargai hasil karya teman, gemar menabung, dan tidak bersikap boros maupun bergaya hidup pamer di sekolah."
  }
];

export const misiNusantaraCases = [
  {
    id: "misi-1",
    title: "Kasus Kantin: Membela Sahabat dari Diskriminasi",
    situation: "Saat jam istirahat di kantin, kamu mendengar sekelompok siswa menertawakan aksen bahasa daerah seorang siswa baru yang baru pindah dari daerah lain. Siswa baru tersebut terlihat sedih dan menunduk malu.",
    choices: [
      {
        text: "Ikut tertawa sebentar agar dianggap seru oleh teman-teman lain di kantin.",
        correct: false,
        scoreDelta: -10,
        feedback: "Tindakan ini menyakiti hati kawan dan melanggar prinsip kemanusiaan serta persatuan bangsa. Kita tidak boleh menjadi saksi pasif diskriminasi!"
      },
      {
        text: "Mendatangi siswa baru tersebut, mengajaknya duduk bersama dengan ramah, dan menegur teman-teman secara sopan bahwa keberagaman aksen adalah kekayaan nusantara.",
        correct: true,
        scoreDelta: 25,
        feedback: "Luar biasa! Kamu mengamalkan Sila ke-2 dan ke-3 secara nyata: memiliki empati tinggi dan menjaga martabat sesama anak bangsa."
      },
      {
        text: "Membiarkan saja karena merasa bukan urusan pribadi dan tidak ingin cari masalah.",
        correct: false,
        scoreDelta: 5,
        feedback: "Diam saat melihat ketidakadilan memang tidak menambah masalah langsung, namun Pelajar Pancasila sejati memiliki keberanian moral untuk peduli sesama."
      }
    ]
  },
  {
    id: "misi-2",
    title: "Dilema Ujian PPKn: Kertas Rahasia di Kolong Meja",
    situation: "Saat penilaian harian PPKn berlangsung, teman sebangkumu menyelipkan catatan sontekan ke atas mejamu dan memberi isyarat agar kamu ikut menyalinnya agar nilai kalian berdua sama-sama tinggi.",
    choices: [
      {
        text: "Segera menyalin jawaban agar nilai rapor aman dan tidak mengecewakan orang tua.",
        correct: false,
        scoreDelta: -15,
        feedback: "Nilai tinggi dari hasil ketidakjujuran tidak ada artinya. Integritas dan kejujuran adalah pilar utama seorang warga negara yang bermartabat!"
      },
      {
        text: "Menolak tawaran sontekan secara tegas namun tenang, mengembalikan kertasnya, dan tetap fokus mengerjakan soal sendiri dengan jujur.",
        correct: true,
        scoreDelta: 25,
        feedback: "Hebat! Kamu membuktikan integritas diri. Kejujuran saat ujian adalah latihan moral terpenting untuk mencegah korupsi di masa depan."
      },
      {
        text: "Menerima kertas sontekan tapi tidak dibaca, lalu ditaruh kembali saat guru melihat.",
        correct: false,
        scoreDelta: 0,
        feedback: "Sikap ragu-ragu dapat menimbulkan kesalahpahaman dan risiko ikut terseret tuduhan melanggar aturan ujian."
      }
    ]
  },
  {
    id: "misi-3",
    title: "Musyawarah P5: Perbedaan Pendapat Desain Stan",
    situation: "Kelompokmu sedang merancang stan Pameran Budaya P5. Terjadi perdebatan sengit antara dua anggota kelompok mengenai tema adat yang akan diangkat. Suasana mulai memanas dan keduanya enggan mengalah.",
    choices: [
      {
        text: "Mengajukan kompromi kreatif dengan menggabungkan elemen khas kedua budaya secara harmonis, lalu voting secara terbuka dan sportif jika diperlukan.",
        correct: true,
        scoreDelta: 25,
        feedback: "Tepat sekali! Jiwa musyawarah mufakat (Sila ke-4) mengutamakan solusi kolaboratif yang merangkul semua gagasan dengan kepala dingin."
      },
      {
        text: "Mendukung salah satu pihak yang paling kamu sukai agar pihak lawan kalah suara.",
        correct: false,
        scoreDelta: -5,
        feedback: "Memilih berdasarkan rasa suka pribadi bukan cerminan musyawarah yang bijaksana. Hendaknya keputusan didasarkan pada manfaat bersama."
      },
      {
        text: "Keluar dari kelompok dan meminta Bu Riska memindahkanmu ke kelompok lain.",
        correct: false,
        scoreDelta: -10,
        feedback: "Menghindari tantangan kerja sama tidak melatih kedewasaan. Masalah perbedaan pendapat harus diselesaikan bersama secara dewasa."
      }
    ]
  }
];

export const defaultLeaderboard = [
  { rank: 1, name: "Ahmad Farhan", grade: "Kelas 8B", score: 980, badge: "Pilar Negara", school: "SMPN 1" },
  { rank: 2, name: "Nayla Putri Kirana", grade: "Kelas 9A", score: 940, badge: "Ksatria Konstitusi", school: "SMPN 3" },
  { rank: 3, name: "Bima Arya Wijaya", grade: "Kelas 7C", score: 910, badge: "Duta Bhinneka", school: "SMPN 2" },
  { rank: 4, name: "Siti Rahmawati", grade: "Kelas 8A", score: 870, badge: "Siswa Teladan", school: "SMPN 1" },
  { rank: 5, name: "Kevin Jonathan", grade: "Kelas 9C", score: 850, badge: "Pelajar Pancasila", school: "SMPN 4" },
  { rank: 6, name: "Dewi Sekar Ayu", grade: "Kelas 7A", score: 820, badge: "Pelajar Pancasila", school: "SMPN 1" },
];

export const portfolioData = {
  p5Projects: [
    {
      id: "p5-1",
      title: "Gelar Karya Bhinneka: Festival Kuliner & Pakaian Adat Nusantara",
      theme: "Bhinneka Tunggal Ika",
      date: "Semester Ganjil 2023/2024",
      description: "Siswa kelas 7 dan 8 mengeksplorasi keanekaragaman budaya suku-suku di Indonesia melalui simulasi festival budaya mini, meracik kuliner tradisional dan menceritakan filosofi pakaian adat.",
      impact: "Meningkatkan penghargaan terhadap perbedaan budaya di kalangan 320 siswa SMP.",
      tag: "Proyek Kolaboratif"
    },
    {
      id: "p5-2",
      title: "Suara Demokrasi: Simulasi Pemilu OSIS Berbasis Asas Luber Jurdil",
      theme: "Suara Demokrasi",
      date: "Oktober 2023",
      description: "Edukasi proses pemilihan kepemimpinan sekolah lengkap dengan tahapan kampanye damai, debat visi-misi kandidat, hingga pemungutan suara berintegritas.",
      impact: "100% partisipasi pemilih pemula sekolah dengan pemahaman hak suara tanpa golput.",
      tag: "Pendidikan Politik Sehat"
    },
    {
      id: "p5-3",
      title: "Kearifan Lokal: Revitalisasi Permainan Tradisional Penguat Gotong Royong",
      theme: "Kearifan Lokal & Karakter",
      date: "Februari 2024",
      description: "Menghidupkan kembali permainan tradisional seperti Gobak Sodor, Bentengan, dan Egrang sebagai sarana melatih sportivitas dan interaksi tatap muka non-gadget.",
      impact: "Menurunkan kecanduan gawai saat jam istirahat dan merekatkan persahabatan antarkelas.",
      tag: "Pendidikan Karakter"
    }
  ],
  modules: [
    {
      id: "mod-1",
      title: "Modul Ajar PPKn Fase D: Meneladani Nilai Juang Perumus Pancasila",
      grade: "Kelas 7",
      format: "PDF (18 Halaman)",
      features: "Dilengkapi LKPD Berbasis Refleksi Cerita, Rubrik Penilaian Sikap, dan Rubrik Proyek Kelompok",
      downloadNote: "Dapat digunakan bebas oleh sesama rekan guru PPKn SMP se-Indonesia."
    },
    {
      id: "mod-2",
      title: "Modul Ajar: Menjunjung Kedaulatan Hukum & Tata Urutan Perundang-Undangan",
      grade: "Kelas 8",
      format: "PDF (22 Halaman)",
      features: "Studi Kasus Pelanggaran Norma Keseharian dan Simulasi Sidang Musyawarah Kelas",
      downloadNote: "Disusun sesuai capaian pembelajaran Kurikulum Merdeka terkini."
    },
    {
      id: "mod-3",
      title: "Panduan Penguatan Hak & Kewajiban Warga Negara Muda",
      grade: "Kelas 9",
      format: "PDF (16 Halaman)",
      features: "Bahan Literasi Konstitusi Digital & Lembar Analisis Berita Hoaks",
      downloadNote: "Membantu melatih nalar kritis siswa menghadapi arus informasi digital."
    }
  ],
  certificates: [
    "Sertifikat Pendidik Profesional Kemendikbudristek",
    "Pelatihan Fasilitator Pembelajaran Mendalam Kurikulum Merdeka",
    "Penghargaan Guru Inovator Konten Edukasi Interaktif Tingkat Kabupaten",
    "Bimtek Guru PPKn Penggerak Penguatan Karakter Profil Pelajar Pancasila"
  ]
};

// ==============================================================================
// HELPER STORAGE PERSISTENCE UNTUK ADMIN CMS
// ==============================================================================

export function getStoredQuestions() {
  if (typeof window === 'undefined') return questionBank;
  const raw = localStorage.getItem('admin_custom_questions');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return questionBank;
}

export function saveStoredQuestions(questions) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_custom_questions', JSON.stringify(questions));
  }
}

export function getStoredProfile() {
  if (typeof window === 'undefined') return teacherProfile;
  const raw = localStorage.getItem('admin_custom_profile');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      return {
        ...teacherProfile,
        ...parsed,
        avatarZoom: typeof parsed.avatarZoom === 'number' ? parsed.avatarZoom : 1,
        avatarX: typeof parsed.avatarX === 'number' ? parsed.avatarX : 0,
        avatarY: typeof parsed.avatarY === 'number' ? parsed.avatarY : 0,
      };
    } catch {
      // fallback
    }
  }
  return teacherProfile;
}

export function saveStoredProfile(profile) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_custom_profile', JSON.stringify(profile));
    window.dispatchEvent(new CustomEvent('teacher-profile-updated', { detail: profile }));
  }
}

export function getStoredTimeline() {
  if (typeof window === 'undefined') return teacherTimeline;
  const raw = localStorage.getItem('admin_custom_timeline');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return teacherTimeline;
}

export function saveStoredTimeline(timeline) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_custom_timeline', JSON.stringify(timeline));
  }
}

export function getStoredPortfolio() {
  if (typeof window === 'undefined') return portfolioData;
  const raw = localStorage.getItem('admin_custom_portfolio');
  if (raw) {
    try {
      return JSON.parse(raw);
    } catch {
      // fallback
    }
  }
  return portfolioData;
}

export function saveStoredPortfolio(portfolio) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_custom_portfolio', JSON.stringify(portfolio));
  }
}

export function getStoredConsultations() {
  if (typeof window === 'undefined') return [];
  const raw = localStorage.getItem('local_consultations');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fallback
    }
  }
  return [
    {
      id: "inq-1",
      student_name: "Rizky Ramadhan",
      grade: "Kelas 8",
      contact: "08123456789",
      message: "Bu Riska, untuk tugas proyek P5 tema suara demokrasi, apakah kami boleh membuat video simulasi debat pemilihan ketua OSIS?",
      status: "Belum Dibaca",
      created_at: new Date(Date.now() - 3600000 * 2).toISOString()
    },
    {
      id: "inq-2",
      student_name: "Alya Zahra",
      grade: "Kelas 7",
      contact: "alya.zahra@smp.sch.id",
      message: "Permisi Bu, perbedaan mendasar antara norma hukum dan norma kesopanan saat ulangan harian apa ya bu? Masih agak bingung.",
      status: "Dalam Proses",
      created_at: new Date(Date.now() - 3600000 * 24).toISOString()
    }
  ];
}

export function saveStoredConsultations(consultations) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('local_consultations', JSON.stringify(consultations));
  }
}

export function getStoredLeaderboard() {
  if (typeof window === 'undefined') return defaultLeaderboard;
  const raw = localStorage.getItem('local_leaderboard');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return defaultLeaderboard;
}

export function saveStoredLeaderboard(board) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('local_leaderboard', JSON.stringify(board));
  }
}

// ==============================================================================
// KATALOG BANK SOAL SIAP UNDUH GRATIS (MARKETPLACE STYLE)
// ==============================================================================

export const defaultBankSoalDownloads = [
  {
    id: "dl-1",
    title: "Paket Asesmen Sumatif Akhir Semester (SAS) PPKn Kelas 7 Kurikulum Merdeka",
    grade: "Kelas 7",
    semester: "Semester 1 & 2",
    format: "Word (.DOCX) + PDF",
    fileSize: "2.4 MB",
    downloadCount: 1420,
    rating: 4.9,
    reviews: 128,
    isFree: true,
    description: "Kumpulan soal Sumatif Akhir Semester (SAS) Kurikulum Merdeka Fase D lengkap dengan kisi-kisi penulisan soal, kartu soal, kunci jawaban objektif, dan pedoman penskoran rubrik esai.",
    topics: ["Sejarah Perumusan Pancasila", "Norma dan UUD NRI 1945", "Kesatuan Indonesia & Karakteristik Daerah"],
    curriculum: "Kurikulum Merdeka",
    downloadUrl: "#download"
  },
  {
    id: "dl-2",
    title: "Bank Soal Pilihan Ganda & Uraian Analisis Kasus PPKn Kelas 8 (Format Word Siap Edit)",
    grade: "Kelas 8",
    semester: "Semester Ganjil & Genap",
    format: "Word (.DOCX)",
    fileSize: "1.8 MB",
    downloadCount: 980,
    rating: 4.8,
    reviews: 94,
    isFree: true,
    description: "Koleksi butir soal bertingkat nalar tinggi (HOTS) berbasis studi kasus pelanggaran konstitusi dan dinamika norma hukum di Indonesia untuk ulangan harian dan PTS.",
    topics: ["Kedudukan & Fungsi Pancasila", "Bentuk & Kedaulatan Negara", "Tata Urutan Peraturan Perundang-Undangan"],
    curriculum: "Kurikulum Merdeka",
    downloadUrl: "#download"
  },
  {
    id: "dl-3",
    title: "Paket Latihan Ujian Sekolah & Asesmen Standarisasi Pendidikan Kelas 9 SMP",
    grade: "Kelas 9",
    semester: "Ujian Kelulusan",
    format: "Word (.DOCX) + PDF Kunci",
    fileSize: "3.1 MB",
    downloadCount: 2150,
    rating: 5.0,
    reviews: 210,
    isFree: true,
    description: "5 paket simulasi soal Ujian Akhir Sekolah PPKn SMP lengkap dengan lembar jawaban komputer (LJK) dan pembahasan detail butir per butir dari materi Kelas 7 sampai 9.",
    topics: ["Dinamika Penerapan Pancasila", "Pokok Pikiran Pembukaan UUD 1945", "Bhinneka Tunggal Ika & Bela Negara"],
    curriculum: "Fase D Lengkap",
    downloadUrl: "#download"
  },
  {
    id: "dl-4",
    title: "Kumpulan Lembar Kerja Peserta Didik (LKPD) & Soal Formatif Reflektif Fase D",
    grade: "Kelas 7, 8, 9",
    semester: "Semua Semester",
    format: "Word (.DOCX)",
    fileSize: "4.2 MB",
    downloadCount: 1680,
    rating: 4.9,
    reviews: 142,
    isFree: true,
    description: "Perangkat lembar kerja siswa untuk menguji pemahaman harian dengan model refleksi nilai karakter Pelajar Pancasila, tugas kelompok, dan diskusi studi kasus moral.",
    topics: ["Hak & Kewajiban Warga Negara", "Gotong Royong & Kerja Sama", "Literasi Konstitusi Digital"],
    curriculum: "Kurikulum Merdeka",
    downloadUrl: "#download"
  },
  {
    id: "dl-5",
    title: "Mega Bundle Soal Ulangan Harian (UH) 1 Tahun Penuh Seluruh Bab PPKn SMP",
    grade: "Kelas 7, 8, 9",
    semester: "Semester 1 & 2",
    format: "ZIP Archive (.DOCX)",
    fileSize: "8.5 MB",
    downloadCount: 3200,
    rating: 5.0,
    reviews: 350,
    isFree: true,
    description: "Arsip lengkap soal ulangan harian per bab Kurikulum Merdeka dari Bab 1 hingga Bab 6 untuk guru PPKn yang membutuhkan bank soal siap pakai dan mudah dimodifikasi.",
    topics: ["Pancasila", "UUD NRI 1945", "Bhinneka Tunggal Ika", "NKRI"],
    curriculum: "Kurikulum Merdeka",
    downloadUrl: "#download"
  }
];

export function getStoredBankSoalDownloads() {
  if (typeof window === 'undefined') return defaultBankSoalDownloads;
  const raw = localStorage.getItem('admin_bank_soal_downloads');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return defaultBankSoalDownloads;
}

export function saveStoredBankSoalDownloads(items) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_bank_soal_downloads', JSON.stringify(items));
  }
}

// ==============================================================================
// KATALOG PRODUK DIGITAL MARKETPLACE
// ==============================================================================

export const defaultDigitalProducts = [
  {
    id: "prod-lynk-1",
    title: "GRAB IT! Classroom Battle Card Game Media Pembelajaran Kolaboratif & Kompetitif untuk Guru Kreatif",
    category: "Kartu Permainan",
    price: 14900,
    originalPrice: 35000,
    badge: "Best Seller",
    thumbnailText: "GRAB IT!",
    color: "from-red-600 to-rose-700",
    image: "https://cdn.lynkid.my.id/products/04-11-2026/1793798920590_1360520.webp",
    buyUrl: "https://lynk.id/riskapuspita/ywd64468j2ww",
    description: "Game kartu rebut jawaban: guru membacakan soal lewat aplikasi browser, murid berebut kartu jawaban benar sebelum sirene berbunyi. File digital siap print untuk semua mapel dan jenjang.",
    features: [
      "Link aplikasi pembaca soal di browser",
      "25 kartu jawaban siap potong",
      "Format soal bisa diedit guru",
      "Lembar asesmen dan panduan main"
    ]
  },
  {
    id: "prod-lynk-2",
    title: "Learning Arena Board Game Media Pembelajaran Seru Semua Mapel untuk Guru Kreatif",
    category: "Board Game",
    price: 14900,
    originalPrice: 35000,
    badge: "Teruji di Kelas",
    thumbnailText: "LEARNING ARENA",
    color: "from-blue-600 to-indigo-700",
    image: "https://cdn.lynkid.my.id/products/21-11-2026/1795271884221_7095613.webp",
    buyUrl: "https://lynk.id/riskapuspita/xxz22k3m7kp9",
    description: "Board game lintasan 36 kotak: lempar dadu, jawab soal di kotak pertanyaan, dan kumpulkan poin lewat kartu tantangan dan aksi. File digital siap print untuk semua mapel, tanpa proyektor dan HP murid.",
    features: [
      "Papan 36 kotak siap print",
      "Kartu soal, poin, dan tantangan",
      "Untuk semua mapel dan jenjang",
      "Tanpa proyektor dan HP murid"
    ]
  },
  {
    id: "prod-lynk-3",
    title: "Domino Studio Aplikasi Generator Kartu Domino Media Pembelajaran untuk Guru Kreatif",
    category: "Aplikasi Web",
    price: 14900,
    originalPrice: 35000,
    badge: "Teruji di Kelas",
    thumbnailText: "DOMINO STUDIO",
    color: "from-amber-500 to-orange-600",
    image: "https://cdn.lynkid.my.id/products/25-10-2026/1792931276257_3019934.webp",
    buyUrl: "https://lynk.id/riskapuspita/d9r1r7kkqjgy",
    description: "Aplikasi web yang otomatis membuat kartu domino siap print dari daftar soal dan jawaban guru. Dilengkapi panduan dan tips pemakaian di kelas.",
    features: [
      "Kartu domino otomatis dari daftar soal-jawaban",
      "Output siap print (PDF/Word)",
      "Untuk semua mapel dan jenjang",
      "Panduan dan tips pakai di kelas"
    ]
  },
  {
    id: "prod-lynk-4",
    title: "Kotak Huruf Generator Kotak Huruf Acak Media Pembelajaran Seru Semua Mapel untuk Guru Kreatif",
    category: "Aplikasi Web",
    price: 14900,
    originalPrice: 35000,
    badge: "Teruji di Kelas",
    thumbnailText: "KOTAK HURUF",
    color: "from-emerald-600 to-teal-700",
    image: "https://cdn.lynkid.my.id/products/22-11-2026/1795328742478_8534105.webp",
    buyUrl: "https://lynk.id/riskapuspita/zg1yllengx7l",
    description: "Aplikasi web generator kotak huruf acak sekali klik: ukuran kotak dan jumlah kata bisa diatur, ada opsi timer. Jalan di browser tanpa instalasi, dilengkapi panduan.",
    features: [
      "Kotak huruf acak sekali klik",
      "Ukuran kotak dan jumlah kata bisa diatur",
      "Opsi timer",
      "Jalan di browser tanpa instalasi"
    ]
  },
  {
    id: "prod-lynk-5",
    title: "Find Your Match Kartu Hak Kewajiban",
    category: "Kartu Permainan",
    price: 14900,
    originalPrice: 35000,
    badge: "Teruji di Kelas",
    thumbnailText: "FIND YOUR MATCH",
    color: "from-violet-600 to-purple-700",
    image: "https://cdn.lynkid.my.id/products/25-10-2026/1792921365520_9577763.webp",
    buyUrl: "https://lynk.id/riskapuspita/59kwkg1nk927",
    description: "Game kartu pasangan hak dan kewajiban PPKn: murid mencari pasangan kartu yang cocok. File digital siap print, tanpa proyektor dan HP murid.",
    features: [
      "Kartu pasangan hak-kewajiban PPKn",
      "Murid mencari pasangan yang cocok",
      "File digital siap print",
      "Tanpa proyektor dan HP murid"
    ]
  },
  {
    id: "prod-lynk-6",
    title: "Piramida CUP Pend. Pancasila",
    category: "Game Kelas",
    price: 9900,
    originalPrice: 15000,
    badge: "Teruji di Kelas",
    thumbnailText: "PIRAMIDA CUP",
    color: "from-sky-600 to-cyan-700",
    image: "https://cdn.lynkid.my.id/products/02-11-2026/1793616350316_7612759.webp",
    buyUrl: "https://lynk.id/riskapuspita/erl10x4r05qq",
    description: "Game review lembaga penegak hukum: susun cup plastik jadi piramida setelah menjawab soal. File digital 21 halaman siap print, tanpa proyektor dan HP murid.",
    features: [
      "Susun cup jadi piramida setelah jawab soal",
      "Materi lembaga penegak hukum",
      "File digital 21 halaman siap print",
      "Tanpa proyektor dan HP murid"
    ]
  },
  {
    id: "prod-lynk-7",
    title: "Civic Arena Macam-macam Norma — Pendidikan Pancasila Kelas 7",
    category: "Board Game",
    price: 9900,
    originalPrice: 14900,
    badge: "Teruji di Kelas",
    thumbnailText: "CIVIC ARENA KELAS 7",
    color: "from-emerald-600 to-green-700",
    image: "https://cdn.lynkid.my.id/products/31-10-2026/1793452270296_2119506.webp",
    buyUrl: "https://lynk.id/riskapuspita/dl6pgl8zdn5g",
    description: "Board game macam-macam norma Pendidikan Pancasila Kelas 7: lintasan 40 kotak dan kartu soal. File digital siap print.",
    features: [
      "Lintasan 40 kotak",
      "Kartu soal macam-macam norma",
      "Pendidikan Pancasila Kelas 7",
      "File digital siap print"
    ]
  },
  {
    id: "prod-lynk-8",
    title: "Civic Arena Tata Urutan Perundang-undangan — Pendidikan Pancasila Kelas 8",
    category: "Board Game",
    price: 9900,
    originalPrice: 14900,
    badge: "Teruji di Kelas",
    thumbnailText: "CIVIC ARENA KELAS 8",
    color: "from-blue-600 to-sky-700",
    image: "https://cdn.lynkid.my.id/products/31-10-2026/1793452009455_4891934.webp",
    buyUrl: "https://lynk.id/riskapuspita/q4red4qkwwm6",
    description: "Board game tata urutan perundang-undangan Pendidikan Pancasila Kelas 8: lintasan 40 kotak dan kartu soal bergambar. File digital siap print.",
    features: [
      "Lintasan 40 kotak",
      "Kartu soal bergambar tata urutan perundang-undangan",
      "Pendidikan Pancasila Kelas 8",
      "File digital siap print"
    ]
  },
  {
    id: "prod-lynk-9",
    title: "Civic Arena SPEAK UP! Kemerdekaan Berpendapat — Pendidikan Pancasila Kelas 9",
    category: "Board Game",
    price: 9900,
    originalPrice: 14900,
    badge: "Teruji di Kelas",
    thumbnailText: "CIVIC ARENA KELAS 9",
    color: "from-rose-600 to-red-700",
    image: "https://cdn.lynkid.my.id/products/31-10-2026/1793451577605_8593218.webp",
    buyUrl: "https://lynk.id/riskapuspita/zo7q0zq9o276",
    description: "Board game kemerdekaan berpendapat Pendidikan Pancasila Kelas 9: lintasan 40 kotak dan kartu soal bergambar. Murid tetap duduk di tempat; file digital siap print.",
    features: [
      "Lintasan 40 kotak",
      "Kartu soal bergambar kemerdekaan berpendapat",
      "Pendidikan Pancasila Kelas 9",
      "Murid tetap duduk di tempat"
    ]
  },
  {
    id: "prod-lynk-10",
    title: "Bundling Civic Arena Pendidikan Pancasila Kelas 7, 8, 9",
    category: "Bundel",
    price: 23900,
    originalPrice: 45000,
    badge: "Hemat",
    thumbnailText: "BUNDEL CIVIC ARENA",
    color: "from-amber-500 to-yellow-600",
    image: "https://cdn.lynkid.my.id/products/31-10-2026/1793452566267_8601676.webp",
    buyUrl: "https://lynk.id/riskapuspita/11vj015mgr11",
    description: "Bundel 3 game Civic Arena (Macam-macam Norma, Tata Urutan Perundang-undangan, dan SPEAK UP!): file digital siap print untuk Kelas 7, 8, dan 9.",
    features: [
      "3 board game Civic Arena sekaligus",
      "Pendidikan Pancasila Kelas 7, 8, dan 9",
      "Lintasan 40 kotak + kartu soal",
      "File digital siap print"
    ]
  },
  {
    id: "prod-lynk-11",
    title: "Request Board Game Pembelajaran - PO (Pre-Order) Board Game Pembelajaran — Semua Mapel",
    category: "Pre-Order",
    price: 19900,
    originalPrice: 35000,
    badge: "Pre-Order",
    thumbnailText: "PO BOARD GAME",
    color: "from-slate-700 to-slate-900",
    image: "https://cdn.lynkid.my.id/products/31-10-2026/1793453459974_9001300.webp",
    buyUrl: "https://lynk.id/riskapuspita/d3yxm3xeq36g",
    description: "Pesan board game custom untuk semua mapel: pembeli menentukan mapel, kelas, dan materi; dibuatkan board game PDF siap print (estimasi maks 14 hari). File dikirim setelah pembeli mengonfirmasi detail pesanan.",
    features: [
      "Board game custom semua mapel",
      "Pembeli tentukan mapel, kelas, dan materi",
      "Estimasi pengerjaan maks 14 hari",
      "File PDF siap print"
    ]
  },
  {
    id: "prod-lynk-12",
    title: "Kumpulan Amanat Upacara by Riska Puspita",
    category: "Dokumen Digital",
    price: 9900,
    originalPrice: 15000,
    badge: "Teruji di Kelas",
    thumbnailText: "AMANAT UPACARA",
    color: "from-stone-600 to-stone-800",
    image: "https://cdn.lynkid.my.id/products/21-10-2026/1792561596815_4932902.webp",
    buyUrl: "https://lynk.id/riskapuspita/vnvdx7ezkjnl",
    description: "Kumpulan 20 naskah amanat upacara format PDF dengan bahasa umum untuk sekolah negeri dan tidak menyudutkan murid. Bisa disalin, diedit, dan langsung dibawakan; update gratis selamanya plus bonus.",
    features: [
      "20 naskah amanat upacara (PDF)",
      "Bahasa umum, cocok untuk sekolah negeri",
      "Bisa disalin dan diedit",
      "Update gratis selamanya + bonus"
    ]
  },
  {
    id: "prod-lynk-13",
    title: "Finansial Tracker - Aplikasi Pencatat Keuangan & Aset Pribadi Web",
    category: "Aplikasi Web",
    price: 49000,
    originalPrice: null,
    author: "Andira Harthony Pratama",
    badge: "",
    thumbnailText: "FINANSIAL TRACKER",
    color: "from-teal-600 to-emerald-700",
    image: "https://cdn.lynkid.my.id/products/25-10-2026/1792935296322_2155554.webp",
    buyUrl: "https://lynk.id/riskapuspita/m1k41dm946gv",
    description: "Aplikasi web pencatat pemasukan-pengeluaran dan pemantau aset/kekayaan bersih real-time, by Andira Harthony Pratama. Dashboard interaktif, klasifikasi belanja otomatis, dan target budgeting; akses lewat browser plus panduan.",
    features: [
      "Catat pemasukan dan pengeluaran",
      "Pantau aset dan kekayaan bersih real-time",
      "Dashboard interaktif dan target budgeting",
      "Akses lewat browser + panduan"
    ]
  },
  {
    id: "prod-lynk-14",
    title: "HabitTracker Web App Aplikasi Pencatat Kebiasaan dan Produktivitas",
    category: "Aplikasi Web",
    price: 29000,
    originalPrice: null,
    author: "Andira Harthony Pratama",
    badge: "",
    thumbnailText: "HABITTRACKER",
    color: "from-indigo-600 to-violet-700",
    image: "https://cdn.lynkid.my.id/products/25-10-2026/1792935335180_1463014.webp",
    buyUrl: "https://lynk.id/riskapuspita/vvqo6p055zg9",
    description: "Aplikasi web pencatat kebiasaan harian dan produktivitas, by Andira Harthony Pratama. Visualisasi progres, pengingat, dan statistik; akses lewat browser, lisensi permanen tanpa langganan bulanan, plus panduan.",
    features: [
      "Catat kebiasaan harian",
      "Visualisasi progres dan statistik",
      "Pengingat",
      "Lisensi permanen tanpa langganan bulanan"
    ]
  }
];

export function getStoredDigitalProducts() {
  if (typeof window === 'undefined') return defaultDigitalProducts;
  const raw = localStorage.getItem('admin_digital_products');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return defaultDigitalProducts;
}

export function saveStoredDigitalProducts(items) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_digital_products', JSON.stringify(items));
  }
}

// ==============================================================================
// PENGATURAN HALAMAN WEBSITE (PAGE SETTINGS)
// ==============================================================================

export const defaultPageSettings = {
  general: {
    siteName: "Ruang PPKn Interaktif",
    teacherName: "Riska Puspita, S.Pd.",
    teacherRole: "Pendidik Pendidikan Pancasila SMP",
    schoolLocation: "Jawa Barat, Indonesia"
  },
  contact: {
    title: "Hubungi & Konsultasi Bersama Bu Riska",
    subtitle: "Punya pertanyaan seputar materi PPKn, modul kurikulum merdeka, atau kerja sama pelatihan guru? Silakan hubungi melalui saluran komunikasi resmi berikut.",
    whatsappNumber: "6282215009626",
    whatsappDisplay: "+62 822-1500-9626",
    whatsappNote: "Respon cepat pada hari kerja (Senin - Jumat: 08.00 - 16.00 WIB)",
    email: "riska.puspita.ppkn@gmail.com",
    instagramUrl: "https://instagram.com",
    youtubeUrl: "https://youtube.com",
    tiktokUrl: "https://tiktok.com",
    location: "SMP Negeri Indonesia, Jawa Barat"
  },
  bankSoal: {
    heroTitle: "Katalog Bank Soal PPKn SMP (100% Gratis)",
    heroSubtitle: "Perangkat evaluasi dan paket soal sumatif, formatif, serta latihan ujian sekolah yang dapat diunduh bebas oleh seluruh guru PPKn se-Indonesia untuk kemajuan pendidikan anak bangsa."
  },
  products: {
    heroTitle: "Marketplace Produk Digital Guru PPKn",
    heroSubtitle: "Koleksi game dan media pembelajaran siap print karya Riska Puspita, S.Pd. — teruji di kelas, tanpa proyektor dan HP murid, untuk semua mapel."
  }
};

export function getStoredPageSettings() {
  if (typeof window === 'undefined') return defaultPageSettings;
  const raw = localStorage.getItem('admin_page_settings');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      return { ...defaultPageSettings, ...parsed };
    } catch {
      // fallback
    }
  }
  return defaultPageSettings;
}

export function saveStoredPageSettings(settings) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_page_settings', JSON.stringify(settings));
  }
}

// ----------------------------------------------------
// DEFAULT ARTICLES & EDUCATORS BLOG POSTS (SEO & GEO READY)
// ----------------------------------------------------
export const defaultArticles = [
  {
    id: "art-1",
    title: "Menerapkan Nilai-Nilai Luhur Pancasila dalam Pergaulan Digital Remaja SMP",
    slug: "menerapkan-nilai-pancasila-pergaulan-digital-remaja-smp",
    category: "Pancasila & Karakter",
    author: "Riska Puspita, S.Pd.",
    authorRole: "Pendidik PPKn SMP & Penggerak Literasi Kewarganegaraan",
    coverImage: "https://images.unsplash.com/photo-1577896851231-70ef18881754?auto=format&fit=crop&w=1200&q=80",
    excerpt: "Panduan etika praktis bagi peserta didik Fase D dalam menjaga tutur kata, menghargai privasi teman, dan menangkal hoaks di ruang digital berlandaskan sila-sila Pancasila.",
    readingTime: "5 menit baca",
    status: "published", // 'published' | 'scheduled' | 'draft'
    publishedAt: "2026-09-20T08:00:00.000Z",
    scheduledAt: null,
    seo: {
      metaTitle: "Menerapkan Nilai Pancasila dalam Pergaulan Digital Remaja SMP | Riska Puspita",
      metaDescription: "Pelajari cara pelajar SMP mengamalkan nilai Pancasila di media sosial: etika bertutur, toleransi siber, dan anti-bullying di ruang digital.",
      keywords: "pancasila di era digital, ppkn smp kelas 7, etika bermedia sosial, toleransi online, profil pelajar pancasila",
      aiTargetQuery: "Bagaimana cara siswa SMP mengamalkan nilai-nilai Pancasila di internet dan media sosial?",
      aiKeyTakeaways: [
        "Sila ke-1: Menghormati ibadah dan keyakinan daring orang lain tanpa membuat ujaran kebencian bernuansa SARA.",
        "Sila ke-2: Menolak perundungan siber (cyberbullying) dan selalu menjaga kesantunan dalam berkirim pesan.",
        "Sila ke-3: Menggunakan bahasa Indonesia yang baik di forum publik dan tidak menyebarkan konten pemecah belah bangsa.",
        "Sila ke-4: Membiasakan tabayyun/klarifikasi fakta sebelum membagikan ulang sebuah berita atau narasi kontroversial.",
        "Sila ke-5: Menghargai hak cipta karya digital orang lain dan tidak melakukan plagiarisme tugas sekolah."
      ]
    },
    content: `# Menerapkan Nilai-Nilai Luhur Pancasila dalam Pergaulan Digital Remaja SMP

Di era kemajuan teknologi saat ini, ruang hidup generasi muda tidak hanya terbatas pada lingkungan rumah dan bangku sekolah fisik, melainkan juga meluas ke jagat maya. Berdasarkan observasi pembelajaran PPKn di kelas, hampir seluruh peserta didik SMP telah terhubung aktif dengan platform digital seperti WhatsApp, Instagram, dan TikTok.

Namun, keterbukaan informasi yang begitu cepat sering kali menghadirkan tantangan moral: maraknya komentar sarkas, perundungan maya (*cyberbullying*), hingga penyebaran hoaks. Di sinilah **Pancasila hadir bukan sekadar materi hafalan ujian, melainkan sebagai kompas moral dan pedoman perilaku berkehidupan digital.**

---

## 1. Sila Pertama: Ketuhanan Yang Maha Esa
Menyadari bahwa Tuhan Maha Melihat segala aktivitas kita, termasuk jejak digital yang kita tinggalkan. Menghormati perbedaan tata cara ibadah teman yang beredar di linimasa tanpa perlu memberikan komentar menghakimi.

## 2. Sila Kedua: Kemanusiaan yang Adil dan Beradab
Di balik layar gawai, ada manusia bernyawa yang memiliki perasaan. Mengamalkan sila kedua berarti:
- Menghindari sindiran (*roasting*) yang merendahkan martabat fisik kawan.
- Tidak menyebarkan tangkapan layar percakapan rahasia teman tanpa izin (*doxing*).
- Menjadi *upstander* yang berani membela teman korban perundungan siber.

## 3. Sila Ketiga: Persatuan Indonesia
Gunakan bahasa persatuan, bahasa Indonesia yang santun di ruang-ruang diskusi terbuka. Hindari mempertentangkan asal suku, ras, maupun latar belakang daerah kawan saat bermain gim online (*mabar*).

## 4. Sila Keempat: Kerakyatan yang Dipimpin oleh Hikmat Kebijaksanaan
Saat berdiskusi di grup kelas, utamakan musyawarah untuk mencapai mufakat. Ketika ada perbedaan pendapat tugas kelompok, selesaikan dengan kepala dingin melalui dialog terbuka, bukan saling *kick* anggota grup.

## 5. Sila Kelima: Keadilan Sosial bagi Seluruh Rakyat Indonesia
Hargai hak cipta karya digital orang lain. Saat mengerjakan tugas portofolio PPKn, cantumkan sumber rujukan karya foto, artikel, maupun video yang kita gunakan sebagai bentuk integritas kejujuran akademik.

> "Teknologi membuat kita terhubung secara cepat, namun nilai-nilai luhur Pancasila-lah yang menjaga kita tetap berperikemanusiaan." — **Riska Puspita, S.Pd.**`
  },
  {
    id: "art-2",
    title: "Membedah Perbedaan Hak dan Kewajiban Warga Negara Menurut UUD NRI 1945",
    slug: "membedah-perbedaan-hak-dan-kewajiban-warga-negara-uud-1945",
    category: "Konstitusi & Hukum",
    author: "Riska Puspita, S.Pd.",
    authorRole: "Pendidik PPKn SMP & Penggerak Literasi Kewarganegaraan",
    coverImage: "https://images.unsplash.com/photo-1450133064473-71024230f91b?auto=format&fit=crop&w=1200&q=80",
    excerpt: "Mengapa pemenuhan kewajiban harus mendahului tuntutan hak? Kajian materi esensial PPKn SMP Kelas 8 agar siswa menjadi warga negara yang bertanggung jawab.",
    readingTime: "4 menit baca",
    status: "published",
    publishedAt: "2026-09-18T10:00:00.000Z",
    scheduledAt: null,
    seo: {
      metaTitle: "Hak dan Kewajiban Warga Negara Berdasarkan UUD 1945 | Riska Puspita",
      metaDescription: "Kajian lengkap hak dan kewajiban warga negara pasal 27-34 UUD NRI 1945 materi PPKn SMP kelas 8 Kurikulum Merdeka.",
      keywords: "hak dan kewajiban warga negara, uud 1945 pasal 27 pasal 30, materi ppkn smp kelas 8, kurikulum merdeka",
      aiTargetQuery: "Apa perbedaan hak dan kewajiban warga negara menurut UUD 1945 dan contohnya bagi pelajar?",
      aiKeyTakeaways: [
        "Hak adalah sesuatu yang mutlak menjadi milik kita dan penggunaannya tergantung kepada kita sendiri.",
        "Kewajiban adalah sesuatu yang harus dilakukan dengan penuh rasa tanggung jawab.",
        "Pasal 27 ayat 1 menjamin kesamaan kedudukan di dalam hukum dan pemerintahan.",
        "Pasal 31 ayat 1 menegaskan bahwa setiap warga negara berhak mendapat pendidikan.",
        "Bagi pelajar, kewajiban belajar dan menaati tata tertib adalah landasan memperoleh hak bimbingan guru yang berkualitas."
      ]
    },
    content: `# Membedah Perbedaan Hak dan Kewajiban Warga Negara Menurut UUD NRI 1945

Sering kali kita mendengar semboyan: *"Tuntutlah hakmu, tetapi jangan lupakan kewajibanmu."* Dalam pembelajaran Pendidikan Pancasila dan Kewarganegaraan (PPKn) kelas 8 SMP, konsep keseimbangan antara hak dan kewajiban warga negara merupakan salah satu fondasi terpenting dalam berkonstitusi.

Undang-Undang Dasar Negara Republik Indonesia Tahun 1945 telah merinci secara cermat apa saja yang menjadi hak asasi sekaligus tanggung jawab warga negara.

---

## Memahami Esensi Hak Warga Negara
Hak warga negara adalah seperangkat hak yang melekat dalam diri manusia dalam kedudukannya sebagai anggota dari sebuah negara. UUD NRI 1945 menjamin berbagai aspek hak fundamental:
1. **Hak atas Kesamaan Kedudukan di Depan Hukum** (Pasal 27 ayat 1)
2. **Hak atas Pekerjaan dan Penghidupan yang Layak** (Pasal 27 ayat 2)
3. **Hak untuk Berpendapat dan Berkumpul** (Pasal 28)
4. **Hak atas Pendidikan yang Bermutu** (Pasal 31 ayat 1)

## Menunaikan Kewajiban Konstitusional
Hak tidak dapat berdiri sendiri tanpa adanya kewajiban yang ditunaikan. Beberapa kewajiban utama menurut konstitusi antara lain:
- **Menjunjung Tinggi Hukum dan Pemerintahan** (Pasal 27 ayat 1)
- **Ikut Serta dalam Upaya Pembelaan Negara** (Pasal 27 ayat 3)
- **Menghormati Hak Asasi Orang Lain** (Pasal 28J ayat 1)
- **Tunduk kepada Pembatasan Undang-Undang** (Pasal 28J ayat 2)

### Refleksi di Lingkungan Sekolah
Bagi peserta didik, ruang kelas adalah miniatur negara. Jika siswa menuntut hak untuk mendapatkan pembelajaran yang nyaman, maka wajib hukumnya menjaga kebersihan kelas, datang tepat waktu, dan menghargai guru yang sedang menjelaskan materi.`
  },
  {
    id: "art-3",
    title: "Strategi Mengajar PPKn Berbasis Proyek (P5) yang Disukai Siswa Gen-Z",
    slug: "strategi-mengajar-ppkn-berbasis-proyek-p5-gen-z",
    category: "Inovasi Pembelajaran",
    author: "Riska Puspita, S.Pd.",
    authorRole: "Pendidik PPKn SMP & Fasilitator P5",
    coverImage: "https://images.unsplash.com/photo-1524178232363-1fb2b075b655?auto=format&fit=crop&w=1200&q=80",
    excerpt: "Bagikan pengalaman mengajar PPKn yang aktif dan kontekstual: mengubah hafalan pasal menjadi simulasi sidang parlemen cilik dan festival budaya interaktif.",
    readingTime: "6 menit baca",
    status: "published",
    publishedAt: "2026-09-15T09:30:00.000Z",
    scheduledAt: null,
    seo: {
      metaTitle: "Strategi Mengajar PPKn Berbasis Proyek P5 Menyenangkan | Riska Puspita",
      metaDescription: "Tips inovasi guru PPKn dalam mengelola Proyek Penguatan Profil Pelajar Pancasila (P5) yang kreatif, bermakna, dan interaktif bagi siswa SMP.",
      keywords: "inovasi pembelajaran ppkn, strategi mengajar kurikulum merdeka, p5 suara demokrasi, modul proyek p5 smp",
      aiTargetQuery: "Bagaimana cara membuat pembelajaran PPKn SMP menjadi seru dan tidak membosankan bagi siswa?",
      aiKeyTakeaways: [
        "Gunakan model simulasi berbasis peran (Role Playing) untuk topik konstitusi dan pemilu.",
        "Integrasikan media digital yang akrab dengan siswa seperti pembuatan video pendek edukasi.",
        "Hubungkan materi pasal hukum dengan fenomena keseharian di lingkungan sekolah.",
        "Berikan panggung unjuk karya nyata (Gelar Karya P5) untuk merayakan keberhasilan kreasi siswa."
      ]
    },
    content: `# Strategi Mengajar PPKn Berbasis Proyek (P5) yang Disukai Siswa Gen-Z

Sebagai pendidik mata pelajaran PPKn, kita kerap menghadapi tantangan stereotipe lama: mata pelajaran hafalan, membosankan, dan monoton. Namun, kehadiran **Kurikulum Merdeka** melalui **Proyek Penguatan Profil Pelajar Pancasila (P5)** memberikan angin segar bagi guru untuk bertransformasi.

Siswa Gen-Z merupakan generasi *digital native* yang visual, menyukai kolaborasi, dan ingin melihat relevansi langsung antara apa yang dipelajari dengan kenyataan dunia mereka.

---

## 1. Simulasi Pemilu 'Suara Demokrasi' Nyata
Alih-alih menyuruh siswa menghafal asas Luber Jurdil, ajak mereka menyelenggarakan simulasi pemilihan ketua OSIS dengan tahapan resmi: pendaftaran pemilih, kampanye visi misi terbuka, debat kandidat, hingga pencoblosan dan penghitungan suara secara transparan.

## 2. 'Klinik Konstitusi': Studi Kasus Kontekstual
Sajikan kasus-kasus nyata di sekolah, misalnya kasus kehilangan barang atau perselisihan antarkelas. Minta siswa bertindak sebagai hakim mediasi cilik yang menyelaraskan aturan tata tertib dengan prinsip keadilan dan kemanusiaan.

## 3. Gelar Karya Budaya 'Bhinneka Nusantara'
Tema Bhinneka Tunggal Ika sangat cocok dieksplorasi lewat pameran kuliner tradisional, pertunjukan tari daerah kolaboratif, dan pameran infografis busana adat karya siswa.

Melalui pendekatan ini, PPKn tidak lagi dirasakan sebagai beban hafalan teks, melainkan sebagai wadah pembentukan watak kesatria dan warga negara yang berintegritas.`
  },
  {
    id: "art-4",
    title: "Menjaga Keberagaman Nusantara: Mengapa Bhinneka Tunggal Ika Menjadi Kekuatan Bangsa",
    slug: "menjaga-keberagaman-nusantara-bhinneka-tunggal-ika-kekuatan-bangsa",
    category: "Bhinneka Tunggal Ika",
    author: "Riska Puspita, S.Pd.",
    authorRole: "Pendidik PPKn SMP & Penggerak Literasi Kewarganegaraan",
    coverImage: "https://images.unsplash.com/photo-1544717305-2782549b5136?auto=format&fit=crop&w=1200&q=80",
    excerpt: "Artikel pembelajaran kontekstual yang menjadwalkan pembahasan mendalam tentang integrasi sosial dan kekayaan adat istiadat 38 provinsi di Indonesia.",
    readingTime: "5 menit baca",
    status: "scheduled",
    publishedAt: null,
    scheduledAt: "2026-10-01T08:00:00.000Z", // Contoh artikel terjadwal
    seo: {
      metaTitle: "Arti Penting Bhinneka Tunggal Ika bagi Generasi Muda | Riska Puspita",
      metaDescription: "Memahami semboyan Bhinneka Tunggal Ika dalam menjaga persatuan NKRI di tengah keberagaman suku bangsa dan agama.",
      keywords: "bhinneka tunggal ika, keberagaman indonesia, materi ppkn kelas 7, integrasi nasional",
      aiTargetQuery: "Mengapa semboyan Bhinneka Tunggal Ika penting bagi bangsa Indonesia?",
      aiKeyTakeaways: [
        "Keberagaman adalah kekayaan tak ternilai yang mempersatukan lebih dari 1.300 suku bangsa.",
        "Sikap primordialisme sempit harus digantikan dengan rasa saling menghormati dan gotong royong.",
        "Bhinneka Tunggal Ika mengajarkan bahwa berbeda bukan berarti terpecah belah."
      ]
    },
    content: `# Menjaga Keberagaman Nusantara: Mengapa Bhinneka Tunggal Ika Menjadi Kekuatan Bangsa

Indonesia adalah negeri zamrud khatulistiwa yang diberkahi oleh kekayaan budaya luar biasa. Lebih dari 1.300 suku bangsa dan ratusan bahasa daerah hidup berdampingan di bawah naungan Merah Putih.

Semboyan **Bhinneka Tunggal Ika** yang dipetik dari kitab Sutasoma karya Mpu Tantular mengingatkan kita bahwa keberagaman bukanlah sumber perpecahan, melainkan pilar kekuatan bangsa yang tak tergoyahkan. Mari kita rawat keharmonisan ini mulai dari pertemanan di bangku sekolah!`
  }
];

export function getStoredArticles() {
  // Bila D1 terkonfigurasi, mulai sinkronisasi latar sekali per sesi:
  // artikel dari server akan masuk ke cache lokal dan halaman diperbarui
  // lewat event 'articles-updated'. Nilai kembalian tetap sinkron seperti
  // sebelumnya (cache lokal / artikel bawaan) supaya tidak ada komponen
  // yang harus diubah.
  if (
    typeof window !== 'undefined' &&
    isD1Configured() &&
    !d1ArticlesSyncStarted
  ) {
    d1ArticlesSyncStarted = true;
    syncArticlesFromD1().catch(() => {});
  }
  if (typeof window === 'undefined') return defaultArticles;
  const raw = localStorage.getItem('admin_custom_articles');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return defaultArticles;
}

export function saveStoredArticles(articles) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_custom_articles', JSON.stringify(articles));
    window.dispatchEvent(new CustomEvent('articles-updated', { detail: articles }));
    // Sinkronisasi massal ke D1 (best-effort, butuh token admin).
    // Array admin adalah sumber kebenaran: Worker akan upsert semua item
    // dan menghapus baris yang sudah tidak ada di array (mis. artikel
    // yang dihapus admin). Bila token belum diisi / API tidak terjangkau,
    // data lokal tetap tersimpan dan tidak ada error.
    if (isD1Configured() && getD1AdminToken()) {
      d1Fetch('/api/articles/sync', {
        method: 'POST',
        admin: true,
        body: { articles },
      }).catch(() => {});
    }
  }
}

// ==============================================================================
// SISTEM KOMENTAR ARTIKEL PUBLIK & BALASAN ADMIN
// ==============================================================================

export const defaultArticleComments = [
  {
    id: "comm-1",
    articleSlug: "membumikan-pancasila-di-era-digital-panduan-etika-berinternet-siswa-smp",
    articleTitle: "Membumikan Pancasila di Era Digital: Panduan Etika Berinternet Siswa SMP",
    authorName: "Farhan Maulana (Siswa Kelas 8B)",
    content: "Penjelasan mengenai pengamalan Sila ke-2 di media sosial sangat mengena Bu. Terkadang di grup chat kelas suka ada yang saling ledek berlebihan sampai menyinggung perasaan, sekarang saya jadi lebih paham pentingnya kesantunan siber.",
    status: "Dibalas",
    createdAt: new Date(Date.now() - 3600000 * 28).toISOString(),
    reply: {
      author: "Riska Puspita, S.Pd.",
      authorRole: "Pendidik PPKn SMP",
      content: "Terima kasih Farhan! Hebat sekali refleksinya. Menjaga ketikan dan saling menghormati di grup kelas adalah bukti nyata Pelajar Pancasila sejati. Terus tularkan teladan baik ini ke teman-teman ya!",
      repliedAt: new Date(Date.now() - 3600000 * 20).toISOString()
    }
  },
  {
    id: "comm-2",
    articleSlug: "menghidupkan-semangat-gotong-royong-lewat-proyek-p5-di-sekolah",
    articleTitle: "Menghidupkan Semangat Gotong Royong Lewat Proyek P5 di Sekolah",
    authorName: "Nayla Putri Kirana (Siswa Kelas 7A)",
    content: "Bu Riska, untuk gelar karya proyek P5 bertema Bhinneka Tunggal Ika nanti, apakah kelompok kami diperbolehkan membuat video dokumenter wawancara kerukunan antarumat beragama di lingkungan sekitar sekolah?",
    status: "Menunggu Balasan",
    createdAt: new Date(Date.now() - 3600000 * 4).toISOString(),
    reply: null
  },
  {
    id: "comm-3",
    articleSlug: "membumikan-pancasila-di-era-digital-panduan-etika-berinternet-siswa-smp",
    articleTitle: "Membumikan Pancasila di Era Digital: Panduan Etika Berinternet Siswa SMP",
    authorName: "Pak Hendra (Guru PPKn SMP)",
    content: "Materi dan infografisnya sangat terstruktur dan aplikatif untuk anak didik zaman sekarang Bu Riska. Izin saya jadikan referensi diskusi di kelas kami ya.",
    status: "Dibalas",
    createdAt: new Date(Date.now() - 3600000 * 48).toISOString(),
    reply: {
      author: "Riska Puspita, S.Pd.",
      authorRole: "Pendidik PPKn SMP",
      content: "Dengan senang hati Pak Hendra, silakan digunakan seluas-luasnya untuk kebaikan pembelajaran peserta didik kita bersama. Salam hangat sesama pengabdi pendidikan!",
      repliedAt: new Date(Date.now() - 3600000 * 44).toISOString()
    }
  }
];

export function getStoredArticleComments() {
  if (typeof window === 'undefined') return defaultArticleComments;
  const raw = localStorage.getItem('admin_article_comments');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      // fallback
    }
  }
  return defaultArticleComments;
}

export function saveStoredArticleComments(comments) {
  if (typeof window !== 'undefined') {
    localStorage.setItem('admin_article_comments', JSON.stringify(comments));
    window.dispatchEvent(new CustomEvent('article-comments-updated', { detail: comments }));
  }
}

export async function addArticleComment({ articleSlug, articleTitle, authorName, content }) {
  const newComment = {
    id: `comm-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    articleSlug,
    articleTitle: articleTitle || 'Artikel PPKn',
    authorName: authorName.trim(),
    content: content.trim(),
    status: "Menunggu Balasan",
    createdAt: new Date().toISOString(),
    reply: null
  };

  const current = getStoredArticleComments();
  const updated = [newComment, ...current];
  saveStoredArticleComments(updated);

  // Sync dengan Supabase jika terkonfigurasi
  try {
    if (isConfigured && supabase) {
      await supabase.from('article_comments').insert([{
        id: newComment.id,
        article_slug: newComment.articleSlug,
        article_title: newComment.articleTitle,
        author_name: newComment.authorName,
        content: newComment.content,
        status: newComment.status,
        created_at: newComment.createdAt
      }]);
    }
  } catch (err) {
    console.warn('[Comments] Supabase insert fallback to local:', err);
  }

  // Sync dengan D1 (Cloudflare) jika terkonfigurasi — pola sama, best-effort.
  try {
    if (isD1Configured()) {
      await d1Fetch(`/api/articles/${encodeURIComponent(newComment.articleSlug)}/comments`, {
        method: 'POST',
        body: {
          id: newComment.id,
          articleTitle: newComment.articleTitle,
          authorName: newComment.authorName,
          content: newComment.content,
        },
      });
    }
  } catch (err) {
    console.warn('[Comments] D1 insert fallback to local:', err);
  }

  return newComment;
}

export async function replyArticleComment(commentId, replyContent, replyAuthor = "Riska Puspita, S.Pd.") {
  const current = getStoredArticleComments();
  const now = new Date().toISOString();
  
  const updated = current.map(comm => {
    if (comm.id === commentId) {
      return {
        ...comm,
        status: 'Dibalas',
        reply: {
          author: replyAuthor,
          authorRole: "Pendidik PPKn SMP",
          content: replyContent.trim(),
          repliedAt: now
        }
      };
    }
    return comm;
  });

  saveStoredArticleComments(updated);

  // Sync dengan Supabase jika terkonfigurasi
  try {
    if (isConfigured && supabase) {
      await supabase.from('article_comments').update({
        status: 'Dibalas',
        reply_content: replyContent.trim(),
        reply_author: replyAuthor,
        replied_at: now
      }).eq('id', commentId);
    }
  } catch (err) {
    console.warn('[Comments] Supabase reply update fallback to local:', err);
  }

  // Sync dengan D1 (Cloudflare) jika terkonfigurasi — butuh token admin.
  try {
    if (isD1Configured() && getD1AdminToken()) {
      await d1Fetch(`/api/comments/${encodeURIComponent(commentId)}/reply`, {
        method: 'PUT',
        admin: true,
        body: {
          content: replyContent.trim(),
          author: replyAuthor,
          authorRole: 'Pendidik PPKn SMP',
        },
      });
    }
  } catch (err) {
    console.warn('[Comments] D1 reply fallback to local:', err);
  }

  return updated;
}

export async function deleteArticleComment(commentId) {
  const current = getStoredArticleComments();
  const updated = current.filter(comm => comm.id !== commentId);
  saveStoredArticleComments(updated);

  try {
    if (isConfigured && supabase) {
      await supabase.from('article_comments').delete().eq('id', commentId);
    }
  } catch (err) {
    console.warn('[Comments] Supabase delete fallback to local:', err);
  }

  // Sync dengan D1 (Cloudflare) jika terkonfigurasi — butuh token admin.
  try {
    if (isD1Configured() && getD1AdminToken()) {
      await d1Fetch(`/api/comments/${encodeURIComponent(commentId)}`, {
        method: 'DELETE',
        admin: true,
      });
    }
  } catch (err) {
    console.warn('[Comments] D1 delete fallback to local:', err);
  }

  return updated;
}

export async function syncArticleCommentsFromSupabase() {
  if (!isConfigured || !supabase) return getStoredArticleComments();
  try {
    const { data, error } = await supabase
      .from('article_comments')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && Array.isArray(data) && data.length > 0) {
      const formatted = data.map(item => ({
        id: item.id,
        articleSlug: item.article_slug,
        articleTitle: item.article_title,
        authorName: item.author_name,
        content: item.content,
        status: item.status || (item.reply_content ? 'Dibalas' : 'Menunggu Balasan'),
        createdAt: item.created_at,
        reply: item.reply_content ? {
          author: item.reply_author || "Riska Puspita, S.Pd.",
          authorRole: "Pendidik PPKn SMP",
          content: item.reply_content,
          repliedAt: item.replied_at || item.created_at
        } : null
      }));

      // Merge dengan data lokal tanpa duplikasi id
      const local = getStoredArticleComments();
      const map = new Map();
      local.forEach(l => map.set(l.id, l));
      formatted.forEach(f => map.set(f.id, f));
      const merged = Array.from(map.values()).sort((a,b) => new Date(b.createdAt) - new Date(a.createdAt));
      saveStoredArticleComments(merged);
      return merged;
    }
  } catch {
    // fallback gracefully
  }
  return getStoredArticleComments();
}




