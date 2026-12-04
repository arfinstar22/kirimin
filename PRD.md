# Product Requirements Document (PRD) - Kirimin

## 1. Ringkasan Produk

**Kirimin** adalah aplikasi berbagi berkas dan pesan langsung antar perangkat berbasis web (PWA) yang dirancang agar pengguna dapat mengirim berkas berbagai ukuran dengan cepat, aman, dan tanpa menyimpan berkas maupun isi percakapan di server.

## 2. Tujuan & Prinsip Utama

1. **Zero Server File & Chat Storage**: Berkas ditransfer langsung dari browser pengirim ke browser penerima via WebRTC DataChannel (atau diteruskan sementara per potongan pesan WebSocket jika fallback relay dibutuhkan, tanpa pernah disimpan di server). Database server (Cloudflare D1) hanya menyimpan metadata ruang privat dan keanggotaan (`rooms`, `room_members`).
2. **Koneksi Sekali Jadi & Cepat**: Menghindari retry berulang yang lambat dengan mengutamakan koneksi langsung (`host` / `srflx`), menyediakan TURN untuk menembus Symmetric NAT / CGNAT seluler, serta fallback cepat ke relay.
3. **Throughput Tinggi**: Memaksimalkan kecepatan jaringan lokal (LAN/Wi-Fi hingga puluhan MB/s) dengan streaming burst berbasis backpressure native DataChannel (`bufferedamountlow`) dan chunk ukuran besar.
4. **Integritas Data & Konfirmasi Akurat**: Transfer baru dinyatakan berhasil setelah penerima memverifikasi ukuran berkas lengkap dan menyimpannya ke IndexedDB.
5. **Ruang Fleksibel & Aman**: Mendukung **Lobby Publik** (dengan kontrol visibilitas, persetujuan orang asing, dan blokir) serta **Ruang Privat Permanen** berbasis peran (`admin` / `member`).

## 3. Pengguna & Alur Inti

### 3.1 Autentikasi, Ruang & Kehadiran
- Pengguna masuk menggunakan **Clerk** (`@clerk/react`, Google OAuth / Email OTP).
- Setiap permintaan ke `/turn`, `/rooms*`, dan `/ws` diverifikasi menggunakan **Clerk JWT (RS256/JWKS)** di Worker (`CLERK_ISSUER`), dengan `userId` (`sub`) diikat sebagai identitas kanonik (`clientId`) agar tidak dapat dipalsukan dari client.
- Tersedia dua mode ruang yang terisolasi per Durable Object `SignalingRoom`:
  - **Lobby Publik (`public`, otomatis membuka `public:2..20` setiap kelipatan 100 pengguna aktif)**: saat pengguna online masih di bawah 100, UI hanya menampilkan `Ruang Publik`; ketika mencapai 100, 200, dst., kanal tambahan (`Publik #2`, `Publik #3`, dst.) otomatis muncul dan pengguna berlebih diarahkan otomatis. Dilengkapi kontrol visibilitas diri (`set-visibility`), persetujuan/tolak chat atau berkas dari orang asing, serta pemblokiran pengguna.
  - **Ruang Privat Permanen (`room:<id>`)**: disimpan permanen di Cloudflare D1 (`kirimin-db`) dengan kode undangan (`?room=<inviteCode>`). Pembuat ruang otomatis menjadi `admin` (dapat menghapus ruang), sedangkan peserta undangan menjadi `member` (dapat keluar dari ruang). Worker memverifikasi keanggotaan D1 sebelum mengizinkan upgrade WebSocket.
- Koneksi WebSocket mendukung keepalive `ping`/`pong` (interval 25 detik, timeout 10 detik), auto-reconnect dengan exponential backoff (1s - 30s), `rename`, `room_deleted`, dan `force_logout` lewat `/reset`.

### 3.2 Pemilihan Penerima & Pengiriman Berkas
- Pengguna dapat memilih kontak yang sedang online di ruang aktif (melalui panel utama drag-and-drop / file picker atau lewat jendela chat).
- Anggota ruang privat atau kontak dengan riwayat chat tersimpan tetap terlihat saat offline untuk membaca/menghapus riwayat lokal, namun pengiriman berkas dan pesan hanya aktif saat kedua pihak sama-sama online.
- Mendukung pengiriman banyak berkas sekaligus lewat antrean (`fileQueueRef`) secara terisolasi per `transferId`.
- Transfer dua arah secara bersamaan antara dua pengguna tetap terisolasi per sesi (`sessionKey(from, id)`).

### 3.3 Pemilihan Rute Transfer & Fallback
Urutan prioritas rute untuk setiap transfer:
1. **Direct P2P (WebRTC DataChannel)**:
   - Kandidat `host` dan `srflx` dikirim segera (`0 ms`), sedangkan kandidat `typ relay` (TURN) ditahan `600 ms` (`RELAY_CANDIDATE_DELAY`) agar koneksi langsung LAN (`P2P Lokal (LAN)`) atau internet (`P2P Langsung`) berkesempatan menang sebelum TURN mengambil alih.
   - Jika salah satu perangkat berada di balik Symmetric NAT / CGNAT sehingga koneksi langsung tidak terbentuk dalam `600 ms`, kandidat TURN dilepas dan koneksi berlanjut melalui `P2P via TURN` (terenkripsi DTLS end-to-end).
   - Timeout koneksi langsung: `5000 ms` (`DIRECT_CONNECT_TIMEOUT`) di sisi pengirim, `7000 ms` di sisi penerima.
   - Jika koneksi langsung gagal sebelum transfer dimulai, penerima masuk masa `directCooldown` selama `60000 ms` agar berkas berikutnya langsung memakai relay (`0 ms` waktu tunggu) hingga jaringan/socket berubah.
2. **Relay Server (WebSocket)**:
   - Berjalan lewat signaling server (`file-offer` -> `file-accept` -> `file-chunk` -> `file-complete`).
   - Timeout penerimaan tawaran relay: `15000 ms` (`RELAY_CONNECT_TIMEOUT`).
   - Jika stream P2P terputus di tengah sebelum `file-end`, pengirim otomatis mengulang via relay tanpa duplikasi di penerima.

### 3.4 Streaming, Performa & UI Progres
- **Pembacaan Blok**: Membaca berkas dalam blok `4 MB` (`READ_BLOCK_SIZE`) dan memotong `Uint8Array.subarray` secara sinkron.
- **DataChannel WebRTC**: Ukuran chunk hingga `256 KB` (`Math.min(262144, sctp.maxMessageSize)`, fallback `65536`), dengan hysteresis backpressure `DIRECT_HIGH_WATER = 4 MB` dan `DIRECT_LOW_WATER = 1 MB` menggunakan event `bufferedamountlow`.
- **Relay WebSocket**: Ukuran chunk `256 KB` (`RELAY_CHUNK_SIZE = 262144`), encode/decode base64 cepat, hysteresis `2 MB` / `512 KB`.
- **Transparansi Status**: UI menampilkan progres, kecepatan (`KB/s` atau `MB/s`), estimasi sisa waktu, dan badge rute aktif (`P2P Lokal (LAN)`, `P2P Langsung`, `P2P via TURN`, atau `Relay Server`).
- **Idle Watchdog**: Batas diam `180000 ms` (`IDLE_TIMEOUT`) yang terus diperbarui selama chunk mengalir, sehingga transfer besar tetap bertahan selama ada kemajuan.

### 3.5 Penerimaan, Penyimpanan & Notifikasi
- Penerima memvalidasi ukuran total byte terhadap `meta.size` sebelum menyimpan ke IndexedDB (`kirimin-db`, store `received-files`).
- Setelah transaksi IndexedDB selesai, penerima mengirim `file-ack` (jalur WebRTC) atau `file-complete` (jalur relay) ke pengirim.
- Pengirim tidak menandai transfer selesai sebelum menerima konfirmasi penyimpanan; jika konfirmasi hilang, status gagal dengan pesan pemeriksaan perangkat penerima.
- Berkas yang diterima muncul di panel unduhan, daftar notifikasi (badge jumlah belum diunduh), riwayat chat sistem, dan modal **Kelola Berkas** (cari, unduh, hapus).

### 3.6 Chat Real-Time & Privasi
- Pesan teks per pasangan pengguna (`chat`, maks. 2000 karakter) hanya dapat dikirim saat pengirim dan penerima sama-sama online, disertai indikator mengetik (`typing`, timeout 3 detik).
- Seluruh riwayat chat dan pesan sistem transfer disimpan secara persisten di `localStorage` per pengguna dan ruang (`chatStore.js`).
- Mendukung hapus 1 pesan (`Hapus untuk Semua` dengan sinkronisasi real-time `chat-delete` menjadi tombstone ala WhatsApp, atau `Hapus untuk Saya`), hapus semua pesan per obrolan, dan hapus seluruh chat.
- Di mode Publik, pesan/tawaran berkas dari pengguna yang belum disetujui ditahan di banner persetujuan (`Terima` / `Tolak` / `Blokir`), dan pengguna yang diblokir diabaikan sepenuhnya.

## 4. Arsitektur & Kontrak Teknis

### 4.1 Frontend (`client/`)
- React 19 + Vite 8 + Tailwind CSS v4 + `vite-plugin-pwa` + `@clerk/react`.
- `simple-peer-light` dengan 2 STUN default (`stun:stun.cloudflare.com:3478`, `stun:stun.l.google.com:19302` - dideduplikasi jika TURN sudah menyertakan `stun.cloudflare.com`) ditambah kredensial TURN dinamis dari `POST /turn`.
- Pembungkus aman `pc.addIceCandidate` di `FileTransfers.bindPeer` untuk mencegah kegagalan satu kandidat ICE memutus seluruh peer.
- Persistensi lokal: `fileStore.js` (IndexedDB `kirimin-db` / `received-files`) dan `chatStore.js` (`localStorage` per `userId:roomId`).

### 4.2 Backend (`server/src/index.js` & `server/schema.sql`)
- Cloudflare Worker + Durable Object `SignalingRoom` (multi-room: `public`, `public:2..20`, dan `room:<id>`) + Cloudflare D1 (`DB` -> `kirimin-db` dengan tabel `rooms` dan `room_members`).
- Endpoint HTTP:
  - `GET /health`: health check (`{ ok: true }`).
  - `GET|POST /turn`: menghasilkan kredensial ICE sementara (terproteksi Clerk JWT; mendukung Cloudflare Realtime TURN, TURN statis, atau Metered).
  - `GET|POST /rooms`: daftar ruang permanen milik pengguna / buat ruang baru (`admin`).
  - `POST /rooms/join`: gabung ruang via `inviteCode` (`member`).
  - `GET /rooms/:id/members`: daftar anggota ruang privat.
  - `POST /rooms/:id/leave`: keluar dari ruang (khusus `member`).
  - `DELETE /rooms/:id`: hapus ruang permanen (khusus `admin`) beserta broadcast `room_deleted`.
  - `POST /reset`: memutuskan seluruh socket di ruang terkait dengan event `force_logout`.
  - `GET /ws`: upgrade koneksi ke WebSocket menuju Durable Object setelah verifikasi Clerk JWT dan cek keanggotaan D1 untuk ruang privat.
- Batas ukuran pesan WebSocket: `1024 * 1024` karakter (`1 MiB`).

## 5. Batasan Jaringan & Keamanan yang Diketahui

- **Kecepatan lintas jaringan (`P2P via TURN`)**: Jika perangkat berada di jaringan berbeda dengan Symmetric NAT / CGNAT (mis. seluler 4G/5G), throughput fisik dibatasi oleh bandwidth upload internet pengirim dan kondisi RTT menuju PoP Cloudflare TURN.
- **Kecepatan jaringan lokal (`P2P Lokal (LAN)`)**: Pada satu Wi-Fi/LAN tanpa AP Isolation, kecepatan dapat mencapai puluhan MB/s.
- **Ketersediaan Pengiriman**: Karena tidak menyimpan berkas maupun pesan di server, pengiriman berkas dan chat baru hanya berlangsung ketika kedua pengguna sama-sama online.
- **Mode Clerk**: Lingkungan pengembangan memakai instance Clerk Development (`pk_test_...`); untuk rilis publik skala penuh perlu beralih ke Clerk Production (`pk_live_...`).
- **Penyimpanan Browser**: Berkas besar tersimpan sementara di memori/array chunks sebelum dijadikan `Blob` dan disimpan ke IndexedDB, sehingga tetap tunduk pada kuota penyimpanan browser/perangkat (`QuotaExceededError`).
