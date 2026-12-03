import { UserErr, isAborted } from "./_shared.mjs";

async function toImg(ctx, sock, msg, src, sig) {
  const { retryDownload, downloadStickerSource, decodeStk, bounds, send } = ctx;
  isAborted(sig);
  const buf = await retryDownload(() => downloadStickerSource(src.sticker));
  isAborted(sig);
  let { sharp, rgba, w, h } = await decodeStk(buf, { still: true });
  const crop = bounds(rgba, w, h, 1);
  const img = await sharp(rgba, { raw: { width: w, height: h, channels: 4 } })
    .extract(crop)
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 85 })
    .toBuffer();
  rgba = null;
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
