# Kirimin

Aplikasi berbagi berkas dan pesan langsung antar perangkat (P2P) berbasis web dan PWA, dengan arsitektur **React + Vite** di Cloudflare Pages serta **Cloudflare Workers + Durable Objects + D1** sebagai server signaling, manajemen ruang privat, dan relay cadangan.

## Fitur Utama

- **Transfer Berkas P2P Langsung (WebRTC DataChannel)**: Mengirim berkas langsung dari browser ke browser tanpa menyimpan berkas di server.
- **Prioritas Rute Otomatis**:
  - `P2P Lokal (LAN)`: Jalur tercepat (`host <-> host`) saat kedua perangkat berada pada jaringan lokal/Wi-Fi yang sama tanpa isolasi klien.
  - `P2P Langsung`: Koneksi langsung antar jaringan lewat STUN hole-punching (`srflx`).
  - `P2P via TURN`: Terowongan UDP/TCP terenkripsi end-to-end lewat Cloudflare Realtime TURN saat salah satu pihak berada di balik Symmetric NAT / CGNAT seluler.
  - `Relay Server`: Fallback otomatis lewat WebSocket jika WebRTC tidak tersedia atau gagal terhubung.
- **Autentikasi Clerk & Verifikasi JWT**: Login via Google / Email dengan verifikasi token RS256 (JWKS) di Cloudflare Worker.
- **Mode Ruang Publik & Privat Permanen**:
  - **Lobby Publik Dinamis (`Ruang Publik` & sharding otomatis per 100 pengguna)**: saat < 100 pengguna aktif hanya tampil sebagai `Ruang Publik`, lalu otomatis membuka `Publik #2`, `Publik #3`, dst. setiap kelipatan 100 pengguna (maks. 20 kanal) lengkap dengan saklar visibilitas (`Tampil`/`Sembunyi`), persetujuan pesan/berkas dari orang asing (`Terima`/`Tolak`/`Blokir`), dan daftar pengguna diblokir.
  - **Ruang Privat Permanen**: tersimpan di Cloudflare D1 (`kirimin-db`) lengkap dengan link undangan (`?room=<kode>`), peran `admin` (hapus ruang) dan `member` (keluar ruang).
- **Konfirmasi Penyimpanan End-to-End**: Pengirim menunggu tanda terima (`file-ack` / `file-complete`) setelah berkas benar-benar tersimpan di IndexedDB penerima (`kirimin-db`).
- **Chat Real-Time & Riwayat Lokal Persisten**: Pesan teks saat kedua pihak online dengan riwayat tersimpan lokal di browser (`localStorage`), hapus 1 pesan (`Hapus untuk Semua` dengan tombstone ala WhatsApp / `Hapus untuk Saya`), dan hapus semua pesan.
- **Manajer Berkas Lokal**: Penyimpanan di browser menggunakan IndexedDB (`received-files`), pencarian berkas, unduh ulang, dan hapus.
- **PWA Support**: Dapat diinstal dan auto-update via `vite-plugin-pwa`.

## Struktur Proyek

```text
.
├── client/
│   ├── src/
│   │   ├── App.jsx                # UI utama, Clerk auth, room switcher, WebSocket, chat, transfer
│   │   ├── main.jsx               # Entry point React + ClerkProvider
│   │   ├── fileTransfers.js       # Engine WebRTC + relay, streaming burst, cooldown & receipt
│   │   ├── storage/
│   │   │   ├── fileStore.js       # Wrapper IndexedDB untuk berkas diterima
│   │   │   └── chatStore.js       # Persistensi chat, clientId & migrasi pemilik di localStorage
│   │   └── index.css              # Styling aplikasi
│   ├── test/
│   │   ├── fileTransfers.test.mjs # Unit & integration test engine transfer (16 test)
│   │   └── chatStore.test.mjs     # Unit test chatStore, SignalingRoom & auth/room helper (8 test)
│   ├── .env.example               # Contoh konfigurasi environment frontend
│   └── vite.config.js             # Konfigurasi Vite + Tailwind + VitePWA
├── server/
│   ├── src/index.js               # Cloudflare Worker, JWT verify, D1 rooms API & SignalingRoom DO
│   ├── schema.sql                 # Skema D1 (rooms & room_members)
│   └── wrangler.jsonc             # Konfigurasi Worker, Durable Object & D1 binding
├── AGENTS.md                      # Panduan konteks & aturan teknis untuk AI coding agent
└── PRD.md                         # Product Requirements Document
```

## Pengembangan Lokal

### 1. Client

```bash
cd client
npm install
npm run dev
```

Konfigurasi env di `client/.env` (lihat `client/.env.example`):

- `VITE_CLERK_PUBLISHABLE_KEY`: Publishable key dari dashboard Clerk.
- `VITE_SIGNALING_URL`: URL WebSocket server signaling (default: `wss://kirimin-signaling.darfinstar.workers.dev/ws`).
- `VITE_TURN_URL`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL`: Fallback konfigurasi TURN dari sisi build client jika diperlukan.

### 2. Server (Cloudflare Worker + D1)

```bash
cd server
npm install
npx wrangler d1 execute kirimin-db --local --file=./schema.sql
npx wrangler dev
```

Konfigurasi di `server/wrangler.jsonc`:
- `vars.CLERK_ISSUER`: URL Frontend API Clerk untuk verifikasi JWT.
- `d1_databases`: binding `DB` ke `kirimin-db`.

## Pengujian & Build

```bash
# Jalankan seluruh unit & integration test (24 test)
node --test client/test/fileTransfers.test.mjs client/test/chatStore.test.mjs

# Linter & build produksi client
cd client
npm run lint
npm run build
```

## Deployment

- **Client (Cloudflare Pages)**: Terhubung ke GitHub (`arfinstar22/kirimin` branch `main`) dan auto-deploy ke `https://kirimin-9o9.pages.dev/` setiap ada push ke `main`.
- **Server (Cloudflare Workers + D1)**:
  ```bash
  cd server
  npx wrangler d1 execute kirimin-db --remote --file=./schema.sql
  npx wrangler deploy
  ```
- **Konfigurasi TURN di Worker (`kirimin-signaling`)**:
  Endpoint `POST /turn` (terproteksi Clerk JWT) mendukung secara berurutan:
  1. **Cloudflare Realtime TURN**: secret `TURN_KEY_ID` dan `TURN_API_TOKEN`
  2. **Custom TURN**: `TURN_URL` / `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` / `TURN_PASSWORD`
  3. **Metered TURN**: `METERED_API_KEY` (dan opsional `METERED_DOMAIN`)
