// !quote [teks | nama | @handle]  — kartu quote dengan foto profil WhatsApp pengirim.
//
// Cara pakai:
//   !quote Ini kata-kata saya                     -> nama & handle otomatis dari pengirim WA
//   !quote Teks saya | Nama Tampil | @handle      -> custom nama & handle
//   !quote Teks saya | @handle                    -> custom handle saja
//   (reply pesan teks) !quote                     -> pakai teks & profil pesan yang direply
//   (reply foto) !quote Ini kata-kata saya        -> ambil foto dari pesan yang direply (abaikan caption/teks foto)

import { UserErr, isAborted, fastFetch, UA } from "./_shared.mjs";

// Ukuran kartu 1200x600 (rasio 2:1, lebih proporsional & tidak gepeng seperti 16:9).
const CARD_W = 1200;
const CARD_H = 600;
const MAX_QUOTE_LEN = 260;

// Layout & margin (1200x600).
const PAD_X = 48;
const PAD_Y = 44;
const PHOTO_W = 530; // Sisi kiri (0..530), memudar ke hitam pekat di kanan.
// Area hitam efektif di kanan mulai ~510 sampai 1152 (lebar ~642px), titik tengahnya ~835.
const RIGHT_CENTER_X = 835;

function wrapText(text, maxChars) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if ((cur + " " + w).length <= maxChars) {
      cur += " " + w;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getInitials(label) {
  const clean = String(label || "")
    .replace(/^@/, "")
    .trim();
  if (!clean) return "?";
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

// Cek apakah pesan yang direply berupa media/foto (bukan sekadar pesan teks).
function getQuotedMediaInfo(quotedMessage) {
  if (!quotedMessage) return null;
  if (quotedMessage.imageMessage) {
    return { type: "image", media: quotedMessage.imageMessage };
  }
  if (quotedMessage.videoMessage) {
    return { type: "video", media: quotedMessage.videoMessage };
  }
  if (quotedMessage.stickerMessage) {
    return { type: "sticker", media: quotedMessage.stickerMessage };
  }
  return null;
}

// Ambil buffer media dari pesan yang direply jika tersedia di ctx/sock.
async function getQuotedMediaBuffer(ctx, sock, msg) {
  const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const mediaInfo = getQuotedMediaInfo(quoted);
  if (!mediaInfo) return null;

  try {
    if (typeof ctx.downloadMedia === "function") {
      const buf = await ctx.downloadMedia(quoted, mediaInfo.type);
      if (Buffer.isBuffer(buf) && buf.length >= 64) return buf;
    }
    if (typeof sock.downloadMediaMessage === "function") {
      const fakeMsg = { message: quoted };
      const buf = await sock.downloadMediaMessage(fakeMsg, "buffer", {});
      if (Buffer.isBuffer(buf) && buf.length >= 64) return buf;
    }
  } catch {
    return null;
  }
  return null;
}

// Ambil foto profil WhatsApp. Return Buffer atau null bila tidak ada.
async function getProfilePic(sock, jid) {
  try {
    const url = await sock.profilePictureUrl(jid, "image");
    if (!url) return null;
    const res = await fastFetch(
      url,
      { headers: { "User-Agent": UA, Connection: "keep-alive" } },
      6_000,
    );
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 64) return null;
    return buf;
  } catch {
    return null;
  }
}

// Fallback visual di sisi kiri bila tidak ada foto profil maupun foto yang direply.
async function buildFallbackLeftLayer(sharp, label) {
  const initials = escXml(getInitials(label));
  const fallbackSvg = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${PHOTO_W}" height="${CARD_H}" viewBox="0 0 ${PHOTO_W} ${CARD_H}">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#171717" stop-opacity="1"/>
      <stop offset="65%" stop-color="#0d0d0d" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="1"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${PHOTO_W}" height="${CARD_H}" fill="url(#bgGrad)"/>
  <circle cx="${Math.round(PHOTO_W * 0.45)}" cy="${Math.round(CARD_H * 0.5)}" r="84" fill="#222222" stroke="#343434" stroke-width="2"/>
  <text
    x="${Math.round(PHOTO_W * 0.45)}"
    y="${Math.round(CARD_H * 0.5) + 18}"
    text-anchor="middle"
    font-family="DejaVu Sans, Arial, Helvetica, sans-serif"
    font-size="52"
    font-weight="500"
    fill="#bdbdbd"
  >${initials}</text>
</svg>`,
  );

  return sharp({
    create: {
      width: PHOTO_W,
      height: CARD_H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    },
  })
    .composite([{ input: fallbackSvg, left: 0, top: 0, blend: "over" }])
    .png()
    .toBuffer();
}

// Hitung ukuran font dan batas karakter per baris secara proporsional
// agar memanfaatkan lebar ruang kanan tanpa menyentuh fade foto di kiri.
function getTypography(quoteLen) {
  if (quoteLen <= 55) {
    return { maxChars: 24, quoteFontSize: 48 };
  }
  if (quoteLen <= 110) {
    return { maxChars: 28, quoteFontSize: 42 };
  }
  if (quoteLen <= 180) {
    return { maxChars: 31, quoteFontSize: 38 };
  }
  return { maxChars: 34, quoteFontSize: 34 };
}

export async function renderQuoteCard(ctx, { picBuf, name, handle, quote }) {
  const sharp = await ctx.getSharp();

  const cleanQuote = quote.trim();
  if (!cleanQuote) throw new UserErr("Teks quote kosong.");

  let { maxChars, quoteFontSize } = getTypography(cleanQuote.length);
  let lines = wrapText(cleanQuote, maxChars);

  // Jika masih lebih dari 6 baris (misal banyak kata pendek), lebarkan sedikit wrap & kecilkan font.
  if (lines.length > 6) {
    maxChars += 4;
    quoteFontSize = Math.max(30, quoteFontSize - 4);
    lines = wrapText(cleanQuote, maxChars).slice(0, 7);
  }

  // --- 1. Layer foto kiri (dengan fallback jika foto profil tidak tersedia) ---
  let leftLayer;
  if (picBuf) {
    const resizedPhoto = await sharp(picBuf)
      .resize(PHOTO_W, CARD_H, { fit: "cover", position: "top" })
      .greyscale()
      .modulate({ brightness: 0.9, contrast: 1.05 })
      .png()
      .toBuffer();

    const gradSvg = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${PHOTO_W}" height="${CARD_H}" viewBox="0 0 ${PHOTO_W} ${CARD_H}">
  <defs>
    <linearGradient id="fadeRight" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#000000" stop-opacity="0"/>
      <stop offset="45%" stop-color="#000000" stop-opacity="0.18"/>
      <stop offset="78%" stop-color="#000000" stop-opacity="0.82"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="1"/>
    </linearGradient>
    <linearGradient id="fadeBottom" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#000000" stop-opacity="0"/>
      <stop offset="82%" stop-color="#000000" stop-opacity="0"/>
      <stop offset="100%" stop-color="#000000" stop-opacity="0.7"/>
    </linearGradient>
  </defs>
  <rect x="0" y="0" width="${PHOTO_W}" height="${CARD_H}" fill="url(#fadeRight)"/>
  <rect x="0" y="0" width="${PHOTO_W}" height="${CARD_H}" fill="url(#fadeBottom)"/>
</svg>`,
    );

    leftLayer = await sharp(resizedPhoto)
      .composite([{ input: gradSvg, left: 0, top: 0, blend: "over" }])
      .png()
      .toBuffer();
  } else {
    leftLayer = await buildFallbackLeftLayer(sharp, name || handle);
  }

  // --- 2. Layer teks kanan (ketebalan sedang / 500, memanfaatkan ruang lebar kanan) ---
  const displayName = (name || "Anonim").trim();
  const cleanHandle = handle
    ? handle.startsWith("@")
      ? handle
      : `@${handle}`
    : "";

  const authorFontSize = 26;
  const handleFontSize = 20;
  const lineH = Math.round(quoteFontSize * 1.24);
  const quoteBlockH = lines.length * lineH;

  const extraBelow =
    18 + authorFontSize + (cleanHandle ? 10 + handleFontSize : 0);
  const totalTextH = quoteBlockH + extraBelow;
  const startY = Math.max(
    PAD_Y + quoteFontSize * 0.85,
    Math.round((CARD_H - totalTextH) / 2 + quoteFontSize * 0.78),
  );

  const tspans = lines
    .map((ln, idx) => {
      const y = startY + idx * lineH;
      return `<tspan x="${RIGHT_CENTER_X}" y="${y}">${escXml(ln)}</tspan>`;
    })
    .join("");

  const authorY = startY + (lines.length - 1) * lineH + 50;
  const handleY = authorY + 32;
  const watermarkX = CARD_W - PAD_X;
  const watermarkY = CARD_H - Math.round(PAD_Y * 0.65);

  const textSvg = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}">
  <rect x="0" y="0" width="${CARD_W}" height="${CARD_H}" fill="transparent"/>

  <text
    text-anchor="middle"
    font-family="DejaVu Sans, Arial, Helvetica, sans-serif"
    font-size="${quoteFontSize}"
    font-weight="500"
    fill="#ffffff"
  >${tspans}</text>

  <text
    x="${RIGHT_CENTER_X}"
    y="${authorY}"
    text-anchor="middle"
    font-family="DejaVu Sans, Arial, Helvetica, sans-serif"
    font-size="${authorFontSize}"
    font-style="italic"
    fill="#d4d4d4"
  >- ${escXml(displayName)}</text>

  ${
    cleanHandle
      ? `<text
    x="${RIGHT_CENTER_X}"
    y="${handleY}"
    text-anchor="middle"
    font-family="DejaVu Sans, Arial, Helvetica, sans-serif"
    font-size="${handleFontSize}"
    font-weight="400"
    fill="#969696"
  >${escXml(cleanHandle)}</text>`
      : ""
  }

  <text
    x="${watermarkX}"
    y="${watermarkY}"
    text-anchor="end"
    font-family="DejaVu Sans, Arial, Helvetica, sans-serif"
    font-size="16"
    fill="#707070"
  >Make it a Quote (Dim Dev67)</text>
</svg>`,
  );

  // --- 3. Rakit kanvas final 1200x600 ---
  const compositeLayers = [
    {
      input: leftLayer,
      left: 0,
      top: 0,
      blend: "over",
    },
    {
      input: textSvg,
      left: 0,
      top: 0,
      blend: "over",
    },
  ];

  return sharp({
    create: {
      width: CARD_W,
      height: CARD_H,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    },
  })
    .composite(compositeLayers)
    .png()
    .toBuffer();
}

function getSender(sock, msg) {
  const ctx = msg.message?.extendedTextMessage?.contextInfo;
  const quotedParticipant = ctx?.participant;
  const jid =
    quotedParticipant ||
    msg.key.participant ||
    msg.key.remoteJid ||
    sock.user?.id;
  const name = quotedParticipant ? "" : msg.pushName || "";
  const num = String(jid || "")
    .split("@")[0]
    .split(":")[0];
  return {
    jid,
    name: name || (num ? `+${num}` : "Anonim"),
    handle: num ? `@${num}` : "@anonim",
    num,
  };
}

function parseArgs(args, msg) {
  const raw = (args || "").trim();
  let customName = null;
  let handle = null;

  const parts = raw.split("|").map((p) => p.trim());
  const textPart = parts[0] || "";

  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    if (seg.startsWith("@") && !handle) {
      handle = seg;
    } else if (!customName) {
      customName = seg;
    }
  }

  let finalText = textPart;
  const quoted = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const isQuotedMedia = Boolean(getQuotedMediaInfo(quoted));

  // Kalau me-reply foto/media: ambil fotonya saja, jangan ambil caption/teks foto.
  // Kalau me-reply pesan teks biasa dan argumen teks kosong: ambil teks pesan yang direply.
  if (!finalText && quoted && !isQuotedMedia) {
    const q = quoted.conversation || quoted.extendedTextMessage?.text || "";
    finalText = (q || "").trim();
  }

  return { text: finalText, customName, handle, isQuotedMedia };
}

async function quote(ctx, sock, msg, { text, customName, handle, sender }) {
  isAborted();
  const { send } = ctx;

  // Prioritas foto kiri: foto dari pesan yang direply (jika ada), lalu foto profil WA,
  // lalu fallback avatar gelap berinisial bila tidak ada foto profil.
  const quotedPicBuf = await getQuotedMediaBuffer(ctx, sock, msg).catch(
    () => null,
  );
  const picBuf =
    quotedPicBuf || (await getProfilePic(sock, sender.jid).catch(() => null));

  const finalName = customName || sender.name;
  const finalHandle = handle || sender.handle;

  const png = await renderQuoteCard(ctx, {
    picBuf,
    name: finalName,
    handle: finalHandle,
    quote: text,
  });

  await send(
    sock,
    msg.key.remoteJid,
    { image: png, mimetype: "image/png" },
    msg,
  );
}

export const commands = ["!quote"];

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      const { text, customName, handle } = parseArgs(args, msg);
      if (!text) {
        throw new UserErr(
          "Format: !quote teks kamu (atau reply pesan). Opsional: | Nama | @handle",
        );
      }
      if (text.length > MAX_QUOTE_LEN) {
        throw new UserErr(`Teks maksimal ${MAX_QUOTE_LEN} karakter.`);
      }
      const sender = getSender(sock, msg);
      return () => quote(ctx, sock, msg, { text, customName, handle, sender });
    },
  };
}
