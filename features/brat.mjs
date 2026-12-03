// !brat teks  — stiker teks bergaya brat

import {
  UserErr,
  isAborted,
  splitBrat,
  bratSize,
  getIosEmoji,
  MAX_BRAT_LEN,
  MAX_BRAT_LINES,
} from "./_shared.mjs";

async function makeBlank(sharp, w, h) {
  return sharp({
    create: {
      width: Math.max(8, w),
      height: Math.max(8, h),
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .png()
    .toBuffer();
}

async function txtSeg(sharp, str, sz) {
  const th = Math.max(22, sz);
  const trimmed = str.trim();
  if (!trimmed) {
    const sw = Math.max(8, Math.round(th * 0.35));
    return { buf: await makeBlank(sharp, sw, th), w: sw, h: th, kind: "txt" };
  }

  const esc = trimmed
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  try {
    const { data, info } = await sharp({
      text: {
        text: `<span foreground="#111111" font_family="Arial" font_weight="normal">${esc}</span>`,
        dpi: 260,
        rgba: true,
      },
    })
      .png()
      .toBuffer({ resolveWithObject: true });

    const tw = Math.max(
      8,
      Math.min(472, Math.round(info.width * (th / Math.max(1, info.height)))),
    );
    const buf = await sharp(data)
      .resize(tw, th, { fit: "fill" })
      .png()
      .toBuffer();
    return { buf, w: tw, h: th, kind: "txt" };
  } catch {
    const tw = Math.max(
      16,
      Math.min(472, [...trimmed].length * Math.round(th * 0.55)),
    );
    return { buf: await makeBlank(sharp, tw, th), w: tw, h: th, kind: "txt" };
  }
}

async function brat(ctx, sock, msg, text, sig) {
  const { getSharp, injectExifToWebp, send } = ctx;
  isAborted(sig);
  const sharp = await getSharp();
  const toks = splitBrat(text);
  const uniq = [...new Set(toks.filter((x) => x.t === "em").map((x) => x.v))];
  const emMap = new Map(
    (
      await Promise.all(uniq.map(async (e) => [e, await getIosEmoji(e)]))
    ).filter(([, b]) => Boolean(b)),
  );

  const sz = bratSize(text);
  const gap = Math.round(sz * 0.14);
  const maxW = 472;

  const lines = [[]];
  let curW = 0;

  for (const tok of toks) {
    if (tok.t === "nl") {
      lines.push([]);
      curW = 0;
      continue;
    }
    if (tok.t === "em") {
      const rawEm = emMap.get(tok.v);
      if (!rawEm) continue;
      const iconSz = Math.round(sz * 1.3);
      const buf = await sharp(rawEm)
        .resize(iconSz, iconSz, {
          fit: "contain",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer();

      if (curW + iconSz > maxW && lines.at(-1).length > 0) {
        lines.push([]);
        curW = 0;
      }
      lines.at(-1).push({ buf, w: iconSz, h: iconSz, kind: "em" });
      curW += iconSz + Math.round(sz * 0.14);
      continue;
    }

    for (const w of tok.v.split(/(\s+)/).filter(Boolean)) {
      const seg = await txtSeg(sharp, w, sz);
      if (
        curW + seg.w > maxW &&
        lines.at(-1).length > 0 &&
        w.trim().length > 0
      ) {
        lines.push([]);
        curW = 0;
      }
      lines.at(-1).push(seg);
      curW += seg.w;
    }
  }

  const activeLines = lines.filter((l) => l.length > 0);
  if (!activeLines.length) throw new UserErr("Teks tidak valid.");

  const rowHeights = activeLines.map((l) => Math.max(...l.map((x) => x.h), sz));
  const totalH =
    rowHeights.reduce((a, b) => a + b, 0) +
    Math.max(0, activeLines.length - 1) * gap;

  const comps = [];
  let y = Math.max(12, Math.round((512 - totalH) / 2));

  for (let r = 0; r < activeLines.length; r++) {
    let x = 20;
    const baseY = y + Math.round(rowHeights[r] * 0.88);
    for (const item of activeLines[r]) {
      const iy =
        item.kind === "em"
          ? baseY - Math.round(item.h * 0.86)
          : y + Math.round((rowHeights[r] - item.h) / 2);
      if (x < 492) {
        comps.push({
          input: item.buf,
          left: x,
          top: Math.max(0, Math.min(512 - item.h, iy)),
        });
      }
      x += item.w;
    }
    y += rowHeights[r] + gap;
  }

  const flat = await sharp({
    create: { width: 512, height: 512, channels: 4, background: "#ffffff" },
  })
    .composite(comps)
    .png()
    .toBuffer();

  const webp = await sharp(flat).blur(1.2).webp({ quality: 80 }).toBuffer();

  await send(
    sock,
    msg.key.remoteJid,
    {
      sticker: injectExifToWebp(webp),
      mimetype: "image/webp",
      width: 512,
      height: 512,
      isAnimated: false,
    },
    msg,
  );
}

// Ambil teks brat dari body pesan / argumen / quoted.
function extractBratText(ctx, msg, args) {
  const { normalizeMessageContent } = ctx;
  const cur = normalizeMessageContent(msg.message);
  const rawBody =
    cur?.conversation ??
    cur?.extendedTextMessage?.text ??
    cur?.imageMessage?.caption ??
    cur?.videoMessage?.caption ??
    "";
  const afterCmd = rawBody.replace(/^!brat(?:\s+|$)/i, "");
  const qm = normalizeMessageContent(
    cur?.extendedTextMessage?.contextInfo?.quotedMessage,
  );
  const qText =
    qm?.conversation ??
    qm?.extendedTextMessage?.text ??
    qm?.imageMessage?.caption ??
    qm?.videoMessage?.caption ??
    "";
  return (afterCmd || args || qText).replace(/\r?\n+/g, "\n").trim();
}

export const commands = ["!brat"];

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      const text = extractBratText(ctx, msg, args);
      if (!text) throw new UserErr("Format: !brat teks kamu");
      if (text.length > MAX_BRAT_LEN) {
        throw new UserErr(`Teks maksimal ${MAX_BRAT_LEN} karakter.`);
      }
      if (text.split("\n").length > MAX_BRAT_LINES) {
        throw new UserErr(`Teks maksimal ${MAX_BRAT_LINES} baris.`);
      }
      return () => brat(ctx, sock, msg, text, sig);
    },
  };
}
