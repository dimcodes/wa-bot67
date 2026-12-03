// Utilitas bersama: error, fetch, download primitives, ffmpeg helpers,
// dan context yang dipakai semua modul command.

import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createWriteStream, readFileSync } from "node:fs";
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const TIKWM_API = "https://www.tikwm.com/api/";
export const LOVETIK_API = "https://lovetik.com/api/ajax/search";
export const COBALT_URL = process.env.COBALT_URL || "";
export const COBALT_API_KEY = process.env.COBALT_API_KEY || "";

export const MAX_DL_BYTES = 100 * 1024 * 1024;
export const MAX_INLINE_VID = 64 * 1024 * 1024;
export const MAX_ALBUM = 10;
export const MAX_BRAT_LEN = 200;
export const MAX_BRAT_LINES = 10;
export const MAX_FRAMES = 300;
export const MAX_AUD_SEC = 60;
export const API_MS = 8_000;
export const MEDIA_MS = 45_000;
export const XCODE_MS = 180_000;

export const MAX_RUN = 4;
export const MAX_Q = 20;

export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export const emCache = new Map();
export const GROUPS_FILE = path.resolve("active-groups.json");

export class UserErr extends Error {
  constructor(msg, opts) {
    super(msg, opts);
    this.name = "UserErr";
  }
}

export class AbortErr extends Error {
  constructor() {
    super("Semua proses dihentikan (!stopall).");
    this.name = "AbortErr";
  }
}

export function loadGroups() {
  try {
    const raw = JSON.parse(readFileSync(GROUPS_FILE, "utf8"));
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

export async function saveGroupsFile(set) {
  await writeFile(GROUPS_FILE, JSON.stringify([...set], null, 2), "utf8").catch(
    (e) => console.warn("[GROUPS]", e.message),
  );
}

export function findBin(cmd) {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    return (
      execFileSync(finder, [cmd], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || null
    );
  } catch {
    return null;
  }
}

export const YTDLP = process.env.YTDLP_PATH || findBin("yt-dlp");

export function isAborted(sig) {
  if (sig?.aborted) throw new AbortErr();
}

export function linkSignal(sig) {
  const ac = new AbortController();
  if (sig) {
    if (sig.aborted) ac.abort();
    else sig.addEventListener("abort", () => ac.abort(), { once: true });
  }
  return ac;
}

// Pool slot sederhana (dipakai lewat closure dari registry).
export function makeSlot() {
  let active = 0;
  const q = [];

  async function runSlot(fn, sig) {
    if (active >= MAX_RUN) {
      await new Promise((res, rej) => {
        const item = () => {
          if (sig?.aborted) return rej(new AbortErr());
          res();
        };
        q.push(item);
        sig?.addEventListener(
          "abort",
          () => {
            const idx = q.indexOf(item);
            if (idx >= 0) q.splice(idx, 1);
            rej(new AbortErr());
          },
          { once: true },
        );
      });
    } else {
      active++;
    }
    try {
      isAborted(sig);
      return await fn();
    } finally {
      const next = q.shift();
      if (next) next();
      else active--;
    }
  }

  function queueLen() {
    return q.length;
  }
  return { runSlot, queueLen };
}

export async function tmpDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wa-media-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {},
    );
  }
}

export async function cleanTmp() {
  const names = await readdir(os.tmpdir()).catch(() => []);
  for (const name of names) {
    if (!/^wa-(media|sticker)-/.test(name)) continue;
    const dir = path.join(os.tmpdir(), name);
    const st = await stat(dir).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 3_600_000) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function checkUrl(url) {
  if (COBALT_URL && url.origin === new URL(COBALT_URL).origin) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    net.isIP(host) ||
    !host.includes(".") ||
    /\.(localhost|local|internal)$/i.test(host)
  ) {
    throw new UserErr("Tautan media dari API tidak aman.");
  }
}

export function hdrs(extra = {}) {
  return {
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
    Connection: "keep-alive",
    "User-Agent": UA,
    "Sec-CH-UA":
      '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"',
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"Windows"',
    ...extra,
  };
}

export function combSignal(ms, sig) {
  const t = AbortSignal.timeout(ms);
  return sig ? AbortSignal.any([t, sig]) : t;
}

export async function fastFetch(url, opts = {}, ms = API_MS, sig) {
  isAborted(sig);
  return fetch(url, {
    keepalive: true,
    ...opts,
    signal: combSignal(ms, sig),
  });
}

export async function getJson(url, opts = {}, sig) {
  const res = await fastFetch(
    url,
    {
      ...opts,
      headers: hdrs(opts.headers),
    },
    API_MS,
    sig,
  );
  const raw = await res.text();
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    body = null;
  }
  if (!body) throw new Error(`HTTP ${res.status} tanpa JSON`);
  return { status: res.status, body };
}

export async function getPage(startUrl, extra = {}, sig) {
  let url = new URL(startUrl);
  const jar = new Map();

  for (let i = 0; i <= 5; i++) {
    isAborted(sig);
    checkUrl(url);
    const ck = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fastFetch(
      url,
      {
        redirect: "manual",
        headers: {
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
          Connection: "keep-alive",
          "User-Agent": UA,
          "Upgrade-Insecure-Requests": "1",
          ...(ck ? { Cookie: ck } : {}),
          ...extra,
        },
      },
      API_MS,
      sig,
    );

    const setCks =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [];
    for (const c of setCks) {
      const pair = c.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }

    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      url = new URL(res.headers.get("location"), url);
      continue;
    }

    const html = await res.text();
    const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    return { status: res.status, finalUrl: url.href, html, cookie };
  }
  throw new Error("Terlalu banyak redirect");
}

export function isShortHost(hostname = "") {
  return (
    /^(vm|vt|t)\.tiktok\.com$/i.test(hostname) || /^ig\.me$/i.test(hostname)
  );
}

export async function expandLink(raw, sig) {
  try {
    let url = new URL(raw);
    if (!isShortHost(url.hostname)) return url.href;
    for (let i = 0; i < 4; i++) {
      checkUrl(url);
      const res = await fastFetch(
        url,
        {
          redirect: "manual",
          headers: {
            "User-Agent": UA,
            Connection: "keep-alive",
            Accept: "*/*",
          },
        },
        4_500,
        sig,
      );
      await res.body?.cancel();
      if (
        res.status >= 300 &&
        res.status < 400 &&
        res.headers.get("location")
      ) {
        url = new URL(res.headers.get("location"), url);
        continue;
      }
      break;
    }
    return url.href;
  } catch {
    return raw;
  }
}

export async function dlFile(link, outFile, extra = {}, onProg, sig) {
  let url = new URL(link);

  for (let i = 0; i <= 5; i++) {
    isAborted(sig);
    checkUrl(url);
    const res = await fastFetch(
      url,
      {
        redirect: "manual",
        headers: {
          "User-Agent": UA,
          Accept: "*/*",
          "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7",
          Connection: "keep-alive",
          ...extra,
        },
      },
      MEDIA_MS,
      sig,
    );

    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      url = new URL(res.headers.get("location"), url);
      continue;
    }
    if (!res.ok || !res.body) {
      await res.body.cancel();
      throw new Error(`HTTP ${res.status}`);
    }

    const total = Number(res.headers.get("content-length")) || 0;
    const tooBig = () => new UserErr("File lebih dari 100 MB.");
    if (total > MAX_DL_BYTES) {
      await res.body.cancel();
      throw tooBig();
    }

    let size = 0;
    let lastPct = -1;
    const lim = new Transform({
      // Buffer besar agar throughput maksimal pada koneksi cepat —
      // stream tidak sering stalled menunggu backpressure write disk.
      highWaterMark: 4 * 1024 * 1024,
      transform(chunk, _enc, cb) {
        if (sig?.aborted) return cb(new AbortErr());
        size += chunk.length;
        if (size > MAX_DL_BYTES) return cb(tooBig());
        if (onProg) {
          const pct =
            total > 0
              ? Math.min(99, Math.floor((size / total) * 100))
              : Math.min(95, Math.floor((size / (1024 * 1024)) * 6));
          if (pct >= lastPct + 5) {
            lastPct = pct;
            onProg(pct, size, total);
          }
        }
        cb(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(res.body, { highWaterMark: 4 * 1024 * 1024 }),
      lim,
      createWriteStream(outFile, { highWaterMark: 4 * 1024 * 1024 }),
    );
    if (!size) throw new Error("File kosong");
    if (onProg) onProg(100, size, total || size);
    return outFile;
  }
  throw new Error("Terlalu banyak redirect");
}

export async function dlFirst(links, outFile, extra = {}, onProg, sig) {
  let lastErr = new Error("Tidak ada tautan");
  const list = [...new Set((links || []).filter(Boolean))];
  for (const u of list) {
    isAborted(sig);
    try {
      return await dlFile(u, outFile, extra, onProg, sig);
    } catch (e) {
      if (e instanceof AbortErr || sig?.aborted) throw new AbortErr();
      lastErr = e;
      if (extra?.Cookie) {
        try {
          const { Cookie: _c, ...rest } = extra;
          return await dlFile(u, outFile, rest, onProg, sig);
        } catch (e2) {
          if (e2 instanceof AbortErr || sig?.aborted) throw new AbortErr();
          lastErr = e2;
        }
      }
    }
  }
  throw lastErr;
}

export async function mimeOf(file) {
  const h = await open(file, "r");
  try {
    const b = Buffer.alloc(12);
    await h.read(b, 0, 12, 0);
    if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
      return "image/jpeg";
    }
    if (b.subarray(1, 4).toString("ascii") === "PNG") return "image/png";
    if (b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    if (b.toString("ascii", 4, 8) === "ftyp") return "video/mp4";
    return null;
  } finally {
    await h.close();
  }
}

export async function parseUrl(args, domain, sig) {
  const raw = args.match(/https?:\/\/\S+/i)?.[0];
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host !== domain && !host.endsWith(`.${domain}`)) return null;
  u.protocol = "https:";
  const exp = await expandLink(u.href, sig);
  try {
    const eu = new URL(exp);
    const eh = eu.hostname.toLowerCase();
    if (eh === domain || eh.endsWith(`.${domain}`)) return eu.href;
  } catch {}
  return u.href;
}

// Deteksi platform dari link tanpa harus tahu domain sebelumnya.
const TT_HOSTS = /^(vm|vt|t|www|m)\.tiktok\.com$|^tiktok\.com$/i;
const IG_HOSTS = /^(www\.)?instagram\.com$|^ig\.me$|^instagr\.bam$/i;
const YT_HOSTS = /^(www\.|m\.)?(youtube\.com|youtu\.be|music\.youtube\.com)$/i;

export async function detectLink(args, sig) {
  const raw = args.match(/https?:\/\/\S+/i)?.[0];
  if (!raw) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  u.protocol = "https:";
  // YouTube: deteksi dulu dari host mentah agar tidak ikut expand (lambat).
  // Link youtu.be langsung valid; youtube.com/watch juga.
  const rawHost = u.hostname.toLowerCase();
  if (YT_HOSTS.test(rawHost)) return { link: u.href, platform: "youtube" };
  const exp = await expandLink(u.href, sig);
  let final = u.href;
  try {
    const eu = new URL(exp);
    final = eu.href;
  } catch {}
  const host = (() => {
    try {
      return new URL(final).hostname.toLowerCase();
    } catch {
      return u.hostname.toLowerCase();
    }
  })();
  if (TT_HOSTS.test(host)) return { link: final, platform: "tiktok" };
  if (IG_HOSTS.test(host)) return { link: final, platform: "instagram" };
  if (YT_HOSTS.test(host)) return { link: final, platform: "youtube" };
  return null;
}

export function progBar(pct) {
  const fill = Math.round((pct / 100) * 10);
  return `[${"█".repeat(fill)}${"░".repeat(10 - fill)}] ${pct}%`;
}

// ----- Resolver API (TikTok & Instagram) -----

export async function ttViaTikwmPost(link, sig) {
  const form = new URLSearchParams({
    url: link,
    count: "12",
    cursor: "0",
    web: "1",
    hd: "1",
  });
  const { status, body } = await getJson(
    TIKWM_API,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://www.tikwm.com",
        Referer: "https://www.tikwm.com/",
      },
      body: form,
    },
    sig,
  );
  if (body.code !== 0 || !body.data) {
    throw new Error(`tikwm-post: ${body.msg || status}`);
  }
  const d = body.data;
  const abs = (x) => (x ? new URL(x, TIKWM_API).href : null);
  return {
    videos: [abs(d.hdplay), abs(d.play)].filter(Boolean),
    images: (d.images || []).map(abs).filter(Boolean),
    audio: abs(d.music || d.music_info?.play),
    headers: { Referer: "https://www.tikwm.com/" },
  };
}

export async function ttViaTikwmGet(link, sig) {
  const q = new URLSearchParams({ url: link, hd: "1" });
  const { status, body } = await getJson(
    `${TIKWM_API}?${q}`,
    { headers: { Referer: "https://www.tikwm.com/" } },
    sig,
  );
  if (body.code !== 0 || !body.data) {
    throw new Error(`tikwm-get: ${body.msg || status}`);
  }
  const d = body.data;
  const abs = (x) => (x ? new URL(x, TIKWM_API).href : null);
  return {
    videos: [abs(d.hdplay), abs(d.play)].filter(Boolean),
    images: (d.images || []).map(abs).filter(Boolean),
    audio: abs(d.music || d.music_info?.play),
    headers: { Referer: "https://www.tikwm.com/" },
  };
}

export async function ttViaLovetik(link, sig) {
  const form = new URLSearchParams({ query: link });
  const { body } = await getJson(
    LOVETIK_API,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Origin: "https://lovetik.com",
        Referer: "https://lovetik.com/",
      },
      body: form,
    },
    sig,
  );
  if (body?.status !== "ok" || !Array.isArray(body.links)) {
    throw new Error("lovetik gagal");
  }
  const mp4 = body.links.filter((l) => /mp4/i.test(l.t || "") && l.a);
  const hd = mp4.find((l) => /hd|no watermark/i.test(l.t || "")) || mp4[0];
  const mp3 = body.links.find((l) => /mp3|audio/i.test(l.t || "") && l.a);
  const videos = [hd?.a, ...mp4.map((l) => l.a)].filter(Boolean);
  const audio = mp3?.a || null;
  if (!videos.length && !audio) throw new Error("lovetik kosong");
  return {
    videos: [...new Set(videos)],
    images: [],
    audio,
    headers: { Referer: "https://lovetik.com/" },
  };
}

export async function ttViaDirect(link, sig) {
  const { status, html, cookie } = await getPage(link, {}, sig);
  if (status >= 400) throw new Error(`direct HTTP ${status}`);
  const m = html.match(
    /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (!m) throw new Error("direct tanpa data");
  const parsed = JSON.parse(m[1]);
  const scope = parsed?.__DEFAULT_SCOPE__ || {};
  const item =
    scope["webapp.video-detail"]?.itemInfo?.itemStruct ||
    scope["webapp.reflow.video.detail"]?.itemInfo?.itemStruct;
  if (!item) throw new Error("direct tanpa item");

  const v = item.video || {};
  const br = Array.isArray(v.bitrateInfo)
    ? [...v.bitrateInfo].sort((a, b) => (b.Bitrate || 0) - (a.Bitrate || 0))
    : [];
  const vids = [];
  for (const b of br) {
    for (const u of b?.PlayAddr?.UrlList || []) vids.push(u);
  }
  if (v.playAddr) vids.push(v.playAddr);
  if (v.downloadAddr) vids.push(v.downloadAddr);

  const imgs = (item.imagePost?.images || [])
    .map((im) => im?.imageURL?.urlList?.[0])
    .filter(Boolean);
  const audio =
    item.music?.playUrl || item.music?.play_url?.url_list?.[0] || null;
  const videos = [...new Set(vids.filter(Boolean))];
  if (!videos.length && !imgs.length && !audio) {
    throw new Error("direct kosong");
  }
  return {
    videos,
    images: imgs,
    audio,
    headers: {
      Referer: "https://www.tiktok.com/",
      ...(cookie ? { Cookie: cookie } : {}),
    },
  };
}

export async function askCobalt(link, extra = {}, sig) {
  const { body } = await getJson(
    COBALT_URL,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...(COBALT_API_KEY && { Authorization: `Api-Key ${COBALT_API_KEY}` }),
      },
      body: JSON.stringify({ url: link, videoQuality: "max", ...extra }),
    },
    sig,
  );
  if (body.status === "tunnel" || body.status === "redirect") {
    return { items: [{ url: body.url }], audio: null };
  }
  if (body.status === "picker") {
    return { items: body.picker, audio: body.audio || null };
  }
  throw new Error(`cobalt: ${body.error?.code || body.status}`);
}

export async function pickFirst(tasks, sig) {
  const errs = [];
  for (const [name, fn] of tasks) {
    isAborted(sig);
    try {
      const val = await fn();
      if (val) return { val, errs };
      errs.push(`${name}: kosong`);
    } catch (e) {
      if (e instanceof AbortErr || sig?.aborted) throw new AbortErr();
      errs.push(`${name}: ${e.message}`);
    }
  }
  return { val: null, errs };
}

// Jalankan SEMUA task resolver secara paralel, ambil yang pertama berhasil.
// Berbeda dari pickFirst (sekuensial & lambat): semua API dipanggil bersamaan
// sehingga resolve TikTok/Instagram jauh lebih cepat — mirror tercepat menang.
// Task yang kalah tetap selesai sendiri (hanya panggilan API kecil, tanpa I/O
// file), jadi tidak boros RAM.
export async function raceFirst(tasks, sig) {
  isAborted(sig);
  const errs = [];
  const promises = tasks.map(async ([name, fn]) => {
    try {
      const val = await fn();
      if (!val) throw new Error("kosong");
      return { val, name };
    } catch (e) {
      if (e instanceof AbortErr || sig?.aborted) throw new AbortErr();
      errs.push(`${name}: ${e.message}`);
      throw e; // tolak agar Promise.any beralih ke task lain
    }
  });
  // Cegah unhandled-rejection dari pemenang yang sudah diputuskan.
  promises.forEach((p) => p.catch(() => {}));
  try {
    const r = await Promise.any(promises);
    return { val: r.val, errs, name: r.name };
  } catch (e) {
    if (e instanceof AbortErr) throw e;
    return { val: null, errs };
  }
}

export async function resolveTt(link, wantAudio, sig) {
  const tasks = [
    [
      "tikwm-post",
      async () => {
        const r = await ttViaTikwmPost(link, sig);
        return r.videos.length || r.images.length || r.audio ? r : null;
      },
    ],
    [
      "tikwm-get",
      async () => {
        const r = await ttViaTikwmGet(link, sig);
        return r.videos.length || r.images.length || r.audio ? r : null;
      },
    ],
    [
      "lovetik",
      async () => {
        const r = await ttViaLovetik(link, sig);
        return r.videos.length || r.images.length || r.audio ? r : null;
      },
    ],
    [
      "direct",
      async () => {
        const r = await ttViaDirect(link, sig);
        return r.videos.length || r.images.length || r.audio ? r : null;
      },
    ],
    COBALT_URL && [
      "cobalt",
      async () => {
        const { items, audio } = await askCobalt(
          link,
          wantAudio ? { downloadMode: "audio", audioBitrate: "320" } : {},
          sig,
        );
        const pick = (t) =>
          items
            .filter((x) =>
              t === "photo" ? x.type === "photo" : x.type !== "photo",
            )
            .map((x) => x.url)
            .filter(Boolean);
        const videos = pick("video");
        const images = pick("photo");
        const out = {
          videos,
          images,
          audio: audio || videos[0] || null,
          headers: {},
        };
        return out.videos.length || out.images.length || out.audio ? out : null;
      },
    ],
  ].filter(Boolean);

  const { val, errs } = await raceFirst(tasks, sig);
  if (val) return val;
  return { ytDlp: true, errs };
}

export async function igViaDirect(link, sig) {
  const u = new URL(link);
  u.search = "";
  const p = u.pathname.replace(/\/+$/, "");
  const { status, html } = await getPage(
    `https://www.instagram.com${p}/embed/captioned/`,
    { Referer: "https://www.instagram.com/" },
    sig,
  );
  if (status >= 400) throw new Error(`ig-embed HTTP ${status}`);

  const found = new Set();
  for (const m of html.matchAll(/"video_url"\s*:\s*"([^"]+)"/g)) {
    try {
      found.add(JSON.parse(`"${m[1]}"`));
    } catch {}
  }
  for (const m of html.matchAll(/"display_url"\s*:\s*"([^"]+)"/g)) {
    try {
      const dec = JSON.parse(`"${m[1]}"`);
      if (!/s150x150|s320x320|profile_pic/i.test(dec)) found.add(dec);
    } catch {}
  }
  if (!found.size) {
    const im = html.match(
      /<img[^>]+class="[^"]*EmbeddedMediaImage[^"]*"[^>]+src="([^"]+)"/i,
    );
    if (im?.[1]) found.add(im[1].replace(/&amp;/g, "&"));
  }

  const urls = [...found].filter((x) => /^https:\/\//i.test(x));
  if (!urls.length) throw new Error("ig-embed kosong");
  return urls;
}

export async function igViaApis(link, sig) {
  const q = encodeURIComponent(link);
  const eps = [
    {
      n: "siputzx",
      u: `https://api.siputzx.my.id/api/d/igdl?url=${q}`,
      f: (b) =>
        (Array.isArray(b?.data) ? b.data : []).map(
          (x) => x?.url || x?.download_link,
        ),
    },
    {
      n: "vreden",
      u: `https://api.vreden.web.id/api/igdownload?url=${q}`,
      f: (b) => {
        const r = b?.result?.data || b?.result?.url || b?.data || [];
        return (Array.isArray(r) ? r : [r]).map((x) =>
          typeof x === "string" ? x : x?.url || x?.link,
        );
      },
    },
    {
      n: "ryzendesu",
      u: `https://api.ryzendesu.vip/api/downloader/igdl?url=${q}`,
      f: (b) => (Array.isArray(b?.data) ? b.data : []).map((x) => x?.url),
    },
    {
      n: "tioo",
      u: `https://backend1.tioo.eu.org/igdl?url=${q}`,
      f: (b) => (Array.isArray(b) ? b : b?.data || []).map((x) => x?.url),
    },
  ];

  const errs = [];
  for (const ep of eps) {
    isAborted(sig);
    try {
      const { body } = await getJson(ep.u, {}, sig);
      const urls = [...new Set(ep.f(body).filter(Boolean))];
      if (urls.length) return urls;
      errs.push(`${ep.n}: kosong`);
    } catch (e) {
      if (e instanceof AbortErr || sig?.aborted) throw new AbortErr();
      errs.push(`${ep.n}: ${e.message}`);
    }
  }
  throw new Error(errs.join(" | "));
}

export async function resolveIg(link, sig) {
  const tasks = [
    [
      "ig-direct",
      async () => {
        const urls = [
          ...new Set((await igViaDirect(link, sig)).filter(Boolean)),
        ];
        return urls.length ? urls.slice(0, MAX_ALBUM) : null;
      },
    ],
    [
      "ig-apis",
      async () => {
        const urls = [...new Set((await igViaApis(link, sig)).filter(Boolean))];
        return urls.length ? urls.slice(0, MAX_ALBUM) : null;
      },
    ],
    COBALT_URL && [
      "cobalt",
      async () => {
        const urls = [
          ...new Set(
            (await askCobalt(link, {}, sig)).items
              .map((x) => x.url)
              .filter(Boolean),
          ),
        ];
        return urls.length ? urls.slice(0, MAX_ALBUM) : null;
      },
    ],
  ].filter(Boolean);

  const { val, errs } = await raceFirst(tasks, sig);
  if (val) return { urls: val };
  return { urls: [], ytDlp: true, errs };
}

// ----- Helper emoji & brat (shared) -----

export function emCode(em, keepFe0f = false) {
  return [...em]
    .map((c) => c.codePointAt(0)?.toString(16))
    .filter((cp) => cp && (keepFe0f || cp !== "fe0f"))
    .join("-");
}

export async function getIosEmoji(em) {
  const h1 = emCode(em, false);
  const h2 = emCode(em, true);
  if (!h1) return null;
  if (emCache.has(h1)) return emCache.get(h1);

  const urls = [
    `https://cdn.jsdelivr.net/npm/emoji-datasource-apple/img/apple/64/${h1}.png`,
    `https://cdn.jsdelivr.net/npm/emoji-datasource-apple/img/apple/64/${h2}.png`,
    `https://emojicdn.elk.sh/${encodeURIComponent(em)}?style=apple`,
  ];

  for (const u of urls) {
    try {
      const res = await fastFetch(
        u,
        { headers: { "User-Agent": UA, Connection: "keep-alive" } },
        5_000,
      );
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 64 && buf.subarray(1, 4).toString("ascii") === "PNG") {
        emCache.set(h1, buf);
        return buf;
      }
    } catch {}
  }

  emCache.set(h1, null);
  return null;
}

export function splitBrat(text) {
  const seg =
    typeof Intl !== "undefined" && Intl.Segmenter
      ? new Intl.Segmenter("en", { granularity: "grapheme" })
      : null;
  const chars = seg ? [...seg.segment(text)].map((s) => s.segment) : [...text];
  const out = [];
  let buf = "";

  const flush = () => {
    if (buf.length > 0) {
      out.push({ t: "txt", v: buf });
      buf = "";
    }
  };

  for (const c of chars) {
    if (c === "\n") {
      flush();
      out.push({ t: "nl" });
    } else if (/\p{Extended_Pictographic}/u.test(c)) {
      flush();
      out.push({ t: "em", v: c });
    } else {
      buf += c;
    }
  }
  flush();
  return out;
}

export function bratSize(text) {
  const n = [...text].length;
  if (n <= 3) return 148;
  if (n <= 6) return 118;
  if (n <= 10) return 92;
  if (n <= 18) return 68;
  if (n <= 32) return 48;
  if (n <= 60) return 36;
  return 28;
}

// ----- Context factory -----
// Membuat objek context berisi helper yang butuh config (ffmpegPath,
// ffprobePath, runBinary, sock helpers, tracker, dlYt, probe, waVid, dll).
// Dipakai semua modul command.

export function createSharedContext({
  send,
  reply,
  react,
  runBinary,
  downloadStickerSource,
  retryDownload,
  injectExifToWebp,
  formatMediaError,
  normalizeMessageContent,
  ffmpegPath,
  ffprobePath,
  slot,
  silentTrackerRef,
}) {
  cleanTmp();

  let sharpLib;
  async function getSharp() {
    try {
      sharpLib ??= (await import("sharp")).default;
      return sharpLib;
    } catch (e) {
      throw new UserErr("Modul sharp belum terpasang: npm install sharp", {
        cause: e,
      });
    }
  }

  async function makeTracker(sock, msg, label) {
    if (silentTrackerRef.value) {
      const noop = async () => {};
      return { update: noop, clear: noop };
    }
    const jid = msg.key.remoteJid;
    const init = await sock.sendMessage(
      jid,
      { text: `${label}\n${progBar(0)}` },
      { quoted: msg },
    );
    let lastEdit = 0;
    let lastText = "";
    const update = async (pct, note = "") => {
      const txt = `${label}${note ? ` (${note})` : ""}\n${progBar(pct)}`;
      if (txt === lastText) return;
      const now = Date.now();
      if (pct < 100 && now - lastEdit < 450) return;
      lastEdit = now;
      lastText = txt;
      if (init?.key) {
        await sock
          .sendMessage(jid, { text: txt, edit: init.key })
          .catch(() => {});
      }
    };
    const clear = async () => {
      if (init?.key) {
        await sock.sendMessage(jid, { delete: init.key }).catch(() => {});
      }
    };
    return { update, clear };
  }

  const ff = (args, timeout = XCODE_MS) =>
    runBinary(
      ffmpegPath,
      ["-nostdin", "-hide_banner", "-loglevel", "error", ...args],
      timeout,
    );

  async function runYt(args, onProg, sig) {
    return new Promise((res, rej) => {
      if (sig?.aborted) return rej(new AbortErr());
      const ch = spawn(YTDLP, ["--newline", ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let errTxt = "";
      let lastPct = -1;
      const tm = setTimeout(() => ch.kill("SIGKILL"), XCODE_MS);
      const onAbort = () => ch.kill("SIGKILL");
      sig?.addEventListener("abort", onAbort, { once: true });

      ch.stdout.on("data", (d) => {
        const line = d.toString();
        const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (m && onProg) {
          const pct = Math.min(99, Math.floor(Number(m[1])));
          if (pct >= lastPct + 5) {
            lastPct = pct;
            onProg(pct);
          }
        }
      });
      ch.stderr.on("data", (d) => {
        errTxt = (errTxt + d.toString()).slice(-400);
      });
      ch.on("error", (e) => {
        clearTimeout(tm);
        sig?.removeEventListener("abort", onAbort);
        rej(e.code === "ENOENT" ? new Error("yt-dlp tidak ditemukan") : e);
      });
      ch.on("close", (code) => {
        clearTimeout(tm);
        sig?.removeEventListener("abort", onAbort);
        if (sig?.aborted) return rej(new AbortErr());
        if (code === 0) {
          onProg?.(100);
          return res();
        }
        rej(new Error(errTxt.trim() || "yt-dlp gagal"));
      });
    });
  }

  async function dlYt(link, dir, audioOnly = false, onProg, sig, opts = {}) {
    if (!YTDLP) throw new Error("yt-dlp tidak terpasang");
    const tpl = path.join(dir, "yt-%(autonumber)s.%(ext)s");
    const ffDir =
      ffmpegPath && path.isAbsolute(ffmpegPath)
        ? path.dirname(ffmpegPath)
        : null;
    const base = [
      "--no-playlist",
      "--no-warnings",
      "--no-part",
      // Paralelisme tinggi untuk memanfaatkan bandwidth besar:
      // unduh banyak fragmen DASH sekaligus + coba ulang fragmen gagal.
      // (Hanya berdampak untuk sumber terfragmen seperti YouTube/DASH.)
      "--concurrent-fragments",
      "8",
      "--fragment-retries",
      "5",
      "--retries",
      "5",
      "--user-agent",
      UA,
      ...(ffDir ? ["--ffmpeg-location", ffDir] : []),
      "-o",
      tpl,
      link,
    ];

    if (audioOnly) {
      await runYt(
        [...base, "-x", "--audio-format", "mp3", "--audio-quality", "0"],
        onProg,
        sig,
      );
    } else {
      // Untuk YouTube (opts.maxHeight), batasi resolusi supaya tidak
      // mengunduh 4K (boros RAM/kuota & melebihi limit WA 100 MB).
      // Format: video terbaik <= maxHeight + audio terbaik, gabung mp4.
      const heightFilter = opts.maxHeight
        ? `bv*[height<=${opts.maxHeight}]+ba/b[height<=${opts.maxHeight}]`
        : "bv*+ba/b";
      const tries = [
        ["-f", heightFilter, "--merge-output-format", "mp4"],
        ["-f", "b"],
        ["-f", "best"],
      ];
      let ok = false;
      for (const f of tries) {
        isAborted(sig);
        const old = (await readdir(dir)).filter((x) => x.startsWith("yt-"));
        await Promise.all(
          old.map((x) => rm(path.join(dir, x), { force: true })),
        );
        try {
          await runYt([...base, ...f], onProg, sig);
          ok = true;
          break;
        } catch (e) {
          if (e instanceof AbortErr || sig?.aborted) throw new AbortErr();
        }
      }
      if (!ok) throw new Error("yt-dlp gagal mengunduh video");
    }

    const files = (await readdir(dir))
      .filter((x) => x.startsWith("yt-"))
      .sort()
      .map((x) => path.join(dir, x));
    if (!files.length) throw new Error("yt-dlp kosong");
    return files;
  }

  async function probe(file) {
    const { stdout } = await runBinary(ffprobePath, [
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-show_entries",
      "stream=codec_type,codec_name,pix_fmt",
      "-of",
      "json",
      file,
    ]);
    return JSON.parse(stdout).streams ?? [];
  }

  async function waVid(file, dir, idx = 0, sig) {
    isAborted(sig);
    const st = await probe(file);
    const v = st.find((s) => s.codec_type === "video");
    const a = st.find((s) => s.codec_type === "audio");
    if (!v) throw new UserErr("File bukan video.");

    const vOk = v.codec_name === "h264" && /^yuvj?420p$/.test(v.pix_fmt);
    const aOk = !a || a.codec_name === "aac";
    if (vOk && aOk) return file;

    const out = path.join(dir, `wa-${idx}.mp4`);
    await ff([
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      file,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      ...(vOk
        ? ["-c:v", "copy"]
        : [
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-crf",
            "22",
            "-pix_fmt",
            "yuv420p",
            "-vf",
            "pad=ceil(iw/2)*2:ceil(ih/2)*2",
          ]),
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      "-movflags",
      "+faststart",
      "-y",
      out,
    ]);
    return out;
  }

  async function thumbOf(file) {
    const out = `${file}.thumb.jpg`;
    try {
      await ff(
        [
          "-protocol_whitelist",
          "file,pipe",
          "-i",
          file,
          "-frames:v",
          "1",
          "-vf",
          "scale=72:-2",
          "-y",
          out,
        ],
        20_000,
      );
      return (await readFile(out)).toString("base64");
    } catch {
      return "";
    }
  }

  async function sendVid(sock, msg, file, caption, sig) {
    isAborted(sig);
    const { size } = await stat(file);
    if (size > MAX_DL_BYTES) throw new UserErr("Video lebih dari 100 MB.");
    const body =
      size > MAX_INLINE_VID
        ? {
            document: { url: file },
            mimetype: "video/mp4",
            fileName: "video.mp4",
          }
        : { video: { url: file }, mimetype: "video/mp4" };
    const jpegThumbnail = await thumbOf(file);
    await send(
      sock,
      msg.key.remoteJid,
      { ...body, caption, jpegThumbnail },
      msg,
    );
  }

  const sendImg = (sock, msg, file, mimetype) =>
    send(sock, msg.key.remoteJid, { image: { url: file }, mimetype }, msg);

  // Helper shared untuk cari stiker (dipakai toimg/tovid).
  function unwrapQuoted(raw) {
    let cur = normalizeMessageContent(raw);
    if (!cur) return null;
    if (cur.audioStickerMessage?.message) {
      cur = normalizeMessageContent(cur.audioStickerMessage.message);
    }
    return cur;
  }

  function findSticker(msg) {
    const cur = normalizeMessageContent(msg.message);
    const ctx =
      cur?.extendedTextMessage?.contextInfo ||
      cur?.imageMessage?.contextInfo ||
      cur?.videoMessage?.contextInfo ||
      cur?.stickerMessage?.contextInfo;
    const content = unwrapQuoted(ctx?.quotedMessage);
    const media = content?.stickerMessage;
    if (!media) return null;
    if (media.isLottie || (media.mimetype && media.mimetype !== "image/webp")) {
      throw new UserErr("Stiker Lottie tidak didukung.");
    }
    const key = {
      remoteJid: msg.key.remoteJid,
      id: ctx.stanzaId,
      participant: ctx.participant,
    };
    const aud =
      media.audioMessage ||
      content?.audioMessage ||
      content?.pttMessage ||
      null;
    return {
      sticker: { type: "sticker", media, key },
      audio: aud ? { type: "audio", media: aud, key } : null,
    };
  }

  function bounds(rgba, w, h, frames) {
    let l = w,
      t = h,
      r = -1,
      b = -1;
    for (let f = 0; f < frames; f++) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (rgba[((f * h + y) * w + x) * 4 + 3] > 8) {
            if (x < l) l = x;
            if (x > r) r = x;
            if (y < t) t = y;
            if (y > b) b = y;
          }
        }
      }
    }
    if (r < 0) return { left: 0, top: 0, width: w, height: h };
    return { left: l, top: t, width: r - l + 1, height: b - t + 1 };
  }

  async function decodeStk(buf, { still = false } = {}) {
    const sharp = await getSharp();
    const opts = { animated: true, limitInputPixels: 512 * 512 * 700 };
    const meta = await sharp(buf, opts).metadata();
    const frames = meta.pages || 1;
    const w = meta.width;
    const h = meta.pageHeight || meta.height;
    if (still && frames > 1) {
      throw new UserErr("Ini stiker bergerak. Pakai !tovid.");
    }
    if (!still && frames < 2) {
      throw new UserErr("Ini stiker diam. Pakai !toimg.");
    }
    if (w > 512 || h > 512 || frames > MAX_FRAMES) {
      throw new UserErr("Stiker terlalu besar.");
    }
    const rgba = await sharp(buf, opts)
      .toColourspace("srgb")
      .ensureAlpha()
      .raw()
      .toBuffer();
    return { sharp, rgba, w, h, frames, delays: meta.delay || [] };
  }

  async function pipeFrames(args, count, frameAt, sig) {
    if (sig?.aborted) throw new AbortErr();
    const ch = spawn(
      ffmpegPath,
      ["-hide_banner", "-loglevel", "error", ...args],
      {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
      },
    );
    let errTxt = "";
    ch.stderr.on("data", (d) => (errTxt = (errTxt + d).slice(-2000)));
    ch.stdin.on("error", () => {});
    const tm = setTimeout(() => ch.kill("SIGKILL"), XCODE_MS);
    const onAbort = () => ch.kill("SIGKILL");
    sig?.addEventListener("abort", onAbort, { once: true });

    const doneP = new Promise((res, rej) => {
      ch.once("error", rej);
      ch.once("close", res);
    });
    let done = false;
    doneP.then(
      () => (done = true),
      () => (done = true),
    );
    try {
      for (let i = 0; i < count && !done && !ch.stdin.destroyed; i++) {
        if (sig?.aborted) throw new AbortErr();
        if (!ch.stdin.write(frameAt(i))) {
          const ac = new AbortController();
          const stop = await Promise.race([
            once(ch.stdin, "drain", { signal: ac.signal }).then(
              () => false,
              () => true,
            ),
            doneP.then(() => true),
          ]).finally(() => ac.abort());
          if (stop) break;
        }
      }
      ch.stdin.end();
      const code = await doneP;
      if (sig?.aborted) throw new AbortErr();
      if (code !== 0) {
        throw new UserErr("Gagal mengubah stiker menjadi video.", {
          cause: new Error(errTxt),
        });
      }
    } finally {
      clearTimeout(tm);
      sig?.removeEventListener("abort", onAbort);
      if (!done) ch.kill("SIGKILL");
    }
  }

  return {
    // config
    send,
    reply,
    react,
    runBinary,
    downloadStickerSource,
    retryDownload,
    injectExifToWebp,
    formatMediaError,
    normalizeMessageContent,
    ffmpegPath,
    ffprobePath,
    slot,
    // helpers
    getSharp,
    makeTracker,
    ff,
    dlYt,
    probe,
    waVid,
    thumbOf,
    sendVid,
    sendImg,
    findSticker,
    bounds,
    decodeStk,
    pipeFrames,
    tmpDir,
    dlFile,
    dlFirst,
    mimeOf,
  };
}
