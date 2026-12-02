# Angkat Jemuran! relay dan controller HP

Relay WebSocket kecil (Node + `ws`) dan halaman controller HP untuk Angkat Jemuran!. Relay hanya membuat room dan meneruskan pesan. Semua keputusan tetap di game.

## Jalankan

```
npm install
npm start
```

Server mendengarkan di port `8787` (ubah lewat `PORT`). Saat jalan, server mencetak alamat LAN, misalnya:

```
Controller HP: http://192.168.1.20:8787/   Relay: ws://192.168.1.20:8787/ws
```

- Halaman controller: `/` (buka dengan `/?room=ABCD`, tambahan opsional `&slot=1`).
- Halaman papan skor & riwayat pemain (versi Worker): `/skor` (tambahan opsional `?nama=RINA`).
- WebSocket: `/ws`.
- Cek hidup: `/healthz`.

Tes: `npm test` (25 tes, `node --test`; tes Worker aktif lewat `npm run test:cf`).

## Tes cepat di WiFi yang sama

1. Laptop dan HP di WiFi yang sama. Jalankan `npm start` di laptop.
2. Jalankan game lokal (`npm run dev` di repo game, `http://localhost`). Game di Netlify memakai HTTPS, dan halaman HTTPS tidak boleh membuka `ws://`, jadi untuk tes LAN game harus jalan lokal.
3. Di HP buka `http://IP-LAPTOP:8787/?room=KODE`.
4. Windows mungkin meminta izin firewall untuk Node. Izinkan untuk jaringan Private.

Di HTTP biasa Wake Lock tidak tersedia. Halaman menampilkan catatan supaya pemain mematikan kunci layar otomatis. Di HTTPS (setelah deploy) layar dijaga tetap menyala.

## Protokol

Host (game) ke relay:

- `{ "type": "create_room" }` dibalas `{ "type": "room_created", "code": "ABCD" }`

HP ke relay:

- `{ "type": "join_room", "code": "ABCD", "slot": 1, "token": "..." }`. `slot` dan `token` opsional. Dibalas `{ "type": "joined", "slot": 1, "token": "..." }` atau `{ "type": "error", "reason": "..." }`.
- `{ "type": "input", "left": false, "right": true, "grab": false }`. Dikirim saat berubah dan tiap 2 detik sebagai heartbeat.

Relay ke host:

- `{ "type": "player_joined", "slot": 1 }`
- `{ "type": "player_left", "slot": 1 }`
- `{ "type": "player_input", "slot": 1, "left": false, "right": true, "grab": false }`

Relay ke semua saat room ditutup: `{ "type": "room_closed", "reason": "host_left" | "idle" }`, lalu socket ditutup dengan kode `4001`.

Alasan error: `bad_json`, `too_big`, `unknown_type`, `bad_code`, `no_room`, `room_full`, `slot_taken`, `bad_slot`, `already_joined`, `not_joined`, `too_many_rooms`, `rate_limited`.

## Papan skor (hanya versi Worker)

Skor disimpan permanen di Durable Object `Scoreboard` (SQLite), terpisah dari room. Satu baris per permainan. Solo dan Duo tidak pernah dicampur. Peringkat memakai skor terbaik tiap pemain atau pasangan, dan skor sama mendapat peringkat sama.

- `POST /api/score` dengan `{ "mode": "solo" | "duo", "place": "halaman", "names": ["rina"], "score": 300, "wave": 5 }`. Duo memakai dua nama, urutannya bebas. Dibalas `{ "ok": true, "best": 300, "rank": 2, "rankPlace": 1 }`: skor terbaik pemain itu, peringkat di semua tempat, dan peringkat di tempat itu.
- `GET /api/top?mode=solo&place=gang&limit=10`. `place` opsional (kosong berarti semua tempat), `limit` 1 sampai 50.
- `GET /api/player?name=rina`: skor terbaik dan peringkat per mode, lalu 100 permainan terakhir (Solo dan Duo).

Aturan:

- Nama 1 sampai 6 karakter: huruf, angka, spasi. Disimpan huruf besar.
- Gelombang 1 sampai 200. Skor maksimal 700 per gelombang, supaya angka palsu yang mustahil ditolak.
- Batas per IP: 12 kiriman skor dan 120 baca per menit.
- Origin mengikuti `ALLOWED_ORIGINS`, sama seperti `/ws`. Origin yang diizinkan mendapat header CORS.
- Error: `bad_json`, `bad_mode`, `bad_place`, `bad_names`, `bad_score`, `bad_wave`, `too_big`, `rate_limited`, `method`, `not_found`.
- Tanpa login: siapa pun bisa mengetik nama orang lain, dan skor bisa dikirim lewat skrip. Cukup untuk pameran, tidak untuk hadiah.

## Aturan keamanan

Semua angka ada di `LIMITS` di `src/relay.js`.

- Kode room 4 huruf dari `ABCDEFGHJKLMNPQRSTUVWXYZ` (tanpa O, I, 0, 1). Bentrok kode diulang, tidak menimpa.
- Maksimal 200 room aktif, 1000 koneksi, 2 slot per room.
- Pesan maksimal 256 byte (dibalas `too_big`). Frame di atas 1024 byte diputus transport (kode `1009`).
- Rate limit token bucket: 60 pesan sekaligus, isi ulang 30 per detik. Lewat batas: socket ditutup `1008`.
- Room ditutup kalau 15 menit tanpa join atau input dari HP, atau saat host terputus.
- Socket yang 30 detik tidak membuat atau masuk room ditutup.
- Ping tiap 15 detik. Socket yang tidak membalas pong diputus, jadi HP yang hilang sinyal tercatat `player_left`.
- Reconnect: HP menyimpan `token` di `sessionStorage`. Join ulang dengan token kembali ke slot yang sama. Slot dicadangkan 2 menit untuk token itu. Socket lama yang masih tersisa ditutup (`4002`) tanpa mengirim `player_left`.
- Halaman statis dilayani dari daftar file tetap, jadi path lain selalu 404.

## Integrasi ke game

Salin `adapter/remote.js` ke `src/input/remote.js` di repo game. Tidak ada dependensi tambahan, hanya `WebSocket` bawaan browser.

```js
import { createRemote } from './remote.js';

const remote = createRemote('wss://RELAY/ws', {
  onRoom: (code) => { /* tampilkan kode dan QR ke https://RELAY/?room=CODE */ },
  onJoin: (slot) => { /* P1 atau P2 tersambung */ },
  onLeave: (slot) => { /* HP terputus: pause atau biarkan, keputusan game */ },
  onError: (reason) => {},
  onClose: () => { /* relay putus atau room kedaluwarsa: buat room baru kalau perlu */ },
});
```

Satu `remote` dipakai selama game hidup (misalnya disimpan di `game.registry` saat Boot). Di `createInput` (`src/input/actions.js`), gabungkan dengan keyboard dan gamepad:

```js
read(player) {
  const pad = padLatch.read(pads());
  const phone = remote?.read(player) ?? { left: false, right: false, grab: false };
  if (player === 1) {
    return {
      left: down(p1Keys.left) || pad.p1_left || phone.left,
      right: down(p1Keys.right) || pad.p1_right || phone.right,
      grab: down(p1Keys.grab) || pad.p1_grab || phone.grab,
    };
  }
  // sama untuk pemain 2
},
latchHeld() {
  // ...kode yang sudah ada
  remote?.latch();
},
```

- `remote.read(slot)` mengembalikan `{ left, right, grab }` sebagai keadaan ditahan. Deteksi tepi tetap di pemanggil, sama seperti keyboard.
- `remote.latch()` mengikuti `latchHeld`: tombol HP yang masih ditahan saat pindah layar tidak memicu aksi sampai dilepas.
- `remote.connected(slot)` untuk menampilkan status P1 dan P2 di menu.
- Saat HP terputus atau masuk ulang, keadaan tombolnya kembali kosong.
- Input HP yang tidak diperbarui lebih dari 3,5 detik dianggap dilepas. Halaman controller mengulang keadaannya tiap 2 detik, jadi HP yang macet tanpa pamit tidak membuat pemain berjalan terus.
- Delay: pilih region server terdekat (`render.yaml` memakai Singapura). Setelah deploy, ukur dulu sebelum demo.
- QR dan kode room ditampilkan oleh game sendiri (tombol `H` di Menu, encoder kecil di `src/qr.js`), jadi relay tidak perlu membuat QR.

## Pengaturan lewat environment

| Variabel | Fungsi |
| --- | --- |
| `PORT` | Port server. Bawaan 8787. |
| `HOST` | Alamat dengar. Bawaan `0.0.0.0`. |
| `ALLOWED_ORIGINS` | Daftar origin browser yang boleh membuka WebSocket, dipisah koma, misalnya `https://situs-game.netlify.app`. Origin relay sendiri selalu boleh. Kosong berarti semua boleh (cocok untuk LAN dan tes). Klien tanpa header Origin tidak diperiksa. |
| `TRUST_PROXY` | `1` kalau relay ada di belakang proxy tepercaya (Fly, Render), supaya IP klien diambil dari `X-Forwarded-For`. Jangan aktifkan tanpa proxy, karena header itu bisa dipalsukan. |

Batas per IP: 30 koneksi bersamaan dan 3 room aktif. Angkanya ada di `MAX_PER_IP` (`src/server.js`) dan `roomsPerIp` (`src/relay.js`).

## Deploy ke Cloudflare Workers

Sudah ter-deploy di `https://angkat-jemuran-relay.angkat-jemuran-relay.workers.dev` (WebSocket: `wss://angkat-jemuran-relay.angkat-jemuran-relay.workers.dev/ws`). Subdomain `workers.dev` dipilih otomatis oleh Wrangler dan bisa diganti di dashboard Cloudflare (Workers & Pages, Subdomain); nama Worker diganti lewat `name` di `cloudflare/wrangler.toml`. Alamat yang lebih pendek membuat QR di game lebih kecil dan lebih mudah dipindai. `ALLOWED_ORIGINS` di `cloudflare/wrangler.toml` berisi `https://angkat-jemuran.netlify.app` plus `http://localhost:5173`, `http://localhost:4173`, dan `http://localhost:5179` (port tetap dev dan preview game) untuk server dev lokal; origin browser lain ditolak 403, klien tanpa header Origin tetap boleh. Halaman controller yang dilayani Worker sendiri selalu lolos (origin sama). Menambah situs game atau domain baru: tambahkan ke daftar itu lalu `npm run cf:deploy`.

Cek dari luar: delay HP ke host lewat Worker ini terukur median 47 ms (maksimum 78 ms) dari laptop pengembang, tanpa jaringan HP.

Versi Worker memakai protokol dan logika room yang sama (`src/relay.js`), dengan satu Durable Object berbasis SQLite sebagai pengganti satu proses Node. Halaman controller dilayani dari aset Worker, HTTPS dan `wss://` otomatis.

Cek dulu batas dan syarat paket gratis di halaman resmi Cloudflare. Terakhir dicek: Durable Objects tersedia di paket Workers Free, dengan batas 100.000 request per hari (pesan WebSocket masuk dihitung jauh lebih murah dari satu request). Apakah daftar akun butuh kartu tidak terkonfirmasi.

Langkah (login dan membuat akun dilakukan pemilik project):

1. `npx wrangler login` dan setujui di browser.
2. Isi `ALLOWED_ORIGINS` di `cloudflare/wrangler.toml` (bagian `[vars]`), misalnya `"https://situs-game.netlify.app"`. Kosong berarti semua origin boleh.
3. `npm run cf:deploy`. Pada deploy pertama Wrangler meminta nama subdomain `workers.dev`. Alamat hasilnya: `https://angkat-jemuran-relay.NAMA.workers.dev`.
4. Cek `https://alamat/healthz`, lalu bangun game dengan `VITE_RELAY_URL=wss://alamat/ws`.

Uji lokal tanpa akun: `npm run cf:dev` (workerd lokal, port 8787), atau `--port 8799` seperti di bawah. Tes protokol terhadap Worker yang berjalan. `CF_ORIGIN` adalah satu origin yang diizinkan Worker itu (bawaan `https://angkat.netlify.app`, sesuai perintah `wrangler dev` di bawah; untuk Worker live pakai `https://angkat-jemuran.netlify.app`):

```
npx wrangler dev -c cloudflare/wrangler.toml --port 8799 --ip 127.0.0.1 --var ALLOWED_ORIGINS:https://angkat.netlify.app
$env:CF_URL='http://127.0.0.1:8799'; npm run test:cf
```

Perbedaan dengan versi Node:

- Worker tidak bisa mengirim ping, jadi HP yang diam lebih dari 20 detik dikeluarkan oleh pemeriksa (terukur 27 detik). Selama itu game sudah mengabaikan input HP lewat batas 3,5 detik di `remote.js`.
- Batas per IP memakai `CF-Connecting-IP`, yang diisi Cloudflare dan tidak bisa dipalsukan klien. `TRUST_PROXY` tidak dipakai.
- Origin yang ditolak mendapat HTTP 403 sebelum WebSocket terbentuk.
- Semua room di satu Durable Object. Kalau Durable Object dimulai ulang (deploy atau pemeliharaan), room hilang dan game membuat room baru.
- Paket gratis menghentikan operasi kalau batas harian habis, dan kembali normal 00:00 UTC.

## Deploy ke layanan lain (belum diuji)

Render meminta verifikasi kartu pembayaran saat membuat layanan, meski paketnya $0. Konfigurasi yang sudah ada tetap bisa dipakai kalau kamu punya akses:

- `Dockerfile`: image Node 22 untuk platform apa pun yang menjalankan container.
- `fly.toml`: ganti `app` dan `ALLOWED_ORIGINS`, lalu `fly launch --no-deploy --copy-config` dan `fly deploy`. Fly meminta kartu untuk akun baru.
- `render.yaml`: Blueprint untuk Render. Render menanyakan `ALLOWED_ORIGINS` saat Blueprint dibuat. Paket gratis tidur setelah 15 menit tanpa lalu lintas.

Di semua platform Node, jalankan tepat 1 instance, karena room disimpan di memori satu proses.
