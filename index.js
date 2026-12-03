import crypto from "node:crypto";
import path from "node:path";
import os from "node:os";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadVideoForSoundSticker,
  downloadMediaMessage,
  normalizeMessageContent,
  isViewOnceMessage,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  proto,
  SoundStickerError,
  SOUND_STICKER_MAX_WEBP_BYTES,
} = await import("@xbibzlibrary/whatsbibz");
const { default: pino } = await import("pino");

const { createFeatures } = await import("./features/_registry.mjs");

const execFileAsync = promisify(execFile);

const AUTH_DIR = path.resolve("auth");
let PAIRING_PHONE = (process.env.PAIRING_PHONE || "").replace(/\D/g, "");

async function askPairingPhone() {
  if (PAIRING_PHONE) return PAIRING_PHONE;
  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(
      "Masukkan nomor WhatsApp (cth: 62812xxxx): ",
    );
    return answer.replace(/\D/g, "");
  } finally {
    rl.close();
  }
}

const logger = pino({ level: "silent" });

const STICKER_PACK_ID = "dim-dev67-pack";
const STICKER_PACK_NAME = "Created by";
const STICKER_PACK_AUTHOR = "Dim Dev67";

const MAX_IMAGE_INPUT_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_STATIC_WEBP_BYTES = 100 * 1024;
const STICKER_MAX_SECONDS = 10;
const EXIF_HEADROOM_BYTES = 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const DOWNLOAD_ATTEMPTS = 2;
const FFMPEG_TIMEOUT_MS = 60_000;

const ANIMATED_PROFILES = [
  [12, 42, 448],
  [10, 30, 384],
  [10, 18, 320],
  [8, 10, 256],
  [6, 4, 192],
];

const MAX_PARALLEL_JOBS = 3;
const MAX_WAITING_JOBS = 10;
const MAX_REMEMBERED = 500;

const MENU_TEXT = [
  "╭─────────────────────",
  "│  ✦  D I M   D E V 6 7  ✦",
  "│  _WA Bot Agents_",
  "╰─────────────────────",
  "",
  "*✦ MENU*",
  "",
  "`!s`  stiker foto/video",
  "`!sa`  stiker bersuara",
  "`!brat teks`  stiker teks",
  "`!kata teks`  stiker kata animasi",
  "`!quote teks`  kartu quote",
  "`!toimg`  stiker → foto",
  "`!tovid`  stiker gerak → video",
  "",
  "*✦ UNDUH HD*",
  "",
  "`!vid link`  video TikTok/IG/YouTube",
  "`!aud link`  audio TikTok/IG/YouTube",
  "",
  "*✦ KONTROL*",
  "",
  "`!stopall`  hentikan semua proses",
  "`!ping`  cek status bot",
  "`!m`  tampilkan menu",
  "",
  "*✦ CARA PAKAI*",
  "",
  "Stiker → kirim media + caption",
  "atau _reply_ medianya",
  "`!toimg` / `!tovid` → _reply_ stiker",
  "",
  "*✦ CATATAN*",
  "",
  `> *Durasi:* Maks ${STICKER_MAX_SECONDS} detik`,
  `> *Ukuran:* Video ${MAX_VIDEO_INPUT_BYTES / 1024 / 1024} MB`,
  `> *Foto:* ${MAX_IMAGE_INPUT_BYTES / 1024 / 1024} MB`,
  "> *Format:* JPG, PNG, WebP, MP4, MOV",
  "> *Note:* View-once tidak didukung",
  "",
  "─────────────────────",
  "*Dim Dev 67*",
  `Created by @dimdev67`,
  "",
  `_${new Date().toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" })}_`,
].join("\n");

function resolveBinaryPath(cmdName) {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    const out = execFileSync(finder, [cmdName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return out || cmdName;
  } catch {
    return cmdName;
  }
}

const FFMPEG_PATH = process.env.FFMPEG_PATH || resolveBinaryPath("ffmpeg");
const FFPROBE_PATH = process.env.FFPROBE_PATH || resolveBinaryPath("ffprobe");

class StickerError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "StickerError";
    this.code = code;
  }
}

function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value);
}

const sentMessages = new Map();
const processedIds = new Map();

let runningJobs = 0;
const waitingJobs = [];
const busySenders = new Set();

async function withJobSlot(task) {
  if (runningJobs >= MAX_PARALLEL_JOBS) {
    await new Promise((resolve) => waitingJobs.push(resolve));
  } else {
    runningJobs++;
  }
  try {
    return await task();
  } finally {
    const next = waitingJobs.shift();
    if (next) next();
    else runningJobs--;
  }
}

async function retryDownload(task) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (err) {
      const retryable = ["DOWNLOAD_FAILED", "VIDEO_DOWNLOAD_FAILED"].includes(
        err.code,
      );
      if (!retryable || attempt >= DOWNLOAD_ATTEMPTS) throw err;
      console.warn(`[DOWNLOAD] Percobaan ${attempt} gagal, mengulang...`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

function buildWhatsAppStickerExif(packName, authorName, emojis = ["🔊"]) {
  const json = Buffer.from(
    JSON.stringify({
      "sticker-pack-id": STICKER_PACK_ID,
      "sticker-pack-name": packName,
      "sticker-pack-publisher": authorName,
      emojis,
      "android-app-store-link":
        "https://play.google.com/store/apps/details?id=com.whatsapp",
      "ios-app-store-link":
        "https://apps.apple.com/app/whatsapp-messenger/id310633997",
    }),
    "utf8",
  );

  const header = Buffer.alloc(26);
  header.write("II", 0, "ascii");
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(8, 4);
  header.writeUInt16LE(1, 8);
  header.writeUInt16LE(0x5741, 10);
  header.writeUInt16LE(7, 12);
  header.writeUInt32LE(json.length, 14);
  header.writeUInt32LE(26, 18);

  return Buffer.concat([header, json]);
}

function isWebp(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 20 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  );
}

function parseWebpChunks(buffer) {
  const chunks = [];
  let pos = 12;
  while (pos + 8 <= buffer.length) {
    const type = buffer.toString("ascii", pos, pos + 4);
    const size = buffer.readUInt32LE(pos + 4);
    const end = pos + 8 + size;
    if (end > buffer.length) {
      throw new StickerError("BAD_WEBP", "Chunk WebP terpotong.");
    }
    chunks.push({ type, data: buffer.subarray(pos + 8, end) });
    pos = end + (size % 2);
  }
  return chunks;
}

function makeChunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, "ascii");
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length % 2)]);
}

function readSimpleWebpInfo(chunks) {
  const lossless = chunks.find((c) => c.type === "VP8L");
  if (lossless && lossless.data.length >= 5) {
    const bits = lossless.data.readUInt32LE(1);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
      hasAlpha: Boolean((bits >>> 28) & 1),
    };
  }
  const lossy = chunks.find((c) => c.type === "VP8 ");
  if (lossy && lossy.data.length >= 10) {
    return {
      width: lossy.data.readUInt16LE(6) & 0x3fff,
      height: lossy.data.readUInt16LE(8) & 0x3fff,
      hasAlpha: false,
    };
  }
  throw new StickerError("BAD_WEBP", "Format WebP tidak dikenali.");
}

function injectExifToWebp(webpBuffer) {
  if (!isWebp(webpBuffer)) {
    throw new StickerError("BAD_WEBP", "Hasil konversi bukan WebP.");
  }

  const chunks = parseWebpChunks(webpBuffer).filter((c) => c.type !== "EXIF");

  let vp8x = chunks.find((c) => c.type === "VP8X");
  if (vp8x) {
    const data = Buffer.from(vp8x.data);
    data[0] |= 0x08;
    vp8x.data = data;
  } else {
    const { width, height, hasAlpha } = readSimpleWebpInfo(chunks);
    const data = Buffer.alloc(10);
    data[0] = 0x08 | (hasAlpha ? 0x10 : 0);
    data.writeUIntLE(width - 1, 4, 3);
    data.writeUIntLE(height - 1, 7, 3);
    vp8x = { type: "VP8X", data };
    chunks.unshift(vp8x);
  }

  const exif = {
    type: "EXIF",
    data: buildWhatsAppStickerExif(STICKER_PACK_NAME, STICKER_PACK_AUTHOR),
  };
  const xmpIndex = chunks.findIndex((c) => c.type === "XMP ");
  chunks.splice(xmpIndex === -1 ? chunks.length : xmpIndex, 0, exif);

  const body = Buffer.concat(chunks.map((c) => makeChunk(c.type, c.data)));
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write("WEBP", 8, 4, "ascii");

  return Buffer.concat([riff, body]);
}

function getContextInfo(content) {
  return (
    content?.extendedTextMessage?.contextInfo ||
    content?.imageMessage?.contextInfo ||
    content?.videoMessage?.contextInfo
  );
}

function extractText(msg) {
  const m = normalizeMessageContent(msg?.message);
  return (
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    ""
  ).trim();
}

function findStickerSource(msg) {
  const current = normalizeMessageContent(msg.message);
  const isDirect = Boolean(current?.imageMessage || current?.videoMessage);
  const context = getContextInfo(current);
  const raw = isDirect ? msg.message : context?.quotedMessage;
  if (!raw) return null;

  const content = normalizeMessageContent(raw);
  const type = content?.imageMessage
    ? "image"
    : content?.videoMessage
      ? "video"
      : null;
  if (!type) return null;

  return {
    type,
    media: content[`${type}Message`],
    viewOnce: Boolean(msg.key.isViewOnce) || isViewOnceMessage(raw),
    key: isDirect
      ? msg.key
      : {
          remoteJid: msg.key.remoteJid,
          id: context.stanzaId,
          participant: context.participant,
        },
  };
}

async function downloadStickerSource(source) {
  const { type, media, key, viewOnce } = source;
  if (viewOnce) {
    throw new StickerError("VIEW_ONCE_REJECTED", "View-once tidak didukung.");
  }

  const mimeOk = {
    image: /^image\/(jpeg|png|webp)\b/i,
    video: /^video\/(mp4|quicktime)\b/i,
    sticker: /^image\/webp\b/i,
    audio: /^audio\/(ogg|mp4|mpeg)\b/i,
  }[type];
  if (media.mimetype && !mimeOk.test(media.mimetype)) {
    throw new StickerError("UNSUPPORTED_MEDIA", "Format tidak didukung.");
  }
  if (!media.directPath || !media.mediaKey || !media.fileSha256) {
    throw new StickerError("MEDIA_METADATA_MISSING", "Metadata tidak lengkap.");
  }

  const limit =
    type === "video" ? MAX_VIDEO_INPUT_BYTES : MAX_IMAGE_INPUT_BYTES;
  const tooLarge = () =>
    new StickerError(
      "MEDIA_TOO_LARGE",
      `Ukuran melebihi ${limit / 1024 / 1024} MiB.`,
    );
  if (Number(media.fileLength?.toString() ?? 0) > limit) throw tooLarge();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  let stream;
  try {
    stream = await downloadMediaMessage(
      { key, message: { [`${type}Message`]: { ...media, url: undefined } } },
      "stream",
      { options: { redirect: "error", signal: controller.signal } },
    );
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw tooLarge();
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks, size);
    const hash = crypto.createHash("sha256").update(buffer).digest();
    if (!size || !hash.equals(Buffer.from(media.fileSha256))) {
      throw new StickerError("MEDIA_INTEGRITY_FAILED", "Hash tidak cocok.");
    }
    return buffer;
  } catch (err) {
    if (err instanceof StickerError) throw err;
    throw new StickerError("DOWNLOAD_FAILED", "Gagal mengunduh media.", {
      cause: err,
    });
  } finally {
    clearTimeout(timer);
    stream?.destroy();
    controller.abort();
  }
}

function detectInputFormat(buffer, type) {
  if (type === "video") return "mov";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return "jpeg_pipe";
  }
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    return "png_pipe";
  }
  if (isWebp(buffer)) return "webp_pipe";
  throw new StickerError("UNSUPPORTED_MEDIA", "Format tidak didukung.");
}

async function runBinary(binary, args, timeout = FFMPEG_TIMEOUT_MS) {
  try {
    return await execFileAsync(binary, args, {
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new StickerError("FFMPEG_NOT_FOUND", "FFmpeg tidak ditemukan.");
    }
    if (err.killed) {
      throw new StickerError("FFMPEG_TIMEOUT", "Konversi terlalu lama.");
    }
    throw new StickerError("FFMPEG_FAILED", "FFmpeg gagal memproses media.", {
      cause: err,
    });
  }
}

async function encodeAudio(input, inputArgs, output, probeDuration) {
  await runBinary(FFMPEG_PATH, [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    ...inputArgs,
    "-i",
    input,
    "-t",
    String(STICKER_MAX_SECONDS),
    "-map",
    "0:a:0",
    "-vn",
    "-af",
    "loudnorm=I=-16:TP=-1.5:LRA=11",
    "-c:a",
    "libopus",
    "-b:a",
    "64k",
    "-vbr",
    "off",
    "-ac",
    "1",
    "-ar",
    "48000",
    "-f",
    "ogg",
    "-y",
    output,
  ]);

  const rawSec = Number(probeDuration) || STICKER_MAX_SECONDS;
  return {
    audio: await readFile(output),
    seconds: Math.min(
      STICKER_MAX_SECONDS,
      Math.max(1, Math.ceil(Math.min(rawSec, STICKER_MAX_SECONDS) - 0.02)),
    ),
  };
}

async function encodeStickerWebp(
  input,
  inputArgs,
  output,
  animated,
  limit,
  profiles,
) {
  const fit = (detail = 512) =>
    `scale=${detail}:${detail}:force_original_aspect_ratio=decrease:flags=bilinear,` +
    (detail < 512
      ? "scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear,"
      : "") +
    "format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000";

  for (let i = 0; i < profiles.length; ) {
    const [fps, quality, detail] = profiles[i];
    await runBinary(FFMPEG_PATH, [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      ...inputArgs,
      "-i",
      input,
      "-map",
      "0:v:0",
      "-an",
      ...(animated
        ? [
            "-t",
            String(STICKER_MAX_SECONDS),
            "-vf",
            `fps=${fps},${fit(detail)}`,
            "-c:v",
            "libwebp_anim",
            "-loop",
            "0",
          ]
        : ["-frames:v", "1", "-vf", fit(), "-c:v", "libwebp"]),
      "-q:v",
      String(quality),
      "-compression_level",
      "1",
      "-y",
      output,
    ]);
    const sticker = await readFile(output);
    if (sticker.length <= limit) {
      return {
        sticker,
        isAnimated: parseWebpChunks(sticker).some((c) => c.type === "ANMF"),
      };
    }
    const farOver = sticker.length > limit * 1.8;
    const isLast = i === profiles.length - 1;
    i += farOver && !isLast ? Math.min(2, profiles.length - 1 - i) : 1;
  }
  throw new StickerError("STICKER_TOO_LARGE", "Stiker terlalu besar.");
}

async function convertToSticker(buffer, type, { withAudio = false } = {}) {
  const format = detectInputFormat(buffer, type);
  const animated = type === "video";
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-sticker-"));

  try {
    const input = path.join(dir, "input");
    const output = path.join(dir, "sticker.webp");
    const audioOut = path.join(dir, "audio.ogg");
    await writeFile(input, buffer);

    const inputArgs = [
      "-protocol_whitelist",
      "file,pipe",
      "-f",
      format,
      ...(animated ? ["-enable_drefs", "0"] : []),
    ];

    const { stdout } = await runBinary(FFPROBE_PATH, [
      "-v",
      "error",
      ...inputArgs,
      "-show_entries",
      "stream=codec_type,width,height:format=duration",
      "-of",
      "json",
      input,
    ]);
    const probed = JSON.parse(stdout);
    const streams = probed.streams ?? [];
    const video = streams.find((s) => s.codec_type === "video");
    if (!video?.width || !video?.height) {
      throw new StickerError("INVALID_MEDIA", "Gambar/video tidak terbaca.");
    }
    if (video.width * video.height > 40_000_000) {
      throw new StickerError("MEDIA_TOO_LARGE", "Resolusi terlalu besar.");
    }
    if (withAudio && !streams.some((s) => s.codec_type === "audio")) {
      throw new StickerError("NO_AUDIO", "Video tidak punya audio.");
    }

    const profiles = animated
      ? ANIMATED_PROFILES
      : [
          [0, 85],
          [0, 65],
          [0, 40],
          [0, 15],
        ];

    const limit =
      (animated ? SOUND_STICKER_MAX_WEBP_BYTES : MAX_STATIC_WEBP_BYTES) -
      EXIF_HEADROOM_BYTES;

    if (withAudio) {
      const [sound, webpResult] = await Promise.all([
        encodeAudio(input, inputArgs, audioOut, probed.format?.duration),
        encodeStickerWebp(input, inputArgs, output, animated, limit, profiles),
      ]);
      return { ...sound, ...webpResult };
    }

    const webpResult = await encodeStickerWebp(
      input,
      inputArgs,
      output,
      animated,
      limit,
      profiles,
    );
    return webpResult;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function cloneQuoted(msg) {
  if (!msg?.message) return msg;
  const bytes = proto.Message.encode(proto.Message.fromObject(msg.message));
  return { ...msg, message: proto.Message.decode(bytes.finish()) };
}

async function send(sock, jid, content, quoted) {
  const ephemeralExpiration = getContextInfo(
    normalizeMessageContent(quoted?.message),
  )?.expiration;
  const sent = await sock.sendMessage(jid, content, {
    quoted: cloneQuoted(quoted),
    ephemeralExpiration,
  });
  if (sent?.key?.id) remember(sentMessages, sent.key.id, sent.message);
  return sent;
}

const reply = (sock, msg, text) => send(sock, msg.key.remoteJid, { text }, msg);

const react = (sock, msg, emoji) =>
  send(sock, msg.key.remoteJid, { react: { text: emoji, key: msg.key } });

async function makeRegularSticker(sock, msg, source) {
  const buffer = await retryDownload(() => downloadStickerSource(source));
  const { sticker, isAnimated } = await convertToSticker(buffer, source.type);
  await send(
    sock,
    msg.key.remoteJid,
    {
      sticker: injectExifToWebp(sticker),
      mimetype: "image/webp",
      width: 512,
      height: 512,
      isAnimated,
    },
    msg,
  );
}

async function makeSoundSticker(sock, msg) {
  const jid = msg.key.remoteJid;
  const video = await retryDownload(() =>
    downloadVideoForSoundSticker(msg, { timeoutMs: DOWNLOAD_TIMEOUT_MS }),
  );
  const converted = await convertToSticker(video, "video", {
    withAudio: true,
  });

  const stickerWithExif = injectExifToWebp(converted.sticker);

  const [{ stickerMessage }, { audioMessage }] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: stickerWithExif,
        mimetype: "image/webp",
        width: 512,
        height: 512,
        isAnimated: converted.isAnimated,
      },
      { upload: sock.waUploadToServer },
    ),
    prepareWAMessageMedia(
      {
        audio: converted.audio,
        mimetype: "audio/ogg; codecs=opus",
        seconds: converted.seconds,
        ptt: false,
      },
      { upload: sock.waUploadToServer },
    ),
  ]);

  if (!stickerMessage?.directPath || !audioMessage?.directPath) {
    throw new StickerError("UPLOAD_FAILED", "Upload media gagal.");
  }

  stickerMessage.audioMessage = audioMessage;

  const full = generateWAMessageFromContent(
    jid,
    { audioStickerMessage: { message: { stickerMessage } } },
    {
      userJid: sock.user.id,
      quoted: cloneQuoted(msg),
      ephemeralExpiration: getContextInfo(normalizeMessageContent(msg.message))
        ?.expiration,
    },
  );
  remember(sentMessages, full.key.id, full.message);
  await sock.relayMessage(jid, full.message, { messageId: full.key.id });
}

function formatStickerError(err) {
  const messages = {
    VIDEO_NOT_FOUND:
      "Kirim video dengan caption !sticker atau reply video lalu ketik !sticker.",
    VIEW_ONCE_REJECTED: "Media sekali lihat (view-once) tidak didukung.",
    NO_AUDIO: "Video tidak punya audio. Pakai !s untuk stiker tanpa suara.",
    SILENT_AUDIO:
      "Audio video hening atau terlalu pelan. Pakai !s untuk stiker biasa.",
    STICKER_TOO_LARGE:
      "Stiker masih melebihi batas ukuran. Coba video lebih pendek.",
    VIDEO_TOO_LARGE: "Ukuran video melebihi batas 20 MiB.",
    MEDIA_TOO_LARGE: err?.message,
    UNSUPPORTED_VIDEO: "Hanya video MP4/MOV yang didukung.",
    UNSUPPORTED_MEDIA:
      "Format tidak didukung. Gunakan JPG, PNG, WebP, atau MP4.",
    INVALID_VIDEO: "Video rusak atau tidak bisa dibaca.",
    INVALID_MEDIA: "Media rusak atau tidak bisa dibaca.",
    VIDEO_METADATA_MISSING: "Data media tidak lengkap. Minta kirim ulang.",
    MEDIA_METADATA_MISSING: "Data media tidak lengkap. Minta kirim ulang.",
    VIDEO_DOWNLOAD_FAILED:
      "Gagal mengunduh video. Koneksi lambat atau media kedaluwarsa, coba kirim ulang.",
    DOWNLOAD_FAILED: "Gagal mengunduh media. Coba kirim ulang.",
    MEDIA_INTEGRITY_FAILED: "File unduhan tidak cocok. Coba kirim ulang.",
    FFMPEG_NOT_FOUND: "FFmpeg belum terpasang di server bot.",
    FFMPEG_TIMEOUT:
      "Proses konversi terlalu lama. Coba media yang lebih kecil.",
    FFMPEG_FAILED: "FFmpeg gagal memproses media ini.",
    UPLOAD_FAILED: "Gagal mengunggah stiker. Coba lagi.",
  };
  const known = err instanceof StickerError || err instanceof SoundStickerError;
  return (known && messages[err.code]) || "Terjadi kesalahan. Coba lagi.";
}

async function handleStickerCommand(sock, msg, command) {
  const withSound = command === "!sa";
  const source = findStickerSource(msg);

  if (!source || (withSound && source.type !== "video")) {
    await react(sock, msg, "❌").catch(() => {});
    return;
  }

  const busyKey = `${msg.key.remoteJid}:${msg.key.participant || msg.key.id}`;
  if (busySenders.has(busyKey) || waitingJobs.length >= MAX_WAITING_JOBS) {
    await react(sock, msg, "⏳").catch(() => {});
    return;
  }

  busySenders.add(busyKey);
  // React centang ijo di awal: proses dimulai, tanpa teks.
  await react(sock, msg, "⏳").catch(() => {});
  try {
    await withJobSlot(async () => {
      if (withSound) {
        await makeSoundSticker(sock, msg);
      } else {
        await makeRegularSticker(sock, msg, source);
      }
    });
    await react(sock, msg, "✅").catch((err) =>
      console.error("[REACT]", err.message),
    );
  } catch (err) {
    console.error(`[${command}]`, err.code || "", err.message, err.cause || "");
    await react(sock, msg, "❌").catch(() => {});
  } finally {
    busySenders.delete(busyKey);
  }
}

const features = createFeatures({
  send,
  reply,
  react,
  runBinary,
  downloadStickerSource,
  retryDownload,
  injectExifToWebp,
  formatMediaError: formatStickerError,
  normalizeMessageContent,
  ffmpegPath: FFMPEG_PATH,
  ffprobePath: FFPROBE_PATH,
});

function normalizeJidUser(jid = "") {
  return String(jid).split("@")[0].split(":")[0];
}

function isSelfChat(sock, remoteJid) {
  if (!remoteJid || !sock.user) return false;
  const target = normalizeJidUser(remoteJid);
  if (!target) return false;
  return [sock.user.id, sock.user.lid]
    .filter(Boolean)
    .some((jid) => normalizeJidUser(jid) === target);
}

async function handleMessage(sock, msg) {
  const { remoteJid, id, fromMe } = msg?.key ?? {};
  if (!msg?.message || !remoteJid) return;
  if (remoteJid.endsWith("@broadcast") || remoteJid.endsWith("@newsletter")) {
    return;
  }

  const isGroup = remoteJid.endsWith("@g.us");
  const text = extractText(msg);
  const firstWord = text.split(/\s+/)[0] || "";
  const command = firstWord.toLowerCase();

  if (isGroup) {
    const isActivating = command === "!dimactive";
    if (!isActivating && !features.isGroupAllowed(remoteJid)) return;
  } else if (fromMe && !isSelfChat(sock, remoteJid)) {
    return;
  }

  const known = ["!ping", "!m", "!s", "!sa", ...features.commands];
  if (!known.includes(command)) return;

  const dedupKey = `${remoteJid}:${id}`;
  if (processedIds.has(dedupKey)) return;
  remember(processedIds, dedupKey, true);

  if (command === "!ping") {
    await reply(sock, msg, "pong");
  } else if (command === "!m") {
    await reply(sock, msg, MENU_TEXT);
  } else if (command === "!s" || command === "!sa") {
    await handleStickerCommand(sock, msg, command);
  } else {
    const args = text.slice(firstWord.length).trim();
    await features.handle(sock, msg, command, args);
  }
}

let reconnectAttempts = 0;
let reconnectTimer = null;

function scheduleReconnect(immediate = false) {
  if (reconnectTimer) return;
  const delay = immediate
    ? 0
    : Math.min(2000 * 2 ** reconnectAttempts++, 60_000);
  console.log(`[BOT] Menyambung ulang dalam ${delay / 1000} dtk...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch((err) => {
      console.error("[BOT] Gagal menyambung:", err.message);
      scheduleReconnect();
    });
  }, delay);
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger,
    printQRInTerminal: false,
    // Nama perangkat yang tampil di "Perangkat tertaut" WhatsApp.
    browser: ["Dim Bot", "Safari", "macOS"],
    autoFollowChannel: false,
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async (key) => sentMessages.get(key.id),
  });

  sock.ev.on("creds.update", saveCreds);

  // Minta pairing code (format K4HW-5DFA) bila akun belum terdaftar.
  if (!sock.authState?.creds?.registered) {
    const phone = await askPairingPhone();
    if (phone) {
      try {
        let code = await sock.requestPairingCode(phone);
        code = code?.match(/.{1,4}/g)?.join("-") ?? code;
        console.log("=== PAIRING CODE WHATSAPP ===");
        console.log(`[BOT] Pairing code: ${code}`);
        console.log(
          "[BOT] Buka WhatsApp > Perangkat tertaut > Tautkan perangkat > masukkan kode.",
        );
      } catch (err) {
        console.error("[BOT] Gagal meminta pairing code:", err.message);
      }
    } else {
      console.warn("[BOT] Nomor kosong. Pairing dibatalkan.");
    }
  }

  sock.ev.on(
    "connection.update",
    async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        console.warn("[BOT] QR diterima. Mode pairing aktif — QR diabaikan.");
      }

      if (connection === "open") {
        reconnectAttempts = 0;
        console.log("[BOT] Terhubung ke WhatsApp:", sock.user?.id || "Unknown");
      }

      if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log(`[BOT] Koneksi tertutup (code: ${code ?? "unknown"}).`);

        if (code === DisconnectReason.loggedOut) {
          console.log(
            "[BOT] Sesi logout. Hapus folder auth lalu jalankan ulang.",
          );
        } else if (code === DisconnectReason.connectionReplaced) {
          console.log("[BOT] Sesi dipakai proses lain. Matikan salah satunya.");
        } else if (code === DisconnectReason.forbidden) {
          console.log("[BOT] Akses ditolak WhatsApp (cek status akun).");
        } else {
          scheduleReconnect(code === DisconnectReason.restartRequired);
        }
      }
    },
  );

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      handleMessage(sock, msg).catch((err) =>
        console.error("[MESSAGE]", err.message),
      );
    }
  });
}

process.on("unhandledRejection", (err) => console.error("[UNHANDLED]", err));

startBot().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
