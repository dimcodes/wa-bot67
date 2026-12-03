import path from "node:path";
import {
  UserErr,
  AbortErr,
  tmpDir,
  dlFile,
  dlFirst,
  mimeOf,
  parseUrl,
  detectLink,
  resolveTt,
  resolveIg,
} from "./_shared.mjs";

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
        for (let i = 0; i < list.length; i++) {
          const f = await dlFile(
            list[i],
            path.join(dir, `img-${i}`),
            res.headers,
            undefined,
            sig,
          );
          await tr.update(
            20 + Math.round(((i + 1) / list.length) * 75),
            `${i + 1}/${list.length} foto`,
          );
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
      let sent = 0;
      let lastErr;
      for (let i = 0; i < total; i++) {
        try {
          const f = await dlFile(
            res.urls[i],
            path.join(dir, `ig-${i}`),
            { Referer: "https://www.instagram.com/" },
            total === 1
              ? (p) => tr.update(20 + Math.round(p * 0.65), "mengunduh")
              : undefined,
            sig,
          );
          if (total > 1) {
            await tr.update(
              20 + Math.round(((i + 1) / total) * 65),
              `${i + 1}/${total} media`,
            );
          }
          const t = await mimeOf(f);
          if (!t) throw new Error("Format tidak dikenal");
          if (t === "video/mp4") {
            await sendVid(
              sock,
              msg,
              await waVid(f, dir, i, sig),
              undefined,
              sig,
            );
          } else {
            await sendImg(sock, msg, f, t);
          }
          sent++;
        } catch (e) {
          if (e instanceof AbortErr) throw e;
          lastErr = e;
        }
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

async function vidHd(ctx, sock, msg, link, platform, sig) {
  if (platform === "tiktok") return ttVid(ctx, sock, msg, link, sig);
  if (platform === "instagram") return ig(ctx, sock, msg, link, sig);
  if (platform === "youtube") return ytVid(ctx, sock, msg, link, sig);
  throw new UserErr(
    "Link tidak dikenal. Pakai link TikTok / Instagram / YouTube.",
  );
}

export const commands = ["!vid", "!ttvideo", "!ig"];

export { ttVid, ig };

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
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
      const det = await detectLink(args, sig);
      if (!det) throw new UserErr("Format: !vid <link TikTok/Instagram>");
      return () => vidHd(ctx, sock, msg, det.link, det.platform, sig);
    },
  };
}
