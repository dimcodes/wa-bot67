// !toimg  — ubah stiker diam jadi foto (reply stiker)

import { UserErr, isAborted } from "./_shared.mjs";

async function toImg(ctx, sock, msg, src, sig) {
  const { retryDownload, downloadStickerSource, decodeStk, bounds, send } = ctx;
  isAborted(sig);
  const buf = await retryDownload(() => downloadStickerSource(src.sticker));
  isAborted(sig);
  const { sharp, rgba, w, h } = await decodeStk(buf, { still: true });
  const img = await sharp(rgba, { raw: { width: w, height: h, channels: 4 } })
    .extract(bounds(rgba, w, h, 1))
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
    .toBuffer();
  await send(
    sock,
    msg.key.remoteJid,
    { image: img, mimetype: "image/jpeg" },
    msg,
  );
}

export const commands = ["!toimg"];

export function register(ctx) {
  return {
    commands,
    async prep(sock, msg, cmd, args, sig) {
      const src = ctx.findSticker(msg);
      if (!src) throw new UserErr("Reply stiker lalu ketik !toimg.");
      return () => toImg(ctx, sock, msg, src, sig);
    },
  };
}
