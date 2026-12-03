// !tovid  — ubah stiker bergerak jadi video (reply stiker)

import path from "node:path";
import { writeFile } from "node:fs/promises";
import { UserErr, isAborted, tmpDir, MAX_AUD_SEC } from "./_shared.mjs";

async function toVid(ctx, sock, msg, src, sig) {
  const {
    retryDownload,
    downloadStickerSource,
    decodeStk,
    bounds,
    pipeFrames,
    sendVid,
  } = ctx;
  isAborted(sig);
  const buf = await retryDownload(() => downloadStickerSource(src.sticker));
  isAborted(sig);
  const { rgba, w, h, frames, delays } = await decodeStk(buf);

  let aud = null;
  if (src.audio) {
    aud = await retryDownload(() => downloadStickerSource(src.audio)).catch(
      () => null,
    );
  }

  const box = bounds(rgba, w, h, frames);
  const durs = Array.from({ length: frames }, (_, i) =>
    delays[i] > 10 ? delays[i] : 100,
  );
  const cycle = Math.max(
    100,
    durs.reduce((a, b) => a + b, 0),
  );

  let audMs = 0;
  if (aud) {
    const sec = Number(src.audio?.media?.seconds) || 0;
    audMs =
      sec > 0 ? Math.min(sec, MAX_AUD_SEC) * 1000 : Math.max(cycle * 2, 4000);
  }

  const totalMs = audMs || cycle * Math.max(1, Math.ceil(2000 / cycle));
  const fps = 30;

  let last = { idx: -1, buf: null };
  const drawFrame = (idx) => {
    if (last.idx === idx) return last.buf;
    const out = Buffer.alloc(box.width * box.height * 3);
    let o = 0;
    for (let y = box.top; y < box.top + box.height; y++) {
      let p = ((idx * h + y) * w + box.left) * 4;
      for (let x = 0; x < box.width; x++, p += 4) {
        const al = rgba[p + 3] / 255;
        for (let c = 0; c < 3; c++) {
          out[o++] = Math.round(rgba[p + c] * al + 255 * (1 - al));
        }
      }
    }
    last = { idx, buf: out };
    return out;
  };

  const frameAt = (n) => {
    let t = ((n * 1000) / fps) % cycle;
    let idx = 0;
    while (idx < frames - 1 && t >= durs[idx]) t -= durs[idx++];
    return drawFrame(idx);
  };

  await tmpDir(async (dir) => {
    const out = path.join(dir, "sticker.mp4");
    const audArgs = [];
    if (aud) {
      const af = path.join(dir, "audio");
      await writeFile(af, aud);
      const fmt = aud.toString("ascii", 0, 4) === "OggS" ? "ogg" : "mov";
      audArgs.push("-protocol_whitelist", "file,pipe", "-f", fmt, "-i", af);
    }
    await pipeFrames(
      [
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        `${box.width}x${box.height}`,
        "-r",
        String(fps),
        "-i",
        "pipe:0",
        ...audArgs,
        "-map",
        "0:v:0",
        ...(aud
          ? ["-map", "1:a:0", "-c:a", "aac", "-b:a", "128k", "-shortest"]
          : []),
        "-vf",
        "pad=ceil(iw/2)*2:ceil(ih/2)*2:color=white",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-t",
        String(totalMs / 1000),
        "-movflags",
        "+faststart",
        "-y",
        out,
      ],
      Math.ceil((totalMs * fps) / 1000),
      frameAt,
      sig,
    );
    await sendVid(sock, msg, out, undefined, sig);
  });
}

export const commands = ["!tovid"];

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      const src = ctx.findSticker(msg);
      if (!src) throw new UserErr("Reply stiker lalu ketik !tovid.");
      return () => toVid(ctx, sock, msg, src, sig);
    },
  };
}
