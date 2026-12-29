# Corporate Red & Slate — pembaruan frontend (UI 1.0.7-ui.2)

## Perubahan
- Sidebar slate, ikon navigasi, profil role, tombol ringkas; satu tombol tema dan satu tombol keluar.
- Tema terang/gelap, font Inter lokal, grid responsif, menu Lainnya di HP.
- Beranda: KPI dengan progress OA, detail KPI yang sudah ada, prioritas gap.
- Kejar Gap: tabel desktop, kartu HP, pilihan layout, filter/pagination/CSV tetap.
- Kabupaten & SF: kartu grid dengan OA, gap, Manfee, detail SF tetap dapat dibuka.
- Penjualan Harian: grafik dengan skala, tooltip tanggal/nilai, total dan tertinggi, warna sel untuk nol/positif, tanda – untuk belum ada data, kolom SF/total dan header sticky.
- Manfee: donut komponen, stacked bar kabupaten, tabel/filter kabupaten, tier dan rate/threshold tetap.
- Upload: area drag & drop .xlsx, nama file, pratinjau dan simpan tetap.
- Pengguna: tab Akun, Backup, Keamanan; role dan tindakan asli tetap.
- Aset PWA diperbarui agar browser mengambil versi UI baru; tidak perlu layanan CDN.
- Warna progress menunjukkan lengkap (hijau untuk 100%), sebagian (biru), dan belum tercapai sama sekali (merah). Bukan perubahan threshold manfee.

## Update website yang sudah berjalan (disarankan)
1. Dari aplikasi lama buat backup database dan unduh/simpan salinannya. Backup juga direktori public dan konfigurasi aplikasi.
2. Ekstrak ZIP ke direktori sementara. Jangan hapus aplikasi lama atau install ulang.
3. Di direktori aplikasi AzzuraPanel yang sudah berjalan, **ganti isi folder public saja** dengan isi folder public dari ZIP. Sebaiknya hentikan proses aplikasi sebelum menyalin.
4. Jangan timpa folder data, file .env, SESSION_SECRET, pengaturan PORT/DATA_DIR atau database SQLite. Paket asli tidak memuat database produksi, hanya data/.gitkeep.
5. Nyalakan kembali/restart aplikasi di AzzuraPanel. Buka kembali domain, tekan Ctrl+F5 atau refresh browser. Jika PWA masih memakai aset lama, tutup dan buka kembali; hapus cache situs/daftarkan ulang PWA jika diperlukan (login mungkin diperlukan lagi).
6. Validasi ulang akun, snapshot aktif, OA, qty dan Manfee dibandingkan sebelum update.

Rollback: hentikan aplikasi, pulihkan folder public sebelumnya, nyalakan, dan refresh. Karena tidak ada migrasi database untuk redesign, rollback UI tidak memerlukan restore DB. Jangan menimpa database produksi saat rollback tema.

## Instalasi baru
Ikuti PANDUAN-AZZURAPANEL.md dan README.md. Paket lengkap tetap Node.js 22+ atau Bun, Express, XLSX dan SQLite; database baru kosong. Tidak ada data produksi atau kredensial di ZIP.

## Batas verifikasi
Server asli tidak diubah. Paket ini diuji secara lokal dengan Node.js dan database SQLite temporer berisi data uji, bukan data produksi. Tidak ada perubahan yang dikirim ke website online.
Tidak diuji pada perangkat STB/Bun aktual, tidak diuji dengan file master Excel asli, dan belum dilakukan UAT dari pengguna. MoM tidak ditambahkan karena backend hanya mempertahankan satu snapshot aktif. Chart menggunakan HTML/CSS tanpa dependency baru; tidak perlu ApexCharts atau CDN.
