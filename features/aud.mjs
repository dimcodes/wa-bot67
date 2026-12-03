// !aud <link>  — unduh audio MP3 (TikTok / Instagram, auto deteksi)
// Alias lama: !ttaudio (TikTok)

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
} from "./_shared.mjs";
import { ig } from "./vid.mjs";

// Unduh audio TikTok -> MP3.
async function ttAud(ctx, sock, msg, link, sig) {
  const { makeTracker, dlYt, ff, probe, send } = ctx;
  const tr = await makeTracker(sock, msg, "Mengunduh audio...");
  try {
    const res = await resolveTt(link, true, sig);
    await tr.update(20, "mengunduh");

    await tmpDir(async (dir) => {
      let raw;
      if (res.ytDlp) {
        try {
          raw = (
            await dlYt(
              link,
              dir,
              true,
              (p) => tr.update(20 + Math.round(p * 0.6), "mengunduh"),
              sig,
            )
          )[0];
        } catch (e) {
          if (e instanceof AbortErr) throw e;
          throw new UserErr(
            "Audio TikTok tidak bisa diambil. Pastikan tautannya publik, atau coba lagi nanti.",
            { cause: new Error([...(res.errs || []), e.message].join(" | ")) },
          );
        }
      } else {
        raw = await dlFirst(
          [res.audio, ...res.videos],
          path.join(dir, "src"),
          res.headers,
          (p) => tr.update(20 + Math.round(p * 0.6), "mengunduh"),
          sig,
        );
      }

      await tr.update(85, "konversi mp3");
      const st = await probe(raw);
      const a = st.find((s) => s.codec_type === "audio");
      if (!a) throw new UserErr("Tautan ini tidak punya audio.");

      const out = path.join(dir, "tiktok.mp3");
      await ff([
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        raw,
        "-map",
        "0:a:0",
        "-vn",
        ...(a.codec_name === "mp3"
          ? ["-c:a", "copy"]
          : ["-c:a", "libmp3lame", "-b:a", "256k"]),
        "-y",
        out,
      ]);
      await tr.update(95, "mengirim");
      await send(
        sock,
        msg.key.remoteJid,
        {
          audio: { url: out },
          mimetype: "audio/mpeg",
          fileName: "tiktok.mp3",
        },
        msg,
      );
      await tr.update(100, "selesai");
    });
  } finally {
    await tr.clear();
  }
}

// Ambil audio dari video Instagram (unduh video lalu ekstrak audio MP3).
async function igAudio(ctx, sock, msg, link, sig) {
  const { makeTracker, dlYt, ff, probe, send } = ctx;
  const tr = await makeTracker(sock, msg, "Mengunduh audio Instagram...");
  try {
    const res = await resolveIg(link, sig);

    await tmpDir(async (dir) => {
      let files;
      if (res.ytDlp) {
        files = await dlYt(
          link,
          dir,
          false,
          (p) => tr.update(20 + Math.round(p * 0.6), "mengunduh"),
          sig,
        );
      } else {
        const total = res.urls.length;
        let done = 0;
        files = await Promise.all(
          res.urls.map(async (u, i) => {
            const f = await dlFile(
              u,
              path.join(dir, `ig-${i}`),
              { Referer: "https://www.instagram.com/" },
              total === 1
                ? (p) => tr.update(20 + Math.round(p * 0.6), "mengunduh")
                : undefined,
              sig,
            );
            done++;
            if (total > 1)
              await tr.update(
                20 + Math.round((done / total) * 60),
                `${done}/${total}`,
              );
            return f;
          }),
        );
      }

      await tr.update(85, "konversi mp3");
      let sent = 0;
      for (const [i, f] of files.entries()) {
        const t = await mimeOf(f);
        if (t !== "video/mp4") continue;
        const st = await probe(f);
        if (!st.some((s) => s.codec_type === "audio")) continue;
        const out = path.join(dir, `ig-${i}.mp3`);
        await ff([
          "-i",
          f,
          "-map",
          "0:a:0",
          "-vn",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "256k",
          "-y",
          out,
        ]);
        await tr.update(95, "mengirim");
        await send(
          sock,
          msg.key.remoteJid,
          {
            audio: { url: out },
            mimetype: "audio/mpeg",
            fileName: `instagram-${i + 1}.mp3`,
          },
          msg,
        );
        sent++;
      }
      await tr.update(100, "selesai");
      if (!sent) throw new UserErr("Tautan Instagram ini tidak punya audio.");
    });
  } finally {
    await tr.clear();
  }
}

// Unduh audio YouTube -> MP3.
async function ytAud(ctx, sock, msg, link, sig) {
  const { makeTracker, dlYt, send } = ctx;
  const tr = await makeTracker(sock, msg, "Mengunduh audio YouTube...");
  try {
    await tmpDir(async (dir) => {
      const files = await dlYt(
        link,
        dir,
        true,
        (p) => tr.update(20 + Math.round(p * 0.7), "mengunduh"),
        sig,
      );
      await tr.update(95, "mengirim");
      for (const [i, f] of files.entries()) {
        await send(
          sock,
          msg.key.remoteJid,
          {
            audio: { url: f },
            mimetype: "audio/mpeg",
            fileName: `youtube-${i + 1}.mp3`,
          },
          msg,
        );
      }
      await tr.update(100, "selesai");
    });
  } finally {
    await tr.clear();
  }
}

// Router audio fleksibel.
async function audHd(ctx, sock, msg, link, platform, sig) {
  if (platform === "tiktok") return ttAud(ctx, sock, msg, link, sig);
  if (platform === "instagram") return igAudio(ctx, sock, msg, link, sig);
  if (platform === "youtube") return ytAud(ctx, sock, msg, link, sig);
  throw new UserErr(
    "Link tidak dikenal. Pakai link TikTok / Instagram / YouTube.",
  );
}

export const commands = ["!aud", "!ttaudio"];

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      if (cmd === "!ttaudio") {
        const link = await parseUrl(args, "tiktok.com", sig);
        if (!link) throw new UserErr("Format: !ttaudio <link TikTok>");
        return () => ttAud(ctx, sock, msg, link, sig);
      }
      // !aud fleksibel: deteksi platform dari link.
      const det = await detectLink(args, sig);
      if (!det) throw new UserErr("Format: !aud <link TikTok/Instagram>");
      return () => audHd(ctx, sock, msg, det.link, det.platform, sig);
    },
  };
}
