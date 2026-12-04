# Kirimin

Aplikasi berbagi berkas langsung antar perangkat (P2P) berbasis web dan PWA, dengan arsitektur **React + Vite** di Cloudflare Pages dan **Cloudflare Workers + Durable Objects** sebagai server signaling dan relay cadangan.

## Fitur Utama

- **Transfer Berkas P2P Langsung (WebRTC DataChannel)**: Mengirim berkas langsung dari browser ke browser tanpa menyimpan berkas di server.
- **Prioritas Rute Otomatis**:
  - `P2P Lokal (LAN)`: Jalur tercepat (`host <-> host`) saat kedua perangkat berada pada jaringan lokal/Wi-Fi yang sama tanpa isolasi klien.
  - `P2P Langsung`: Koneksi langsung antar jaringan lewat STUN hole-punching (`srflx`).
  - `P2P via TURN`: Terowongan UDP/TCP terenkripsi end-to-end lewat Cloudflare Realtime TURN saat salah satu pihak berada di balik Symmetric NAT / CGNAT seluler.
  - `Relay Server`: Fallback otomatis lewat WebSocket jika WebRTC tidak tersedia atau gagal terhubung.
- **Konfirmasi Penyimpanan End-to-End**: Pengirim menunggu tanda terima (`file-ack` / `file-complete`) setelah berkas benar-benar tersimpan di IndexedDB penerima (`kirimin-db`).
- **Chat & Indikator Mengetik**: Percakapan real-time per pengguna dengan riwayat persisten di browser, hapus 1 pesan (untuk semua / untuk saya), dan hapus semua pesan.
- **Manajer Berkas Lokal**: Penyimpanan sementara di browser menggunakan IndexedDB (`received-files`), pencarian berkas, unduh ulang, dan hapus.
- **PWA Support**: Dapat diinstal dan auto-update via `vite-plugin-pwa`.

## Struktur Proyek

```text
.
├── client/
│   ├── src/
│   │   ├── App.jsx                # UI utama, WebSocket client, chat, antrean transfer
│   │   ├── fileTransfers.js       # Engine WebRTC + relay, streaming burst, cooldown & receipt
│   │   ├── storage/fileStore.js   # Wrapper IndexedDB untuk berkas diterima
│   │   └── index.css              # Styling aplikasi
│   ├── test/
│   │   └── fileTransfers.test.mjs # Unit & integration test (node:test)
│   └── vite.config.js             # Konfigurasi Vite + Tailwind + VitePWA
├── server/
│   ├── src/index.js               # Cloudflare Worker + Durable Object (SignalingRoom)
│   └── wrangler.jsonc             # Konfigurasi Worker & Durable Object migration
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

Opsional env di `client/.env`:

- `VITE_SIGNALING_URL`: URL WebSocket server signaling (default: `wss://kirimin-signaling.darfinstar.workers.dev/ws`).
- `VITE_TURN_URL`, `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL`: Fallback konfigurasi TURN dari sisi build client jika diperlukan.

### 2. Server (Cloudflare Worker)

```bash
cd server
npm install
npx wrangler dev
```

## Pengujian & Build

```bash
# Jalankan unit test transfer (16 test)
node --test client/test/fileTransfers.test.mjs

# Linter & build produksi client
cd client
npm run lint
npm run build
```

## Deployment

- **Client (Cloudflare Pages)**: Terhubung ke GitHub (`arfinstar22/kirimin` branch `main`) dan auto-deploy ke `https://kirimin-9o9.pages.dev/` setiap ada push ke `main`.
- **Server (Cloudflare Workers)**:
  ```bash
  cd server
  npx wrangler deploy
  ```
- **Konfigurasi TURN di Worker (`kirimin-signaling`)**:
  Endpoint `POST /turn` mendukung (secara berurutan):
  1. **Cloudflare Realtime TURN**: secret `TURN_KEY_ID` dan `TURN_API_TOKEN`
  2. **Custom TURN**: `TURN_URL` / `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` / `TURN_PASSWORD`
  3. **Metered TURN**: `METERED_API_KEY` (dan opsional `METERED_DOMAIN`)
