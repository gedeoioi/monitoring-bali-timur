# Monitoring Bali Timur

Website monitoring penjualan perdana dan voucher: OA dan gap per outlet,
penjualan harian per kabupaten dan SF, manfee per komponen, dan upload
file master monitoring dengan satu snapshot aktif yang otomatis diganti setiap upload disimpan.

Login wajib. Akun pertama yang dibuat menjadi **Admin Utama**, dan hanya
Admin Utama yang bisa membuka menu Pengguna serta membuat, mengubah, atau
menonaktifkan akun. Role lain: Admin (operasional, upload, atur rate,
tanpa akses pembuatan akun), SF (hanya data outlet miliknya), dan Viewer
(lihat saja).

Database mulai **kosong**, tidak ada data awal di paket ini. Setelah akun
Admin Utama dibuat, upload file master (.xlsx, 11 sheet) lewat menu
**Upload & Riwayat**, periksa pratinjaunya, lalu simpan. Upload
berikutnya yang disimpan akan mengganti snapshot lama, jadi yang
tersimpan hanya satu snapshot aktif. Pratinjau yang belum disimpan tidak
menghapus apa pun. Akun, rate/threshold, dan backup tidak ikut terhapus.

## Menjalankan

Butuh Bun (untuk AzzuraPanel di STB/Raspberry Pi) atau Node.js 22+.
Tidak ada build step.

```sh
# Bun
bun install
bun server.js

# Node.js
npm install
npm start
```

Buka `http://localhost:3000`, buat akun Admin Utama pertama, lalu upload
file master.

Konfigurasi lewat environment variable atau file `.env` (lihat
`.env.example`): `PORT` dan `SESSION_SECRET` wajib diperhatikan di server
sungguhan. Database SQLite dibuat otomatis di `data/monitoring.db` dan
tidak tereset saat kode diperbarui.

## Fitur

- **Beranda**: KPI OA, qty, manfee, label kesegaran tiap sumber data,
  OA per kabupaten, daftar aksi terbesar.
- **Kejar Gap**: daftar outlet per kategori gap dengan filter kabupaten,
  SF, hari kunjungan, pencarian, urutan potensi manfee, dan unduh CSV.
- **Kabupaten & SF**: tabel OA, gap, qty, dan manfee, bisa turun sampai
  outlet per SF.
- **Penjualan Harian**: filter per kabupaten, baris per nama SF dengan
  kolom tanggal dan total seperti sheet laporan di file master, grafik
  mengikuti kabupaten dan metrik terpilih.
- **Manfee**: rincian per komponen, per kabupaten, per SF, distribusi
  tier, serta rate dan threshold yang bisa diubah Admin dan dipertahankan
  saat snapshot diganti.
- **Upload & Riwayat**: upload file master dengan pratinjau validasi
  sebelum simpan, koreksi tanggal omzet bila label file belum diganti,
  dan snapshot aktif yang otomatis diganti saat upload baru disimpan.
- **Pengguna** (khusus Admin Utama): kelola akun dan role, reset
  password, backup database harian otomatis dengan rotasi 14 hari,
  buat backup sekarang, dan unduh backup.
- **OTP email Brevo** (opsional, hanya Admin dan Admin Utama): setelah
  password benar, kode 6 digit dikirim ke email akun dan berlaku
  5 menit. SF dan Viewer tetap masuk dengan password saja. Pengaturan
  kunci API Brevo ada di menu Pengguna, tab OTP Email. Bila OTP belum
  aktif, Brevo belum lengkap, atau Admin belum punya email, login tetap
  password saja. Jalan pulih pemilik: `OTP_DISABLED=1` di environment
  variable panel, lalu restart.
- **Auto logout**: semua user keluar otomatis setelah 30 menit tanpa
  aktivitas (geser kursor, klik, sentuh, scroll, atau ketik mengulang
  hitungan), dengan peringatan 1 menit sebelumnya dan tombol tetap masuk.
- Tema terang/gelap, PWA bisa dipasang di layar utama HP, tanpa memuat
  font atau library dari internet saat aplikasi dibuka.

Nomor serial, nomor pelanggan, dan nomor RS tidak disimpan maupun
ditampilkan di website monitoring ini.

## Deploy di AzzuraPanel

Lihat `PANDUAN-AZZURAPANEL.md` untuk langkah lengkap di STB/Raspberry Pi,
termasuk akses dari luar rumah lewat Cloudflare Tunnel, backup, restore,
dan update tanpa reset database.
