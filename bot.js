import { Telegraf } from "telegraf";
import { Pool } from "pg";
import { execFile, spawn } from "child_process";
import { URL } from "url";
import 'dotenv/config';

const BOT_TOKEN = process.env.BOT_TOKEN;            // Telegram bot token
const DATABASE_URL = process.env.DATABASE_URL;      // e.g. postgres://user:pass@host:5432/db

if (!BOT_TOKEN || !DATABASE_URL) {
    console.error("Set BOT_TOKEN and DATABASE_URL env vars");
    process.exit(1);
}

const bot = new Telegraf(BOT_TOKEN);
const db = new Pool({ connectionString: DATABASE_URL });

// --- helpers ---
function detectPlatform(rawUrl) {
    try {
        const host = new URL(rawUrl).host.replace(/^www\./, "");
        if (/(youtube\.com|youtu\.be)$/.test(host)) return "youtube";
        if (/tiktok\.com$/.test(host)) return "tiktok";
        if (/instagram\.com$/.test(host)) return "instagram";
        return host;
    } catch {
        return "unknown";
    }
}

function ytDlpJson(url) {
    // metadata olish uchun: video_id, title, duration, thumbnails, etc.
    return new Promise((resolve, reject) => {
        const args = [
            "-J",                // dumpSingleJson
            "--no-warnings",
            "--no-check-certificates",
            "--restrict-filenames",
            url,
        ];
        execFile("yt-dlp", args, { maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) return reject(err);
            try {
                resolve(JSON.parse(stdout));
            } catch (e) {
                reject(e);
            }
        });
    });
}

// function ytDlpStream(url) {
//     // Videni stdout’ga chiqarib beradigan oqim
//     // "best mp4" birikmasi: avvalo muxandislikda mos formatlar
//     const args = [
//         "-f", "bv*+ba/b",             // eng yaxshi video+audio yoki fallback
//         "--merge-output-format", "mp4",
//         "--no-warnings",
//         "--no-check-certificates",
//         "-o", "-",                    // STDOUT ga
//         url,
//     ];
//     const child = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
//     return child;
// }

function ytDlpStream(url, platform) {
  const base = ["--no-warnings", "--no-check-certificates", "--no-playlist"];
  let args;
  if (platform === "youtube") 
    args = [
      "-f", "18",        // <- aniq 18
      "-o", "-", url     // stdout
      // agar kerak bo'lsa ffmpeg joylashuvi:
      // "--ffmpeg-location", "/opt/homebrew/bin/ffmpeg",
    ];
  else 
    args = ["-f", "bv*+ba/b", "--merge-output-format", "mp4", "-o", "-", url];
  
  return spawn("yt-dlp", [...base, ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

async function saveRecord({ platform, video_id, telegram_file_id }) {
    await db.query(
        `INSERT INTO video_records(platform, video_id, telegram_file_id)
     VALUES ($1,$2,$3)
     ON CONFLICT (platform, video_id) DO UPDATE SET telegram_file_id=EXCLUDED.telegram_file_id`,
        [platform, video_id, telegram_file_id]
    );
}

// --- bot logic ---
bot.start((ctx) =>
    ctx.reply("Link yuboring. Men videoni diskka saqlamasdan oqim qilib yuboraman va ID’larni bazaga yozaman.")
);

bot.on("text", async (ctx) => {
    const url = (ctx.message.text || "").trim();
    if (!/^https?:\/\//i.test(url)) return ctx.reply("URL yuboring.");

    const extracted = extractFromUrl(url);
    const platform = extracted?.platform || detectPlatform(url);
    let videoId = extracted?.video_id;

    const wait = await ctx.reply(`Tekshirilmoqda... (${platform})`);

    try {
        if (!videoId) {
            const meta = await ytDlpJson(url);
            videoId = meta?.id || "unknown";
        }
        const caption = `Video\n\nplatform: ${platform}\nvideo_id: ${videoId}`;

        // 1) Keshni tekshirish va sinab ko‘rish
        const found = await getRecord(platform, videoId);
        if (found?.telegram_file_id) {
            try {
                const m = await ctx.replyWithVideo(found.telegram_file_id, { caption, supports_streaming: true });
                if (m?.video?.duration && m.video.duration > 0) {
                    await ctx.telegram.editMessageText(wait.chat.id, wait.message_id, undefined,
                        `♻️ Keshdan yuborildi.\nplatform: ${platform}\nvideo_id: ${videoId}`);
                    return;
                }
                // duration 0 bo‘lsa — kesh yomon. O‘chirib, qayta yuklaymiz.
                await deleteRecord(platform, videoId);
            } catch {
                await deleteRecord(platform, videoId);
            }
        }

        // 2) Real oqim bilan to‘g‘ridan yuborish
        const dl = ytDlpStream(url, platform);
        const sent = await ctx.replyWithVideo(
            { source: dl.stdout, filename: `${videoId}.mp4` },
            { caption, supports_streaming: true }
        );
        const fileId = sent?.video?.file_id || sent?.document?.file_id;
        if (fileId && sent?.video?.duration > 0) {
            await saveRecord({ platform, video_id: videoId, telegram_file_id: fileId });
            await ctx.telegram.editMessageText(wait.chat.id, wait.message_id, undefined,
                `✅ Yangi yuklandi va saqlandi.\nplatform: ${platform}\nvideo_id: ${videoId}`);
        } else {
            await ctx.telegram.editMessageText(wait.chat.id, wait.message_id, undefined,
                `⚠️ Yuborildi, lekin duration 0. ffmpeg/formatni tekshiring.`);
        }
    } catch (e) {
        console.error(e);
        await ctx.telegram.editMessageText(wait.chat.id, wait.message_id, undefined, "❌ Xatolik.");
    }
});


// DB’dan yozuvni olish
async function getRecord(platform, video_id) {
    const q = `SELECT telegram_file_id FROM video_records WHERE platform=$1 AND video_id=$2 LIMIT 1`;
    const { rows } = await db.query(q, [platform, video_id]);
    return rows[0] || null;
}

async function deleteRecord(platform, video_id) {
    await db.query(`DELETE FROM video_records WHERE platform=$1 AND video_id=$2`, [platform, video_id]);
}

// --- helper: URL dan platforma va video_id ajratish
function extractFromUrl(rawUrl) {
    try {
        const u = new URL(rawUrl);
        const host = u.hostname.replace(/^www\./, "");
        const path = u.pathname.replace(/\/+$/, ""); // trailing / ni olib tashla
        // Instagram: /reel/{shortcode} yoki /reels/{shortcode} yoki /p/{shortcode} yoki /tv/{shortcode}
        if (host === "instagram.com" || host.endsWith("instagram.com")) {
            const m = path.match(/^\/(?:reel|reels|p|tv)\/([^\/?#]+)/i);
            if (m) return { platform: "instagram", video_id: m[1] };
        }
        // TikTok: /@user/video/{id}   (vm.tiktok.com qisqa linklar redirect; bunda fallback ishlaydi)
        if (host === "tiktok.com" || host.endsWith("tiktok.com")) {
            const m = path.match(/^\/@[^\/]+\/video\/(\d+)/i);
            if (m) return { platform: "tiktok", video_id: m[1] };
        }
        // YouTube:
        // youtu.be/{id}
        if (host === "youtu.be") {
            const m = path.match(/^\/([^\/?#]+)/);
            if (m) return { platform: "youtube", video_id: m[1] };
        }
        // youtube.com/watch?v=ID
        if (host === "youtube.com" || host.endsWith("youtube.com")) {
            const v = u.searchParams.get("v");
            if (v) return { platform: "youtube", video_id: v };
            // /shorts/{id} yoki /embed/{id}
            const m = path.match(/^\/(?:shorts|embed|live)\/([^\/?#]+)/i);
            if (m) return { platform: "youtube", video_id: m[1] };
        }
        return null;
    } catch {
        return null;
    }
}



bot.launch().then(() => console.log("Bot running"));

// Graceful stop
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
