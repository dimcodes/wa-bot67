import path from "node:path";
import fs from "node:fs/promises";
import { UserErr, isAborted, tmpDir, getIosEmoji } from "./_shared.mjs";

const CANVAS = 512;
const SS = 2;
const RENDER = CANVAS * SS;
const PAD = 40 * SS;
const MAX_KATA_LEN = 200;
const MAX_WORDS = 14;
const FPS = 25;

const FONT_STACK = [
  "Anton",
  "Oswald",
  "Bebas Neue",
  "Impact",
  "Arial Narrow",
  "DejaVu Sans Condensed",
  "Liberation Sans Narrow",
  "Noto Sans",
]
  .map((f) => `'${f}'`)
  .join(", ");

const POP_DUR = 0.6;
const SHIMMER_DELAY = 0.2;
const SHIMMER_DUR = 0.95;
const TAIL_HOLD = 0.7;
const SPRING_DAMP = 10;
const SPRING_FREQ = 16;
const POP_TILT_DEG = 4;
const POP_RISE = 0.2;
const SHEEN_ANGLE_DEG = 20;
const SHEEN_LEN = 210 * SS;
const SHEEN_PEAK = 0.9;

const EMOJI_RE =
  /(\p{Extended_Pictographic}[\p{Emoji_Modifier}\p{M}]*(?:\p{Join_Control}\p{Extended_Pictographic}[\p{Emoji_Modifier}\p{M}]*)*)/gu;

function tokenize(text) {
  const tokens = [];
  let last = 0;
  EMOJI_RE.lastIndex = 0;
  for (const m of text.matchAll(EMOJI_RE)) {
    if (m.index > last)
      tokens.push({ type: "text", value: text.slice(last, m.index) });
    tokens.push({ type: "emoji", value: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length)
    tokens.push({ type: "text", value: text.slice(last) });
  return tokens;
}

function charWidthEm(ch) {
  const code = ch.codePointAt(0) || 0;
  if (
    (code >= 0x3000 && code <= 0x9fff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0xac00 && code <= 0xd7af)
  )
    return 0.95;
  if (/[I1!'.,:;|\-/\\()[\]]/.test(ch)) return 0.27;
  if (/[JLTFE]/.test(ch)) return 0.4;
  if (/[MWQ@#%&]/.test(ch)) return 0.7;
  return 0.49;
}

function tokenWidthEm(tok) {
  if (tok.type === "emoji") return 1.0;
  let w = 0;
  for (const ch of tok.value) w += charWidthEm(ch);
  return w;
}

function buildItems(text) {
  const words = text
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  const items = [];
  for (const word of words) {
    for (const tok of tokenize(word)) {
      items.push({ ...tok, w: 0 });
    }
  }
  return items;
}

function layoutAt(items, f) {
  const maxW = RENDER - PAD * 2;
  const spaceW = f * 0.26;
  const lineHeight = f * 1.08;
  const lines = [];
  let cur = [];
  let curW = 0;

  for (const item of items) {
    const ww = tokenWidthEm(item) * f * 1.04;
    item.w = ww;
    const add = cur.length ? spaceW + ww : ww;
    if (curW + add > maxW && cur.length) {
      lines.push(cur);
      cur = [];
      curW = 0;
    }
    if (ww > maxW) return { ok: false };
    cur.push(item);
    curW += cur.length > 1 ? spaceW + ww : ww;
  }
  if (cur.length) lines.push(cur);

  const totalH = lines.length * lineHeight;
  if (totalH > RENDER - PAD * 2) return { ok: false };

  const startY = (RENDER - totalH) / 2;
  const out = [];
  let minX = Infinity;
  let maxX = -Infinity;

  lines.forEach((line, li) => {
    const lineW =
      line.reduce((a, it) => a + it.w, 0) + spaceW * (line.length - 1);
    let x = (RENDER - lineW) / 2;
    const cy = startY + li * lineHeight + lineHeight / 2;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x + lineW);
    for (const item of line) {
      out.push({ ...item, cx: x + item.w / 2, cy });
      x += item.w + spaceW;
    }
  });

  return {
    ok: true,
    words: out,
    bounds: {
      cx: (minX + maxX) / 2,
      cy: RENDER / 2,
      halfW: (maxX - minX) / 2,
      halfH: totalH / 2,
    },
  };
}

function layout(items) {
  let lo = 18 * SS;
  let hi = 200 * SS;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = layoutAt(items, mid);
    if (r.ok) {
      best = { ...r, fontSize: mid };
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!best) {
    const r = layoutAt(items, 18 * SS);
    best = {
      ...(r.ok
        ? r
        : {
            words: [],
            bounds: {
              cx: RENDER / 2,
              cy: RENDER / 2,
              halfW: 200 * SS,
              halfH: 60 * SS,
            },
          }),
      fontSize: 18 * SS,
    };
  }
  return best;
}

function spring(u) {
  if (u <= 0) return 0;
  if (u >= POP_DUR) return 1;
  return 1 - Math.exp(-u * SPRING_DAMP) * Math.cos(u * SPRING_FREQ);
}

function easeInOutSine(p) {
  return -(Math.cos(Math.PI * p) - 1) / 2;
}

function escXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sheenGradient(bounds, p) {
  const a = (SHEEN_ANGLE_DEG * Math.PI) / 180;
  const dx = Math.cos(a);
  const dy = Math.sin(a);
  const ext = bounds.halfW * Math.abs(dx) + bounds.halfH * Math.abs(dy);
  const reach = ext + SHEEN_LEN / 2;
  const c = -reach + easeInOutSine(p) * reach * 2;
  const x1 = bounds.cx + dx * (c - SHEEN_LEN / 2);
  const y1 = bounds.cy + dy * (c - SHEEN_LEN / 2);
  const x2 = bounds.cx + dx * (c + SHEEN_LEN / 2);
  const y2 = bounds.cy + dy * (c + SHEEN_LEN / 2);
  const stop = (o, op) =>
    `<stop offset="${o}" stop-color="#ffffff" stop-opacity="${op.toFixed(3)}"/>`;
  return (
    `<linearGradient id="sheen" gradientUnits="userSpaceOnUse" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" spreadMethod="pad">` +
    stop(0, 0) +
    stop(0.24, 0) +
    stop(0.38, SHEEN_PEAK * 0.3) +
    stop(0.47, SHEEN_PEAK * 0.82) +
    stop(0.5, SHEEN_PEAK) +
    stop(0.53, SHEEN_PEAK * 0.82) +
    stop(0.62, SHEEN_PEAK * 0.3) +
    stop(0.76, 0) +
    stop(1, 0) +
    `</linearGradient>`
  );
}

function buildSvg({ words, bounds, f, t, stagger, shimmerP, emojiData }) {
  const common = `font-family="${FONT_STACK}" font-weight="900" font-size="${f}" text-anchor="middle" dominant-baseline="central"`;
  let defs = "";
  let body = `<rect width="${RENDER}" height="${RENDER}" fill="#ffffff"/>`;

  words.forEach((w, i) => {
    const u = t - i * stagger;
    if (u <= 0) return;
    const sp = spring(u);
    const s = Math.max(0.001, sp);
    const tilt = (i % 2 ? 1 : -1) * POP_TILT_DEG * (1 - sp);
    const lift = (1 - sp) * f * POP_RISE;
    const op = Math.min(1, u / 0.06);
    const transform = `translate(${w.cx.toFixed(2)} ${(w.cy + lift).toFixed(2)}) rotate(${tilt.toFixed(3)}) scale(${s.toFixed(4)})`;

    if (w.type === "emoji") {
      const b64 = emojiData[w.value];
      if (b64) {
        const size = f * 0.95;
        body += `<image x="${(-size / 2).toFixed(1)}" y="${(-size / 2).toFixed(1)}" width="${size.toFixed(1)}" height="${size.toFixed(1)}" opacity="${op.toFixed(3)}" transform="${transform}" href="data:image/png;base64,${b64}"/>`;
      }
    } else {
      body += `<text x="0" y="0" ${common} fill="#000000" fill-opacity="${op.toFixed(3)}" transform="${transform}">${escXml(w.value)}</text>`;
    }
  });

  if (shimmerP != null && shimmerP > 0 && shimmerP < 1) {
    defs += sheenGradient(bounds, shimmerP);
    for (const w of words) {
      if (w.type === "text") {
        body += `<text x="${w.cx.toFixed(2)}" y="${w.cy.toFixed(2)}" ${common} fill="url(#sheen)">${escXml(w.value)}</text>`;
      }
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${RENDER}" height="${RENDER}" viewBox="0 0 ${RENDER} ${RENDER}" text-rendering="geometricPrecision" shape-rendering="geometricPrecision">
<defs>${defs}</defs>
${body}
</svg>`;
}

export async function renderKataFrames(ctx, text, sig) {
  const sharp = await ctx.getSharp();
  const trimmed = String(text || "")
    .trim()
    .slice(0, MAX_KATA_LEN);
  if (!trimmed) throw new UserErr("Teks kosong. Format: !kata <kata-kata>");

  const items = buildItems(trimmed);
  if (!items.length) throw new UserErr("Teks kosong.");

  const uniqueEmojis = [
    ...new Set(items.filter((i) => i.type === "emoji").map((i) => i.value)),
  ];
  const emojiData = {};
  for (const e of uniqueEmojis) {
    isAborted(sig);
    const buf = await getIosEmoji(e);
    if (buf) emojiData[e] = buf.toString("base64");
  }

  const L = layout(items);
  const n = L.words.length;
  const stagger = Math.max(0.1, Math.min(0.22, 2.2 / n));
  const settleT = (n - 1) * stagger + POP_DUR;
  const shimmerStart = settleT + SHIMMER_DELAY;
  const shimmerEnd = shimmerStart + SHIMMER_DUR;
  const total = shimmerEnd + TAIL_HOLD;
  const frameCount = Math.max(1, Math.round(total * FPS));

  const frames = [];
  let staticBuf = null;

  for (let i = 0; i < frameCount; i++) {
    isAborted(sig);
    const t = i / FPS;
    const settled = t >= settleT;
    const shimmering = t >= shimmerStart && t < shimmerEnd;

    if (settled && !shimmering && staticBuf) {
      frames.push(staticBuf);
      continue;
    }

    const svg = buildSvg({
      words: L.words,
      bounds: L.bounds,
      f: L.fontSize,
      t,
      stagger,
      shimmerP: shimmering ? (t - shimmerStart) / SHIMMER_DUR : null,
      emojiData,
    });

    const raw = await sharp(Buffer.from(svg))
      .resize(CANVAS, CANVAS, { kernel: "lanczos3" })
      .flatten({ background: "#ffffff" })
      .raw()
      .toBuffer();
    if (settled && !shimmering) staticBuf = raw;
    frames.push(raw);
  }

  return { frames, fps: FPS };
}

async function kata(ctx, sock, msg, args, sig) {
  isAborted(sig);
  const { pipeFrames, injectExifToWebp, send, react } = ctx;
  await react(sock, msg, "⏳").catch(() => {});
  try {
    const { frames, fps } = await renderKataFrames(ctx, args, sig);
    await tmpDir(async (dir) => {
      const out = path.join(dir, "kata.webp");
      let fi = 0;
      await pipeFrames(
        [
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-s",
          `${CANVAS}x${CANVAS}`,
          "-r",
          String(fps),
          "-i",
          "pipe:0",
          "-c:v",
          "libwebp_anim",
          "-loop",
          "0",
          "-q:v",
          "80",
          "-compression_level",
          "4",
          "-y",
          out,
        ],
        frames.length,
        () => frames[fi++],
        sig,
      );
      const webp = await fs.readFile(out);
      await send(
        sock,
        msg.key.remoteJid,
        { sticker: injectExifToWebp(webp), mimetype: "image/webp" },
        msg,
      );
    });
    await react(sock, msg, "✅").catch(() => {});
  } catch (err) {
    await react(sock, msg, "❌").catch(() => {});
    throw err;
  }
}

export const commands = ["!kata"];

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      if (!args || !args.trim()) throw new UserErr("Format: !kata <kata-kata>");
      return () => kata(ctx, sock, msg, args, sig);
    },
  };
}
