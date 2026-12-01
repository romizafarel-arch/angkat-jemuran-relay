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
- WebSocket: `/ws`.
- Cek hidup: `/healthz`.

Tes: `npm test` (25 tes, `node --test`).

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

## Deploy (belum dilakukan)

Belum ada deploy dan belum ada akun hosting. Login dan pembuatan akun dilakukan pemilik project. Game di Netlify memakai HTTPS, jadi relay juga harus HTTPS supaya `wss://` dan Wake Lock jalan.

File siap pakai (belum diuji dengan layanan aslinya):

- `Dockerfile`: image Node 22 untuk platform apa pun yang menjalankan container.
- `fly.toml`: ganti `app` dan `ALLOWED_ORIGINS`, lalu `fly launch --no-deploy --copy-config` dan `fly deploy`.
- `render.yaml`: Blueprint untuk Render. Render menanyakan `ALLOWED_ORIGINS` saat Blueprint dibuat.

Catatan penting:

- Room tinggal di memori satu proses. Jalankan tepat 1 instance. Kalau proses restart atau tidur, semua room hilang dan game harus membuat room baru (`onClose` di `remote.js` memberi tahu game).
- Layanan gratis yang tidur saat sepi (misalnya paket gratis Render) membuat WebSocket putus. Untuk lomba, pakai paket yang tidak tidur. Cek harga dan batas gratis di halaman resmi saat memilih.
- Setelah relay hidup, bangun game dengan `VITE_RELAY_URL=wss://domain-relay/ws npm run build`. Di Netlify, isi variabel itu di pengaturan build.
