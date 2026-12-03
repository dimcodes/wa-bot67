// !vid <link>  — unduh video HD (TikTok / Instagram, auto deteksi)
// Alias lama: !ttvideo (TikTok), !ig (Instagram)

import path from "node:path";
import {
  UserErr,
  AbortErr,
  isAborted,
  tmpDir,
  dlFile,
  dlFirst,
  mimeOf,
  parseUrl,
  detectLink,
  resolveTt,
  resolveIg,
  MAX_ALBUM,
} from "./_shared.mjs";

// Unduh video TikTok (HD). Bisa berupa video, slideshow foto, atau cadangan yt-dlp.
async function ttVid(ctx, sock, msg, link, sig) {
  const { makeTracker, dlYt, waVid, sendVid, sendImg } = ctx;
  const tr = await makeTracker(sock, msg, "Mengunduh video...");
  try {
    const res = await resolveTt(link, false, sig);
    await tr.update(20, "mengunduh");

    await tmpDir(async (dir) => {
      if (res.ytDlp) {
        try {
          const files = await dlYt(
            link,
            dir,
            false,
            (p) => tr.update(20 + Math.round(p * 0.7), "mengunduh"),
            sig,
          );
          await tr.update(90, "memproses");
          for (const [i, f] of files.entries()) {
            await sendVid(
              sock,
              msg,
              await waVid(f, dir, i, sig),
              undefined,
              sig,
            );
          }
          await tr.update(100, "selesai");
          return;
        } catch (e) {
          if (e instanceof AbortErr) throw e;
          throw new UserErr(
            "Video TikTok tidak bisa diambil. Pastikan tautannya publik, atau coba lagi nanti.",
            { cause: new Error([...(res.errs || []), e.message].join(" | ")) },
          );
        }
      }

      if (res.images?.length) {
        const list = res.images.slice(0, 35);
        let done = 0;
        const files = await Promise.all(
          list.map(async (u, i) => {
            const f = await dlFile(
              u,
              path.join(dir, `img-${i}`),
              res.headers,
              undefined,
              sig,
            );
            done++;
            await tr.update(
              20 + Math.round((done / list.length) * 70),
              `${done}/${list.length} foto`,
            );
            return f;
          }),
        );
        await tr.update(95, "mengirim");
        for (const f of files) {
          await sendImg(sock, msg, f, (await mimeOf(f)) || "image/jpeg");
        }
        await tr.update(100, "selesai");
        return;
      }

      try {
        const raw = await dlFirst(
          res.videos,
          path.join(dir, "v"),
          res.headers,
          (p) => tr.update(20 + Math.round(p * 0.7), "mengunduh"),
          sig,
        );
        await tr.update(90, "mengirim");
        await sendVid(sock, msg, await waVid(raw, dir, 0, sig), undefined, sig);
        await tr.update(100, "selesai");
      } catch (e) {
        if (e instanceof AbortErr) throw e;
        const files = await dlYt(
          link,
          dir,
          false,
          (p) => tr.update(20 + Math.round(p * 0.7), "cadangan"),
          sig,
        ).catch(() => null);
        if (files?.length) {
          await tr.update(90, "mengirim");
          for (const [i, f] of files.entries()) {
            await sendVid(
              sock,
              msg,
              await waVid(f, dir, i, sig),
              undefined,
              sig,
            );
          }
          await tr.update(100, "selesai");
          return;
        }
        throw new UserErr(
          "Video TikTok tidak bisa diambil. Pastikan tautannya publik, atau coba lagi nanti.",
          { cause: e },
        );
      }
    });
  } finally {
    await tr.clear();
  }
}

// Unduh media Instagram (video/foto, bisa album).
async function ig(ctx, sock, msg, link, sig) {
  const { makeTracker, dlYt, waVid, sendVid, sendImg, reply } = ctx;
  const tr = await makeTracker(sock, msg, "Mengunduh media Instagram...");
  try {
    const res = await resolveIg(link, sig);
    await tr.update(20, "mengunduh");

    await tmpDir(async (dir) => {
      if (res.ytDlp) {
        try {
          const files = await dlYt(
            link,
            dir,
            false,
            (p) => tr.update(20 + Math.round(p * 0.65), "mengunduh"),
            sig,
          );
          await tr.update(90, "mengirim");
          for (const [i, f] of files.entries()) {
            const t = await mimeOf(f);
            if (t === "video/mp4") {
              await sendVid(
                sock,
                msg,
                await waVid(f, dir, i, sig),
                undefined,
                sig,
              );
            } else {
              await sendImg(sock, msg, f, t || "image/jpeg");
            }
          }
          await tr.update(100, "selesai");
          return;
        } catch (e) {
          if (e instanceof AbortErr) throw e;
          throw new UserErr(
            "Media Instagram tidak bisa diambil. Pastikan akunnya publik, atau coba lagi nanti.",
            { cause: new Error([...(res.errs || []), e.message].join(" | ")) },
          );
        }
      }

      const total = res.urls.length;
      let done = 0;
      const downloaded = await Promise.all(
        res.urls.map(async (u, i) => {
          try {
            const f = await dlFile(
              u,
              path.join(dir, `ig-${i}`),
              { Referer: "https://www.instagram.com/" },
              total === 1
                ? (p) => tr.update(20 + Math.round(p * 0.65), "mengunduh")
                : undefined,
              sig,
            );
            done++;
            if (total > 1) {
              await tr.update(
                20 + Math.round((done / total) * 65),
                `${done}/${total} media`,
              );
            }
            const t = await mimeOf(f);
            if (!t) throw new Error("Format tidak dikenal");
            return { f, t };
          } catch (e) {
            if (e instanceof AbortErr) throw e;
            return { err: e };
          }
        }),
      );

      await tr.update(90, "mengirim");
      let sent = 0;
      let lastErr;
      for (const [i, item] of downloaded.entries()) {
        if (item.err) {
          lastErr = item.err;
          continue;
        }
        if (item.t === "video/mp4") {
          await sendVid(
            sock,
            msg,
            await waVid(item.f, dir, i, sig),
            undefined,
            sig,
          );
        } else {
          await sendImg(sock, msg, item.f, item.t);
        }
        sent++;
      }

      if (!sent) {
        const files = await dlYt(
          link,
          dir,
          false,
          (p) => tr.update(20 + Math.round(p * 0.65), "cadangan"),
          sig,
        ).catch(() => null);
        if (files?.length) {
          await tr.update(90, "mengirim");
          for (const [i, f] of files.entries()) {
            const t = await mimeOf(f);
            if (t === "video/mp4") {
              await sendVid(
                sock,
                msg,
                await waVid(f, dir, i, sig),
                undefined,
                sig,
              );
            } else {
              await sendImg(sock, msg, f, t || "image/jpeg");
            }
          }
          await tr.update(100, "selesai");
          return;
        }
        throw lastErr;
      }

      await tr.update(100, "selesai");
      if (sent < res.urls.length) {
        await reply(
          sock,
          msg,
          `${res.urls.length - sent} media gagal diunduh.`,
        );
      }
    });
  } finally {
    await tr.clear();
  }
}

// Unduh video YouTube (HD, dibatasi 720p agar RAM/ukuran WA aman).
async function ytVid(ctx, sock, msg, link, sig) {
  const { makeTracker, dlYt, waVid, sendVid } = ctx;
  const tr = await makeTracker(sock, msg, "Mengunduh video YouTube...");
  try {
    await tmpDir(async (dir) => {
      const files = await dlYt(
        link,
        dir,
        false,
        (p) => tr.update(20 + Math.round(p * 0.7), "mengunduh"),
        sig,
        { maxHeight: 720 },
      );
      await tr.update(90, "mengirim");
      for (const [i, f] of files.entries()) {
        await sendVid(sock, msg, await waVid(f, dir, i, sig), undefined, sig);
      }
      await tr.update(100, "selesai");
    });
  } finally {
    await tr.clear();
  }
}

// Router video HD fleksibel.
async function vidHd(ctx, sock, msg, link, platform, sig) {
  if (platform === "tiktok") return ttVid(ctx, sock, msg, link, sig);
  if (platform === "instagram") return ig(ctx, sock, msg, link, sig);
  if (platform === "youtube") return ytVid(ctx, sock, msg, link, sig);
  throw new UserErr(
    "Link tidak dikenal. Pakai link TikTok / Instagram / YouTube.",
  );
}

export const commands = ["!vid", "!ttvideo", "!ig"];

// Ekspos ig & ttVid supaya modul aud bisa pakai ig untuk fallback bila perlu.
export { ttVid, ig };

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      // Alias lama dengan platform dipaksakan.
      if (cmd === "!ttvideo") {
        const link = await parseUrl(args, "tiktok.com", sig);
        if (!link) throw new UserErr("Format: !ttvideo <link TikTok>");
        return () => ttVid(ctx, sock, msg, link, sig);
      }
      if (cmd === "!ig") {
        const link = await parseUrl(args, "instagram.com", sig);
        if (!link) throw new UserErr("Format: !ig <link Instagram>");
        return () => ig(ctx, sock, msg, link, sig);
      }
      // !vid fleksibel: deteksi platform dari link.
      const det = await detectLink(args, sig);
      if (!det) throw new UserErr("Format: !vid <link TikTok/Instagram>");
      return () => vidHd(ctx, sock, msg, det.link, det.platform, sig);
    },
  };
}
