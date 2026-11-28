# AGENTS.md - Panduan Konteks Proyek Kirimin

Dokumen ini menjadi acuan bagi coding agent dan developer agar arsitektur, keputusan performa, dan kontrak uji tetap terjaga di seluruh sesi.

## Peta Repositori

- `client/src/App.jsx` - UI React, login PIN, manajemen WebSocket reconnect, fetch `/turn`, konfigurasi STUN/TURN, antrean pengiriman (`processFileQueue`), chat, file manager.
- `client/src/fileTransfers.js` - Core transfer controller (`FileTransfers`, `Session`) untuk WebRTC langsung & WebSocket relay fallback.
- `client/src/storage/fileStore.js` - Persistensi IndexedDB (`kirimin-db` / `received-files`).
- `client/test/fileTransfers.test.mjs` - Suite test `node:test` yang menjalankan `FileTransfers` bersama `SignalingRoom` asli (`server/src/index.js`).
- `server/src/index.js` - Cloudflare Worker + Durable Object `SignalingRoom` (`/health`, `/login`, `/turn`, `/ws`, `/reset`).
- `server/wrangler.jsonc` - Konfigurasi Worker `kirimin-signaling`.

## Perintah Verifikasi & Deploy

Selalu jalankan dari root atau direktori terkait sebelum mengklaim selesai:

```bash
# Unit & integration tests (wajib 100% pass)
node --test client/test/fileTransfers.test.mjs

# Lint & production build client
cd client && npm run lint && npm run build

# Deploy Worker (jika mengubah server/src/index.js)
cd server && npx wrangler deploy
```

Client (`kirimin-9o9.pages.dev`) terhubung ke GitHub `arfinstar22/kirimin` branch `main` dan otomatis terdeploy oleh Cloudflare Pages setiap push ke `main`.

## Invarian Arsitektur & Keputusan Penting (Jangan Diregresikan)

1. **Tidak ada retry WebRTC berulang (`MAX_PEER_RETRIES`)**:
   - Dulu `App.jsx` mencoba WebRTC 3x25s = 75 detik sebelum fallback. Jangan kembalikan pola itu.
   - Sekarang `FileTransfers.send` mencoba direct max `DIRECT_CONNECT_TIMEOUT` (`5000 ms`, penerima `7000 ms`), lalu fallback cepat ke relay dan mencatat `directCooldown` (`60000 ms`) per penerima jika gagal sebelum terhubung.

2. **Prioritas P2P langsung di atas TURN (`600 ms` head-start)**:
   - Di `FileTransfers.bindPeer`, kandidat non-relay (`host`, `srflx`) dan `offer`/`answer` langsung dikirim (`0 ms`), sedangkan kandidat `typ relay` ditahan `RELAY_CANDIDATE_DELAY` (`600 ms`) agar NAT hole-punching sempat menang sebelum TURN mengambil nominasi ICE.
   - Jika koneksi sudah tercapai sebelum `600 ms`, antrean kandidat relay langsung dibatalkan.

3. **Proteksi `addIceCandidate` pada `simple-peer-light`**:
   - `simple-peer-light` menghancurkan seluruh peer (`ERR_ADD_ICE_CANDIDATE`) jika satu kandidat gagal ditambahkan.
   - `FileTransfers.bindPeer` membungkus `peer._pc.addIceCandidate` dengan `.catch(() => {})` agar kegagalan satu kandidat tidak mematikan sesi.

4. **Burst Streaming dengan Hysteresis `bufferedamountlow`**:
   - Jangan gunakan polling `setTimeout` singkat saat `buffered() > highWater` yang hanya mengirim 1 chunk per tick timer (rawan ter-clamp oleh browser di background/mobile hingga kecepatan turun ke ~300 KB/s).
   - `stream()` wajib menunggu hingga `buffered() <= lowWater` (`DIRECT_HIGH_WATER = 4 MB`, `DIRECT_LOW_WATER = 1 MB` dengan `channel.bufferedAmountLowThreshold = 1 MB`; `RELAY_HIGH_WATER = 2 MB`, `RELAY_LOW_WATER = 512 KB`).
   - Membaca berkas dalam blok `READ_BLOCK_SIZE = 4 MB` lalu memotong `Uint8Array.subarray` secara sinkron.
   - Chunk WebRTC memakai `Math.min(262144, sctp.maxMessageSize)` dengan fallback `65536`; relay memakai `262144` byte (`< 1 MiB` batas frame Worker).

5. **Isolasi Sesi & Konfirmasi Penyimpanan Nyata**:
   - Setiap transfer diisolasi oleh `sessionKey(peerId, transferId)`.
   - Pengirim tidak boleh menganggap transfer sukses sebelum menerima `file-ack` (direct) atau `file-complete` (relay) yang hanya dikirim setelah `save()` IndexedDB berhasil dan ukuran byte cocok.

6. **Transparansi Rute di UI**:
   - `detectIceRoute(peer)` membaca `getStats()` saat `connect` untuk membedakan `lan` (`P2P Lokal (LAN)`), `p2p` (`P2P Langsung`), `turn` (`P2P via TURN`), dan fallback WebSocket (`Relay Server`).

7. **Endpoint `/turn` & Secrets Worker**:
   - Worker `kirimin-signaling` memakai secret `TURN_KEY_ID` dan `TURN_API_TOKEN` dari menu Cloudflare **Realtime -> TURN Server** (bukan Realtime SFU / Serverless SFU App).
   - Jangan pernah menuliskan nilai secret/token asli ke file repo atau commit Git.
