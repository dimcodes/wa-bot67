// !dimactive / !dimoff / !stopall — kontrol bot di grup & hentikan proses.

export const commands = ["!dimactive", "!dimoff", "!stopall"];

export function register(ctx) {
  const { reply } = ctx;
  return {
    commands,
    // Kontrol ditangani langsung di handle (bukan prep), karena perlu
    // akses ke status grup & job pool.
    async prep() {
      return null;
    },
    async handle(sock, msg, cmd, args, opts) {
      const jid = msg.key.remoteJid;
      const isGroup = jid?.endsWith("@g.us");
      const isOwner = Boolean(msg.key.fromMe);

      if (cmd === "!dimactive") {
        if (!isGroup) {
          await reply(sock, msg, "Perintah ini hanya untuk di dalam grup.");
          return true;
        }
        if (!isOwner) return true;
        ctx.activeGroups.add(jid);
        await ctx.saveGroups();
        await reply(sock, msg, "Bot aktif di grup ini. Ketik !m untuk menu.");
        return true;
      }

      if (cmd === "!dimoff") {
        if (!isGroup || !isOwner) return true;
        ctx.activeGroups.delete(jid);
        await ctx.saveGroups();
        await reply(sock, msg, "Bot dinonaktifkan di grup ini.");
        return true;
      }

      if (cmd === "!stopall") {
        if (!isOwner) return true;
        const count = ctx.jobs.size;
        for (const ac of ctx.jobs) ac.abort();
        ctx.jobs.clear();
        ctx.busy.clear();
        await reply(
          sock,
          msg,
          count > 0
            ? `Berhasil menghentikan ${count} proses yang berjalan.`
            : "Tidak ada proses yang sedang berjalan.",
        );
        return true;
      }

      return false;
    },
  };
}
