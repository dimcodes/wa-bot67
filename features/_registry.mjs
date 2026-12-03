import {
  UserErr,
  AbortErr,
  loadGroups,
  saveGroupsFile,
  linkSignal,
  makeSlot,
  createSharedContext,
  MAX_Q,
} from "./_shared.mjs";

const MODULE_SPECS = [
  { loader: () => import("./vid.mjs"), commands: ["!vid", "!ttvideo", "!ig"] },
  { loader: () => import("./aud.mjs"), commands: ["!aud", "!ttaudio"] },
  { loader: () => import("./toimg.mjs"), commands: ["!toimg"] },
  { loader: () => import("./tovid.mjs"), commands: ["!tovid"] },
  { loader: () => import("./brat.mjs"), commands: ["!brat"] },
  { loader: () => import("./quote.mjs"), commands: ["!quote"] },
  { loader: () => import("./kata.mjs"), commands: ["!kata"] },
  {
    loader: () => import("./control.mjs"),
    commands: ["!dimactive", "!dimoff", "!stopall"],
  },
];

export function createFeatures(opts) {
  const activeGroups = loadGroups();
  const jobs = new Set();
  const busy = new Set();
  const slot = makeSlot();
  const silentTrackerRef = { value: false };

  async function saveGroups() {
    await saveGroupsFile(activeGroups);
  }

  const ctx = createSharedContext({
    ...opts,
    slot,
    silentTrackerRef,
  });
  ctx.activeGroups = activeGroups;
  ctx.busy = busy;
  ctx.jobs = jobs;
  ctx.saveGroups = saveGroups;

  const loadedMods = new Map();
  const commandToSpec = new Map();
  for (const spec of MODULE_SPECS) {
    for (const c of spec.commands) commandToSpec.set(c, spec);
  }
  const commands = [...commandToSpec.keys()];

  async function getMod(cmd) {
    const spec = commandToSpec.get(cmd);
    if (!spec) return null;
    if (!loadedMods.has(spec)) {
      const m = await spec.loader();
      loadedMods.set(spec, m.register(ctx));
    }
    return loadedMods.get(spec);
  }

  function isGroupAllowed(jid) {
    return !jid?.endsWith("@g.us") || activeGroups.has(jid);
  }

  async function handle(sock, msg, cmd, args) {
    const jid = msg.key.remoteJid;
    const isGroup = jid?.endsWith("@g.us");

    if (cmd === "!dimactive" || cmd === "!dimoff" || cmd === "!stopall") {
      const m = await getMod(cmd);
      if (m && m.handle) {
        await m.handle(sock, msg, cmd, args, {});
      }
      return;
    }

    if (isGroup && !activeGroups.has(jid)) return;

    const u = msg.key.participant || jid;
    let locked = false;
    const ac = linkSignal();
    jobs.add(ac);

    try {
      const mod = await getMod(cmd);
      if (!mod || !mod.prep) throw new UserErr("Perintah tidak dikenal.");
      const fn = await mod.prep(sock, msg, cmd, args, ac.signal);
      if (!fn) return;

      if (busy.has(u)) {
        throw new UserErr("Tunggu proses sebelumnya selesai dulu.");
      }
      if (slot.queueLen() >= MAX_Q) {
        throw new UserErr("Bot sedang sibuk. Coba lagi sebentar.");
      }
      busy.add(u);
      locked = true;

      const isSilent = cmd === "!vid" || cmd === "!aud";
      silentTrackerRef.value = isSilent;
      if (isSilent) await opts.react(sock, msg, "⏳").catch(() => {});

      await slot.runSlot(fn, ac.signal);
      silentTrackerRef.value = false;
      await opts.react(sock, msg, "✅").catch(() => {});
    } catch (e) {
      silentTrackerRef.value = false;
      if (e instanceof AbortErr || ac.signal.aborted) {
        await opts.react(sock, msg, "🛑").catch(() => {});
        return;
      }
      if (!(e instanceof UserErr) || e.cause) {
        console.error(`[${cmd}]`, e.message, e.cause?.message || "");
      }
      const r = e instanceof UserErr ? e.message : opts.formatMediaError(e);
      await opts.react(sock, msg, "❌").catch(() => {});
      await opts.reply(sock, msg, `Gagal: ${r}`).catch(() => {});
    } finally {
      silentTrackerRef.value = false;
      jobs.delete(ac);
      if (locked) busy.delete(u);
    }
  }

  return { commands, handle, isGroupAllowed };
}
