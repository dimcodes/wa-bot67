// Registry: memuat semua modul fitur, menyatukan dispatch command,
// dan mengekspor createFeatures() yang dipakai index.js.

import {
  UserErr,
  AbortErr,
  loadGroups,
  saveGroupsFile,
  isAborted,
  linkSignal,
  makeSlot,
  createSharedContext,
  MAX_Q,
} from "./_shared.mjs";
import * as vid from "./vid.mjs";
import * as aud from "./aud.mjs";
import * as toimg from "./toimg.mjs";
import * as tovid from "./tovid.mjs";
import * as brat from "./brat.mjs";
import * as quote from "./quote.mjs";
import * as kata from "./kata.mjs";
import * as control from "./control.mjs";

const MODULES = [vid, aud, toimg, tovid, brat, quote, kata, control];

export function createFeatures(opts) {
  const activeGroups = loadGroups();
  const jobs = new Set();
  const busy = new Set();
  const slot = makeSlot();
  const silentTrackerRef = { value: false };

  async function saveGroups() {
    await saveGroupsFile(activeGroups);
  }

  // Context yang dipakai semua modul (helper + state bersama).
  const ctx = createSharedContext({
    ...opts,
    slot,
    silentTrackerRef,
  });
  // Lampirkan state kontrol yang butuh diakses modul control.
  ctx.activeGroups = activeGroups;
  ctx.busy = busy;
  ctx.jobs = jobs;
  ctx.saveGroups = saveGroups;

  // Daftar tiap modul.
  const regs = MODULES.map((m) => m.register(ctx));

  // Kumpulkan semua command + map cmd -> modul.
  const commandToMod = new Map();
  for (const r of regs) {
    for (const c of r.commands) commandToMod.set(c, r);
  }
  const commands = [...commandToMod.keys()];

  function isGroupAllowed(jid) {
    return !jid?.endsWith("@g.us") || activeGroups.has(jid);
  }

  // Dispatch utama (dipanggil index.js lewat features.handle).
  async function handle(sock, msg, cmd, args) {
    const jid = msg.key.remoteJid;
    const isGroup = jid?.endsWith("@g.us");

    // Kontrol grup/owner: hanya modul control yang handle di sini
    // (tidak masuk slot job).
    if (cmd === "!dimactive" || cmd === "!dimoff" || cmd === "!stopall") {
      const m = commandToMod.get(cmd);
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
      const mod = commandToMod.get(cmd);
      if (!mod || !mod.prep) throw new UserErr("Perintah tidak dikenal.");
      const fn = await mod.prep(sock, msg, cmd, args, ac.signal);
      if (!fn) return; // modul menangani sendiri

      if (busy.has(u)) {
        throw new UserErr("Tunggu proses sebelumnya selesai dulu.");
      }
      if (slot.queueLen() >= MAX_Q) {
        throw new UserErr("Bot sedang sibuk. Coba lagi sebentar.");
      }
      busy.add(u);
      locked = true;

      // !vid / !aud: proses tanpa teks, hanya react centang ijo.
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
