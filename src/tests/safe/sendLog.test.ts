import test from "node:test";
import assert from "node:assert/strict";

process.env.OWNER_ID = "owner-1";
process.env.INFO_SERV = "admin-channel-1";

import { resetOwnerNoticeThrottle, sendAlert, sendLog, sendLogConfirmed } from "../../safe/sendLog.js";
import type { idSendLogMsg } from "../../safe/types.js";
import { MessageFlags, type Client } from "discord.js";

/**
 * Caractérisation de `sendLog` : la trace ordonnée des appels Discord (lecture
 * du titulaire, copie privée, lecture et envoi au salon de supervision), les
 * lignes écrites sur la console et la valeur rendue, pour chaque panne possible.
 */

type Setup = {
  /** Lectures du titulaire qui échouent avant la première réussite (`Infinity` : toujours). */
  ownerFetchFailures?: number;
  /** Copies privées au titulaire qui échouent avant la première réussite. */
  ownerSendFailures?: number;
  /** Erreur de ces copies privées : sans code (défaut), code Discord, ou délai dépassé. */
  ownerSendError?: number | "abort";
  /** Le salon de supervision : absent, illisible, ou qui refuse l'envoi. */
  channel?: "ok" | "null" | "fetch-throws" | "missing-access" | "send-throws" | "send-denied" | "send-timeout" | "send-overloaded" | "not-text";
  /** L'avis « Missing Access » au titulaire échoue lui aussi. */
  ownerNoticeFails?: boolean;
};

/** `allowedMentions` de chaque envoi à options au salon de supervision. */
const sentMentions: unknown[] = [];

/** `allowedMentions` de chaque envoi à options au titulaire. */
const ownerMentions: unknown[] = [];

/** `flags` de chaque envoi à options au salon de supervision (`null` : aucun). */
const sentFlags: unknown[] = [];

/** `flags` de chaque envoi à options au titulaire (`null` : aucun). */
const ownerFlags: unknown[] = [];

function fakeClient(trace: string[], setup: Setup): Client {
  let ownerFetches = 0;
  let ownerSends = 0;
  const owner = {
    id: "owner-1",
    send: async (payload: string | { content: string; allowedMentions?: { parse: string[] }; flags?: number }) => {
      const text = typeof payload === "string" ? payload : payload.content;
      if (typeof payload !== "string") { ownerMentions.push(payload.allowedMentions ?? null); ownerFlags.push(payload.flags ?? null); }
      ownerSends++;
      if (ownerSends <= (setup.ownerSendFailures ?? 0)) {
        trace.push("owner.send échoue");
        if (setup.ownerSendError === "abort") throw Object.assign(new Error("This operation was aborted"), { name: "AbortError", code: 20 });
        if (typeof setup.ownerSendError === "number") throw Object.assign(new Error("DM fermés"), { code: setup.ownerSendError });
        throw new Error("DM fermés");
      }
      if (text === "Missing Access to admin channel" && setup.ownerNoticeFails) {
        trace.push("owner.send échoue");
        // Messages privés fermés : refus durable de Discord.
        throw Object.assign(new Error("Cannot send messages to this user"), { code: 50007 });
      }
      trace.push("owner.send " + text);
      return { id: "owner-msg-" + ownerSends };
    },
  };
  return {
    users: {
      fetch: async (id: string) => {
        ownerFetches++;
        trace.push("users.fetch " + id);
        if (ownerFetches <= (setup.ownerFetchFailures ?? 0)) throw new Error("Gateway indisponible");
        return owner;
      },
    },
    channels: {
      fetch: async (id: string) => {
        trace.push("channels.fetch " + id);
        const mode = setup.channel ?? "ok";
        if (mode === "null") return null;
        if (mode === "fetch-throws") throw new Error("Unknown Channel");
        if (mode === "not-text") return { id: "voice" };
        return {
          send: async (payload: string | { content: string; allowedMentions?: { parse: string[] }; flags?: number }) => {
            const text = typeof payload === "string" ? payload : payload.content;
            if (typeof payload !== "string") { sentMentions.push(payload.allowedMentions ?? null); sentFlags.push(payload.flags ?? null); }
            if (mode === "missing-access") throw Object.assign(new Error("Missing Access"), { code: 50001 });
            if (mode === "send-throws") throw Object.assign(new Error("Rate limited"), { code: 429 });
            if (mode === "send-denied") throw Object.assign(new Error("Missing Permissions"), { code: 50013 });
            // Délai dépassé d'undici : `DOMException` « AbortError », code numérique 20.
            if (mode === "send-timeout") throw Object.assign(new Error("This operation was aborted"), { name: "AbortError", code: 20 });
            if (mode === "send-overloaded") throw Object.assign(new Error("API resource overloaded"), { code: 130000 });
            trace.push("admin.send " + text);
            return { id: "admin-msg" };
          },
        };
      },
    },
  } as unknown as Client;
}

async function run(setup: Setup, args: { message?: string; idMsg?: idSendLogMsg; copyToOwner?: boolean } = {}) {
  const trace: string[] = [];
  const errors: string[] = [];
  const original = console.error;
  console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
  try {
    const ok = await sendLog(fakeClient(trace, setup), args.message, args.idMsg, args.copyToOwner);
    return { ok, trace, errors };
  } finally {
    console.error = original;
  }
}

test("par défaut : salon de supervision seul, sans copie au titulaire", async () => {
  const r = await run({}, { message: "Bonjour" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "channels.fetch admin-channel-1", "admin.send Bonjour"]);
  assert.deepEqual(r.errors, []);
});

test("sans texte : « Error » est journalisé", async () => {
  const r = await run({});
  assert.deepEqual(r.trace.at(-1), "admin.send Error");
});

test("avec idMsg : copie au titulaire puis salon, les deux identifiants rendus", async () => {
  const idMsg: idSendLogMsg = { owner: "", admin: "" };
  const r = await run({}, { message: "Exclusion", idMsg });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "owner.send Exclusion", "channels.fetch admin-channel-1", "admin.send Exclusion"]);
  assert.deepEqual(idMsg, { owner: "owner-msg-1", admin: "admin-msg" });
});

test("copie forcée sans idMsg, ou idMsg sans copie", async () => {
  const forced = await run({}, { message: "A", copyToOwner: true });
  assert.deepEqual(forced.trace, ["users.fetch owner-1", "owner.send A", "channels.fetch admin-channel-1", "admin.send A"]);
  const idMsg: idSendLogMsg = { owner: "", admin: "" };
  const noCopy = await run({}, { message: "B", idMsg, copyToOwner: false });
  assert.deepEqual(noCopy.trace, ["users.fetch owner-1", "channels.fetch admin-channel-1", "admin.send B"]);
  assert.deepEqual(idMsg, { owner: "", admin: "admin-msg" });
});

test("salon de supervision absent : échec immédiat, sans nouvel essai", async () => {
  const r = await run({ channel: "null" }, { message: "X" });
  assert.equal(r.ok, false);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "channels.fetch admin-channel-1"]);
});

test("accès refusé au salon : le titulaire est prévenu, l'envoi compte comme fait", async () => {
  const r = await run({ channel: "missing-access" }, { message: "X" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "channels.fetch admin-channel-1", "owner.send Missing Access to admin channel"]);
  assert.deepEqual(r.errors, []);
});

test("accès refusé et titulaire injoignable : avalé, toujours un succès", async () => {
  const r = await run({ channel: "missing-access", ownerNoticeFails: true }, { message: "X" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "channels.fetch admin-channel-1", "owner.send échoue"]);
});

test("autre échec du salon (lecture ou envoi) : silencieux, un succès", async () => {
  for (const channel of ["fetch-throws", "send-throws"] as const) {
    const r = await run({ channel }, { message: "X" });
    assert.equal(r.ok, true);
    assert.deepEqual(r.trace, ["users.fetch owner-1", "channels.fetch admin-channel-1"]);
    assert.deepEqual(r.errors, []);
  }
});

test("titulaire illisible trois fois : trois lignes à la console, le salon est servi quand même", async () => {
  const r = await run({ ownerFetchFailures: Infinity }, { message: "X" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "users.fetch owner-1", "users.fetch owner-1", "channels.fetch admin-channel-1", "admin.send X"]);
  assert.deepEqual(r.errors, Array(3).fill("Erreur while sending to the owner :  Gateway indisponible"));
});

test("titulaire illisible une fois : second essai complet", async () => {
  const r = await run({ ownerFetchFailures: 1 }, { message: "X" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "users.fetch owner-1", "channels.fetch admin-channel-1", "admin.send X"]);
  assert.equal(r.errors.length, 1);
});

test("copie au titulaire refusée : la copie est rejouée, le titulaire lu une fois", async () => {
  const idMsg: idSendLogMsg = { owner: "", admin: "" };
  const r = await run({ ownerSendFailures: 2 }, { message: "X", idMsg });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, [
    "users.fetch owner-1", "owner.send échoue",
    "owner.send échoue",
    "owner.send X", "channels.fetch admin-channel-1", "admin.send X",
  ]);
  assert.deepEqual(r.errors, Array(2).fill("Erreur while sending to the owner :  DM fermés"));
  assert.deepEqual(idMsg, { owner: "owner-msg-3", admin: "admin-msg" });
});

test("copie au titulaire refusée trois fois : le salon est servi quand même, une seule fois", async () => {
  const idMsg: idSendLogMsg = { owner: "", admin: "" };
  const r = await run({ ownerSendFailures: 3 }, { message: "X", idMsg });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, [
    "users.fetch owner-1", "owner.send échoue", "owner.send échoue", "owner.send échoue",
    "channels.fetch admin-channel-1", "admin.send X",
  ]);
  assert.deepEqual(idMsg, { owner: "", admin: "admin-msg" });
});

test("messages privés fermés (50007) : copie non rejouée, salon servi", async () => {
  const idMsg: idSendLogMsg = { owner: "", admin: "" };
  const r = await run({ ownerSendFailures: Infinity, ownerSendError: 50007 }, { message: "X", idMsg });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "owner.send échoue", "channels.fetch admin-channel-1", "admin.send X"]);
  assert.equal(r.errors.length, 1);
  assert.deepEqual(idMsg, { owner: "", admin: "admin-msg" });
});

test("copie au délai dépassé : non rejouée (elle a pu partir), salon servi", async () => {
  const r = await run({ ownerSendFailures: Infinity, ownerSendError: "abort" }, { message: "X", copyToOwner: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["users.fetch owner-1", "owner.send échoue", "channels.fetch admin-channel-1", "admin.send X"]);
});

test("API surchargée (130000) : la copie est rejouée", async () => {
  const idMsg: idSendLogMsg = { owner: "", admin: "" };
  const r = await run({ ownerSendFailures: 1, ownerSendError: 130000 }, { message: "X", idMsg });
  assert.deepEqual(r.trace, ["users.fetch owner-1", "owner.send échoue", "owner.send X", "channels.fetch admin-channel-1", "admin.send X"]);
  assert.deepEqual(idMsg, { owner: "owner-msg-2", admin: "admin-msg" });
});

test("titulaire illisible, salon d'accès refusé : aucun avis au titulaire, sans lever", async () => {
  const r = await run({ ownerFetchFailures: Infinity, channel: "missing-access" }, { message: "X", copyToOwner: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace.at(-1), "channels.fetch admin-channel-1");
});

async function runConfirmed(setup: Setup, message: string) {
  resetOwnerNoticeThrottle();
  const trace: string[] = [];
  const original = console.error;
  console.error = () => undefined;
  try {
    const ok = await sendLogConfirmed(fakeClient(trace, setup), message);
    return { ok, trace };
  } finally {
    console.error = original;
  }
}

test("sendLogConfirmed : aucune mention ne notifie, même un rôle ou une personne cités dans le signalement", async () => {
  sentMentions.length = 0;
  const r = await runConfirmed({}, "Lien <https://twitch.tv/a#<@&123456789012345678>> <@987654321098765432>");
  assert.equal(r.ok, true);
  assert.deepEqual(sentMentions, [{ parse: [] }]);
});

test("sendLogConfirmed : vrai seulement si le salon de supervision a reçu le message, sans lire le titulaire", async () => {
  const r = await runConfirmed({}, "Signalement");
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace, ["channels.fetch admin-channel-1", "admin.send Signalement"]);
  // Un titulaire illisible n'empêche pas le signalement.
  assert.equal((await runConfirmed({ ownerFetchFailures: Infinity }, "Y")).ok, true);
});

test("sendLogConfirmed : faux seulement si rien n'a pu partir pour une cause passagère (sendLog compte tout fait)", async () => {
  // Salon illisible sans code (réseau, 5xx), ou API surchargée : un nouvel essai peut passer.
  assert.equal((await runConfirmed({ channel: "fetch-throws" }, "X")).ok, false);
  assert.equal((await runConfirmed({ channel: "send-overloaded" }, "X")).ok, false);
  // Envoi tenté sans réponse claire (délai dépassé, erreur sans code JSON) : il a pu arriver, compté traité.
  assert.equal((await runConfirmed({ channel: "send-throws" }, "X")).ok, true);
  assert.equal((await runConfirmed({ channel: "send-timeout" }, "X")).ok, true);
  // Refus codé (permission) ou salon absent : durable, compté traité — pas de requête refusée à chaque essai.
  assert.equal((await runConfirmed({ channel: "send-denied" }, "X")).ok, true);
  assert.equal((await runConfirmed({ channel: "null" }, "X")).ok, true);
  assert.equal((await runConfirmed({ channel: "not-text" }, "X")).ok, true);
  // Comportement d'origine inchangé pour les autres appelants.
  assert.equal((await run({ channel: "send-throws" }, { message: "X" })).ok, true);
});

test("sendLogConfirmed : un accès refusé avertit le titulaire et compte comme traité", async () => {
  const r = await runConfirmed({ channel: "missing-access" }, "X");
  assert.equal(r.ok, true, "sinon chaque nouvel essai réécrirait au titulaire");
  assert.deepEqual(r.trace, ["channels.fetch admin-channel-1", "users.fetch owner-1", "owner.send Missing Access to admin channel"]);
  assert.equal((await runConfirmed({ channel: "missing-access", ownerNoticeFails: true }, "X")).ok, true);
});

test("sendLogConfirmed : l'avis d'accès refusé au titulaire part au plus une fois par heure", async () => {
  resetOwnerNoticeThrottle();
  const trace: string[] = [];
  const client = fakeClient(trace, { channel: "missing-access" });
  const original = console.error;
  console.error = () => undefined;
  try {
    // Trois annonces abandonnées, trois clés de signalement : un seul avis.
    for (const message of ["A", "B", "C"]) assert.equal(await sendLogConfirmed(client, message), true);
  } finally {
    console.error = original;
  }
  assert.equal(trace.filter((line) => line === "owner.send Missing Access to admin channel").length, 1);
});

test("sendLogConfirmed : des messages privés fermés gardent l'heure : un seul essai d'avis pour trois signalements", async () => {
  resetOwnerNoticeThrottle();
  const trace: string[] = [];
  const client = fakeClient(trace, { channel: "missing-access", ownerNoticeFails: true });
  const original = console.error;
  console.error = () => undefined;
  try {
    for (const message of ["A", "B", "C"]) await sendLogConfirmed(client, message);
  } finally {
    console.error = original;
  }
  assert.equal(trace.filter((line) => line === "owner.send échoue").length, 1);
});

test("sendLogConfirmed : un avis tenté mais en échec (coupure réseau, peut-être parti) garde l'heure", async () => {
  resetOwnerNoticeThrottle();
  const trace: string[] = [];
  const client = fakeClient(trace, { channel: "missing-access", ownerSendFailures: Infinity });
  const original = console.error;
  console.error = () => undefined;
  try {
    for (const message of ["A", "B", "C"]) await sendLogConfirmed(client, message);
  } finally {
    console.error = original;
  }
  assert.equal(trace.filter((line) => line === "owner.send échoue").length, 1);
});

test("sendLogConfirmed : un titulaire illisible (rien n'est parti) laisse retenter l'avis au signalement suivant", async () => {
  resetOwnerNoticeThrottle();
  const trace: string[] = [];
  // La lecture du titulaire échoue une fois (passage à vide du réseau), puis passe.
  const client = fakeClient(trace, { channel: "missing-access", ownerFetchFailures: 1 });
  const original = console.error;
  console.error = () => undefined;
  try {
    await sendLogConfirmed(client, "A");
    await sendLogConfirmed(client, "B");
  } finally {
    console.error = original;
  }
  assert.equal(trace.filter((line) => line === "owner.send Missing Access to admin channel").length, 1);
});

const PINGS = "@everyone @here <@&123456789012345678> <@123456789012345678>";

test("sendLog : salon et copie au titulaire n'appellent aucune mention", async () => {
  sentMentions.length = 0;
  ownerMentions.length = 0;
  const r = await run({}, { message: PINGS, idMsg: { owner: "", admin: "" } });
  assert.equal(r.ok, true);
  assert.deepEqual(r.trace.slice(-1), ["admin.send " + PINGS]);
  assert.deepEqual(ownerMentions, [{ parse: [] }]);
  assert.deepEqual(sentMentions, [{ parse: [] }]);
});

test("sendLog : l'avis « Missing Access » au titulaire n'appelle aucune mention", async () => {
  ownerMentions.length = 0;
  const r = await run({ channel: "missing-access" }, { message: "X" });
  assert.equal(r.ok, true);
  assert.deepEqual(ownerMentions, [{ parse: [] }]);
});

// --- @silent : un log ne notifie pas, une alerte si -------------------------

/** Vide les relevés d'options d'envoi. */
function resetSent(): void {
  sentMentions.length = 0;
  ownerMentions.length = 0;
  sentFlags.length = 0;
  ownerFlags.length = 0;
}

test("sendLog_defaultKind_adminChannelSendIsSilent", async () => {
  resetSent();

  await sendLog(fakeClient([], {}), "trace");

  assert.deepEqual(sentFlags, [MessageFlags.SuppressNotifications]);
  assert.deepEqual(sentMentions, [{ parse: [] }]);
});

test("sendLog_defaultKindWithOwnerCopy_ownerCopyIsSilent", async () => {
  resetSent();

  await sendLog(fakeClient([], {}), "trace", undefined, true);

  assert.deepEqual(ownerFlags, [MessageFlags.SuppressNotifications]);
});

test("sendAlert_message_adminChannelSendNotifiesWithoutOwnerCopy", async () => {
  resetSent();
  const trace: string[] = [];

  const ok = await sendAlert(fakeClient(trace, {}), "signalement");

  assert.equal(ok, true);
  assert.deepEqual(sentFlags, [null]);
  assert.deepEqual(sentMentions, [{ parse: [] }]);
  assert.ok(!trace.some((line) => line.startsWith("owner.send")));
});

test("sendLog_alertKindWithOwnerCopy_ownerCopyNotifies", async () => {
  resetSent();

  await sendLog(fakeClient([], {}), "signalement", undefined, true, "alert");

  assert.deepEqual(ownerFlags, [null]);
  assert.deepEqual(sentFlags, [null]);
});

test("sendLog_missingAccess_ownerNoticeNotifies", async () => {
  resetSent();

  await sendLog(fakeClient([], { channel: "missing-access" }), "trace");

  assert.deepEqual(ownerFlags, [null]);
});
