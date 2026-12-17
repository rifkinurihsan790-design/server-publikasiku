require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const axios = require('axios');
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Folder statis agar file media dan hasil screenshot bisa diakses & didownload lewat URL
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/screenshots', express.static(path.join(__dirname, 'screenshots')));

// Konfigurasi penyimpanan file upload dari HP
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${file.originalname.replace(/\s+/g, '_')}`;
    cb(null, uniqueName);
  },
});
const upload = multer({ storage });

// 1. Cek status server
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    message: 'Server Publikasiku siap menerima permintaan!',
  });
});

// 2. Fungsi bantu: Ambil screenshot postingan Instagram sebagai bukti fisik
async function captureInstagramScreenshot(postUrl, outputFilename) {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 430, height: 932 }); // Ukuran layar HP modern
    await page.goto(postUrl, { waitUntil: 'networkidle2', timeout: 30000 });

    // Tunggu sebentar agar gambar/caption muncul sempurna
    await new Promise((r) => setTimeout(r, 3000));

    const savePath = path.join(__dirname, 'screenshots', outputFilename);
    await page.screenshot({ path: savePath, fullPage: false });
    await browser.close();

    return `${process.env.BASE_URL}/screenshots/${outputFilename}`;
  } catch (err) {
    if (browser) await browser.close();
    console.error('Gagal mengambil screenshot IG:', err.message);
    return null;
  }
}

// 3. Endpoint utama: Upload & Publikasi ke TikTok, Instagram, Facebook sekaligus
app.post('/api/publish', upload.single('media'), async (req, res) => {
  try {
    const {
      caption = '',
      tiktokToken,
      igToken,
      igUserId,
      fbToken,
      fbPageId,
      demoMode, // Jika 'true', jalan dalam mode simulasi untuk tes tampilan Android sebelum API Live
    } = req.body;

    if (!req.file) {
      return res.status(400).json({ success: false, message: 'File foto/video belum dipilih.' });
    }

    const mediaPublicUrl = `${process.env.BASE_URL}/uploads/${req.file.filename}`;
    const isVideo = req.file.mimetype.startsWith('video/');

    // MODE SIMULASI (Untuk mengetes alur penuh + animasi di HP sebelum API Meta/TikTok selesai di-review)
    if (demoMode === 'true') {
      const dummyIgUrl = 'https://www.instagram.com/';
      const screenshotName = `bukti-ig-${Date.now()}.png`;
      const screenshotUrl = await captureInstagramScreenshot(dummyIgUrl, screenshotName);

      return res.json({
        success: true,
        mode: 'demo',
        links: {
          tiktok: 'https://www.tiktok.com/@akun_kamu/video/7400000000000000001',
          instagram: 'https://www.instagram.com/p/DEMO_POST_ID/',
          facebook: 'https://www.facebook.com/permalink.php?story_fbid=10000001&id=10000001',
        },
        screenshotUrl,
      });
    }

    // MODE PRODUKSI (Upload paralel ke 3 platform menggunakan token asli)
    const [tiktokResult, igResult, fbResult] = await Promise.allSettled([
      // A. Upload ke TikTok (Content Posting API)
      (async () => {
        if (!tiktokToken) throw new Error('Akun TikTok belum terhubung');
        const response = await axios.post(
          'https://open.tiktokapis.com/v2/post/publish/video/init/',
          {
            post_info: {
              title: caption.slice(0, 150),
              privacy_level: 'PUBLIC_TO_EVERYONE',
            },
            source_info: {
              source: 'PULL_FROM_URL',
              video_url: mediaPublicUrl,
            },
          },
          {
            headers: {
              Authorization: `Bearer ${tiktokToken}`,
              'Content-Type': 'application/json',
            },
          }
        );
        return response.data;
      })(),

      // B. Upload ke Instagram (Instagram Graph API)
      (async () => {
        if (!igToken || !igUserId) throw new Error('Akun Instagram Bisnis belum terhubung');
        // Langkah 1: Buat media container
        const containerParams = isVideo
          ? { media_type: 'REELS', video_url: mediaPublicUrl, caption, access_token: igToken }
          : { image_url: mediaPublicUrl, caption, access_token: igToken };

        const containerRes = await axios.post(
          `https://graph.facebook.com/v21.0/${igUserId}/media`,
          null,
          { params: containerParams }
        );
        const creationId = containerRes.data.id;

        // Langkah 2: Publish container
        const publishRes = await axios.post(
          `https://graph.facebook.com/v21.0/${igUserId}/media_publish`,
          null,
          { params: { creation_id: creationId, access_token: igToken } }
        );
        const mediaId = publishRes.data.id;

        // Langkah 3: Ambil permalink resmi postingan IG
        const detailRes = await axios.get(`https://graph.facebook.com/v21.0/${mediaId}`, {
          params: { fields: 'permalink', access_token: igToken },
        });
        return detailRes.data.permalink;
      })(),

      // C. Upload ke Facebook Page (Graph API)
      (async () => {
        if (!fbToken || !fbPageId) throw new Error('Halaman Facebook belum terhubung');
        const endpoint = isVideo
          ? `https://graph.facebook.com/v21.0/${fbPageId}/videos`
          : `https://graph.facebook.com/v21.0/${fbPageId}/photos`;

        const payload = isVideo
          ? { file_url: mediaPublicUrl, description: caption, access_token: fbToken }
          : { url: mediaPublicUrl, caption, access_token: fbToken };

        const fbRes = await axios.post(endpoint, null, { params: payload });
        const postId = fbRes.data.post_id || fbRes.data.id;
        return `https://www.facebook.com/${postId}`;
      })(),
    ]);

    const igLink = igResult.status === 'fulfilled' ? igResult.value : null;
    let screenshotUrl = null;

    // Jika postingan IG berhasil, otomatis ambil bukti screenshot-nya
    if (igLink) {
      const screenshotName = `bukti-ig-${Date.now()}.png`;
      screenshotUrl = await captureInstagramScreenshot(igLink, screenshotName);
    }

    res.json({
      success: true,
      links: {
        tiktok: tiktokResult.status === 'fulfilled' ? 'Berhasil dikirim ke antrean TikTok' : null,
        instagram: igLink,
        facebook: fbResult.status === 'fulfilled' ? fbResult.value : null,
      },
      errors: {
        tiktok: tiktokResult.status === 'rejected' ? tiktokResult.reason.message : null,
        instagram: igResult.status === 'rejected' ? igResult.reason.message : null,
        facebook: fbResult.status === 'rejected' ? fbResult.reason.message : null,
      },
      screenshotUrl,
    });
  } catch (error) {
    console.error('Error publish:', error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server.' });
  }
});

app.listen(PORT, () => {
  console.log(`Server Publikasiku berjalan di http://localhost:${PORT}`);
});