# Panduan Deploy Monitoring Bali Timur di AzzuraPanel

Panduan ini untuk menjalankan website Monitoring Bali Timur di perangkat
rumah (STB Android bekas atau Raspberry Pi) memakai
[AzzuraPanel](https://github.com/dypras666/azzurapanel), panel server
ringan khusus perangkat arm64. Aplikasi ini jalan sebagai **aplikasi Bun**
di panel tersebut, kodenya sudah disesuaikan dan dites jalan di Bun
maupun Node.js.

> Catatan kejujuran: panduan ini disusun dari dokumentasi AzzuraPanel dan
> pengujian aplikasi di Bun, tetapi belum dicoba langsung di STB asli.
> Nama menu di panel bisa sedikit berbeda tergantung versi panelnya.
> Kalau ada langkah yang tampilannya beda, foto layarnya dan tanyakan.

## 1. Yang harus disiapkan

- STB arm64 atau Raspberry Pi 3/4/5, RAM 1-2 GB cukup.
- Sistem **Armbian atau Debian 13 (trixie) 64-bit** sudah terpasang dan
  menyala, dengan systemd.
- Ruang kosong sekitar 300 MB di penyimpanan sistem.
- Internet di perangkat untuk mengunduh panel dan paket.
- Akses terminal sebagai root atau `sudo`, biasanya lewat SSH.
- HP atau PC di jaringan rumah yang sama untuk membuka panel.
- File master monitoring (.xlsx, format 11 sheet) untuk upload pertama.
  Paket ini tidak membawa data awal, database mulai kosong.

PC/server x86 dan sistem 32-bit **tidak didukung** panel ini.

## 2. Pasang AzzuraPanel

Di terminal perangkat (SSH), jalankan perintah pemasang resmi panel:

```sh
curl -fsSL https://github.com/dypras666/azzurapanel/releases/latest/download/pasang.sh | sudo bash
```

Pemasang memeriksa perangkat, mengunduh rilis terbaru, lalu menampilkan
**alamat panel** dan **kode awal**. Catat keduanya. Kalau perangkat punya
WiFi, tampil juga nama dan sandi hotspot darurat (panel bisa dibuka di
`http://10.77.0.1:8088` saat perangkat tidak dapat jaringan).

## 3. Buka panel dan buat sandi

1. Dari HP/PC di jaringan yang sama, buka alamat panel yang ditampilkan
   pemasang (port **8088**), contoh `http://192.168.1.10:8088`.
2. Masukkan kode awal, lalu buat sandi panel. Simpan sandi ini baik-baik.
3. Ikuti panduan awal di panel: nyalakan bagian **aplikasi** dan
   **domain**. Database/container tidak perlu, databasenya SQLite bawaan
   tersimpan sebagai file di dalam folder aplikasi.

## 4. Buat aplikasi Bun dari GitHub

1. Di panel, buka halaman **Aplikasi**, lalu **Buat aplikasi**, pilih
   jenis **Bun** (JavaScript/TypeScript).
2. Ambil kode dari GitHub: isi alamat repo
   `https://github.com/gedeoioi/monitoring-bali-timur`
   (repo public, tidak perlu token, dan tidak berisi data monitoring).
3. File utama/entry aplikasi: `server.js`.
   Perintah jalan bila ditanyakan: `bun server.js`.
4. Isi **environment variable** aplikasi:
   - `PORT`: port yang diberikan panel untuk aplikasi ini.
   - `SESSION_SECRET`: teks acak panjang buatanmu sendiri, misalnya
     hasil `openssl rand -hex 32` di terminal, atau gabungan huruf dan
     angka acak minimal 32 karakter. Jangan dibagikan ke siapa pun.
   - File `.env` tidak wajib ada, aplikasi membaca environment panel.
5. Simpan, lalu nyalakan aplikasinya. Dependensi (`express`, `xlsx`)
   dipasang panel dari `package.json`.

## 5. Buat akun Admin Utama dan upload data pertama

1. Buka alamat aplikasi yang diberikan panel dari HP di jaringan rumah.
2. Layar pertama meminta membuat **akun Admin Utama**. Ini akun pemilik
   aplikasi, berbeda dari sandi panel. Hanya Admin Utama yang bisa
   membuka menu Pengguna dan membuat atau mengubah akun lain, jadi jaga
   passwordnya baik-baik.
3. Setelah masuk, aplikasi masih kosong. Buka menu **Upload & Riwayat**,
   pilih file master monitoring (.xlsx), lalu tekan **Baca & pratinjau**.
4. Periksa pratinjau validasi: jumlah outlet, tanggal tiap sumber data,
   serial berulang, dan catatan lainnya. Bila label tanggal omzet di file
   belum diganti, koreksi tanggalnya di kolom yang disediakan.
5. Tekan **Simpan dan ganti snapshot lama**. Beranda, Kejar Gap, Kabupaten & SF,
   Penjualan Harian, dan Manfee langsung terisi.
6. Di menu **Pengguna**, Admin Utama membuat akun Admin, SF, dan Viewer.
   Akun SF wajib dipilihkan nama SF-nya supaya hanya melihat data
   outlet miliknya.

Upload file master berikutnya dengan cara yang sama. Pratinjau tidak
menghapus apa pun; setelah disimpan, snapshot baru otomatis
menggantikan snapshot lama sehingga hanya satu snapshot aktif yang
tersimpan. Akun, rate/threshold, dan backup tidak ikut terhapus.

## 6. Buka akses dari luar rumah

Di jaringan rumah saja, tim di lapangan tidak bisa membuka aplikasi.
AzzuraPanel menyediakan **Cloudflare Tunnel** di halaman **Domain**:

1. Siapkan akun Cloudflare dan domain yang DNS-nya dikelola Cloudflare.
2. Di panel, buka halaman **Domain**, sambungkan Cloudflare sesuai
   panduan di panel, lalu arahkan domain atau subdomain ke aplikasi ini.
3. Setelah aktif, aplikasi dibuka lewat `https://domainmu` dari mana
   saja dan tim login dari HP masing-masing.

Tanpa langkah ini aplikasi hanya bisa dibuka dari jaringan rumah.

## 7. Backup dan restore

Backup berjalan **otomatis dari aplikasi**: sekali sehari aplikasi
membuat salinan konsisten database ke folder `data/backup/` dengan nama
`monitoring-YYYY-MM-DD.db`, memakai cara aman SQLite (`VACUUM INTO`)
walau aplikasi sedang jalan. Backup lebih lama dari **14 hari** dihapus
otomatis.

Admin Utama bisa melihat daftar backup, menekan **Buat backup sekarang**,
dan mengunduh file backup dari menu **Pengguna**. Sesekali unduh backup
ke laptop atau HP juga, jangan hanya di STB yang sama. File backup berisi
seluruh data aplikasi, simpan di tempat aman dan jangan diupload ke repo.

**Restore:** matikan aplikasi di panel, ganti `data/monitoring.db`
dengan file backup (hapus juga `monitoring.db-wal` dan
`monitoring.db-shm` bila ada), lalu nyalakan lagi.

Karena STB di rumah bisa mati listrik dan microSD bisa rusak, backup
berkala ini penting. Pertimbangkan microSD yang bagus dan, bila ada,
UPS kecil.

## 8. Update aplikasi

Kalau ada perbaikan fitur, kode terbaru ada di repo GitHub yang sama.
Di panel, perbarui aplikasi dari GitHub (tombol update/pull di halaman
aplikasi bila tersedia), lalu restart aplikasinya. Data di folder
`data/` tidak ikut terhapus saat update kode, jadi akun, pengaturan
rate, dan snapshot tetap utuh.

## 9. OTP email Brevo untuk Admin (opsional)

OTP hanya berlaku untuk akun **Admin** dan **Admin Utama**. SF dan
Viewer tetap masuk dengan password saja. Selama OTP belum diaktifkan,
semua akun masuk seperti biasa, jadi aktifkan setelah email tes terbukti
sampai.

1. Di Brevo, buat kunci API: menu **SMTP & API**, tab **API Keys**,
   buat kunci baru. Kuncinya diawali `xkeysib-`. Salin sekali dan jangan
   dibagikan; kunci ini tidak perlu dimasukkan ke GitHub atau file apa pun.
2. Di Brevo, verifikasi email pengirim: menu **Senders & IP**, tambahkan
   alamat email pengirim dan selesaikan verifikasinya. Email yang belum
   terverifikasi akan ditolak Brevo.
3. Bila Brevo memblokir pengiriman dari IP rumah, buka pengaturan
   keamanan/IP di Brevo dan otorisasi alamat IP publik rumahmu, lalu
   kirim email tes lagi. IP rumah bisa berubah; bila OTP tiba-tiba
   gagal, periksa bagian ini dulu.
4. Di website, masuk sebagai Admin Utama, buka **Pengguna**, isi email
   tiap akun Admin dan Admin Utama (tombol **Email** di daftar akun).
   Admin yang belum punya email tetap masuk password saja dan ditandai
   peringatan di daftar akun.
5. Buka tab **OTP Email**, isi kunci API Brevo, email pengirim yang
   sudah terverifikasi, dan nama pengirim. Tekan **Simpan pengaturan
   OTP** dengan kotak aktifkan masih kosong.
6. Tekan **Kirim email tes**. Pastikan emailnya sampai (periksa juga
   folder spam). Bila gagal, pesan di layar menyebut status HTTP Brevo;
   periksa kunci API, verifikasi pengirim, dan otorisasi IP.
7. Setelah email tes sampai, centang **Aktifkan OTP email untuk Admin**,
   simpan, lalu keluar dan masuk lagi untuk mencoba kode 6 digitnya.
   Kode berlaku 5 menit, sekali pakai, kirim ulang jeda 60 detik
   maksimal 3 kali.

**Jalan pulih bila terkunci** (email tidak sampai, kunci Brevo salah,
atau IP diblokir): di AzzuraPanel buka aplikasi ini, tambahkan
environment variable `OTP_DISABLED=1`, lalu restart aplikasi. Login
Admin kembali password saja. Setelah masalah Brevo beres, hapus variabel
itu dan restart lagi untuk mengaktifkan OTP.

Semua user juga keluar otomatis setelah 30 menit tanpa aktivitas,
dengan peringatan 1 menit sebelumnya. Geser kursor, klik, sentuh,
scroll, dan ketik mengulang hitungannya.

## 10. Masalah umum

- **Panel tidak bisa dibuka**: pastikan HP dan STB satu jaringan, coba
  alamat IP STB port 8088. Bila STB kehilangan jaringan, sambung ke
  hotspot daruratnya dan buka `http://10.77.0.1:8088`.
- **Aplikasi error saat start**: cek log aplikasi di panel. Penyebab
  paling sering `SESSION_SECRET` belum diisi atau `PORT` bentrok, pakai
  port yang diberikan panel.
- **Menu masih kosong setelah login**: file master belum diupload atau
  pratinjaunya belum disimpan. Ulangi langkah 5.
- **Upload ditolak**: pastikan file .xlsx format master monitoring
  11 sheet yang sama, bukan file rekap lain.
- **Tim tidak bisa akses dari luar**: Cloudflare Tunnel di halaman
  Domain belum aktif atau belum terhubung (langkah 6).
- **Lupa password Admin Utama**: tidak ada tombol reset mandiri. Jaga
  password Admin Utama baik-baik dan backup database sebelum utak-atik.
- **Kode OTP tidak sampai**: periksa folder spam, verifikasi email
  pengirim di Brevo, dan otorisasi IP rumah di Brevo. Bila tetap gagal,
  pakai jalan pulih `OTP_DISABLED=1` di langkah 9.

## Catatan teknis

- Aplikasi jalan di Bun dan tetap jalan di Node.js 22+ untuk VPS biasa,
  lihat `README.md`.
- Database SQLite dibuat otomatis di `data/monitoring.db` saat pertama
  jalan dan mulai kosong, file yang sama bisa dibuka kedua runtime.
- Tidak ada build step dan tidak ada font atau library eksternal yang
  dimuat dari internet saat aplikasi dibuka, jadi ringan di STB dan HP.
- Repo kode tidak berisi data monitoring, akun, atau database. Semua
  data masuk lewat upload file master dan tersimpan hanya di perangkat.
