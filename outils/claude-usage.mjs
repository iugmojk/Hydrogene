#!/usr/bin/env node
// Usage Claude Code (offre Pro/Max par abonnement) : fenêtre de 5 h et semaine.
//
// Sources : commande de contrôle Claude Code et ligne d'état documentée.
//
//   node claude-usage.mjs --statusline   ligne d'état de Claude Code : lit le
//       JSON sur l'entrée standard, enregistre l'instantané des quotas dans le
//       cache, écrit une ligne courte. Aucun appel réseau.
//   node claude-usage.mjs [--json] [--max-age <minutes>]   renouvelle le cache si nécessaire.
//
// Sortie (lecture) : 0 = Claude utilisable, 2 = MARGE % ou moins restant sur la
// fenêtre de 5 h ou la semaine, 1 = usage illisible ou mesure périmée.
// Le cache : variable HYDROGENE_CLAUDE_USAGE, sinon
// %LOCALAPPDATA%\Hydrogene\claude-usage.json (~/.cache/hydrogene ailleurs).
// Il ne contient que des pourcentages et des dates, aucun identifiant.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MARGE = 5;
export const AGE_MAX_MINUTES = 120;
const INTERVALLE_MS = 15 * 60_000;
const DELAI_REESSAI_MS = 5 * 60_000;
const REQUETE_USAGE = { type: "control_request", request_id: "hydrogene-usage", request: { subtype: "get_usage" } };
let actualisation;
let derniereTentative = -Infinity;
const FENETRES = [
  { id: "5h", cle: "five_hour", kind: "session", nom: "Fenêtre 5 h" },
  { id: "semaine", cle: "seven_day", kind: "weekly_all", nom: "Semaine" }
];

export function cheminCache(env = process.env) {
  if (env.HYDROGENE_CLAUDE_USAGE) return env.HYDROGENE_CLAUDE_USAGE;
  const base = env.LOCALAPPDATA ?? join(homedir(), ".cache");
  return join(base, env.LOCALAPPDATA ? "Hydrogene" : "hydrogene", "claude-usage.json");
}

function nombre(x) {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

function versIso(secondes) {
  if (nombre(secondes) == null) return null;
  const date = new Date(secondes * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function borner(p) {
  return p == null ? null : Math.min(100, Math.max(0, p));
}

// Instantané normalisé depuis le JSON de la ligne d'état (forme documentée).
// Une fenêtre absente reste inconnue. Sans aucune fenêtre, on ne renouvelle
// pas l'instant de réception du dernier instantané.
export function instantaneDepuisStatusline(entree, mesureA) {
  const rl = entree?.rate_limits;
  if (!rl || typeof rl !== "object") return null;
  const fenetres = {};
  for (const f of FENETRES) {
    const w = rl[f.cle];
    const pct = borner(nombre(w?.used_percentage));
    if (pct != null) fenetres[f.id] = { utilisePct: pct, resetA: versIso(w.resets_at) };
  }
  if (!Object.keys(fenetres).length) return null;
  return { source: "statusline", mesureA, fenetres };
}

// Réponse de contrôle de la CLI. Les autres champs (dont les statistiques
// locales et les crédits) ne quittent jamais la mémoire du processus.
export function instantaneDepuisControle(texte, mesureA) {
  for (const ligne of texte.split(/\r?\n/)) {
    let message;
    try { message = JSON.parse(ligne); } catch { continue; }
    const reponse = message?.response;
    if (message?.type !== "control_response" || reponse?.request_id !== REQUETE_USAGE.request_id) continue;
    const donnees = reponse.response;
    if (reponse.subtype !== "success" || donnees?.rate_limits_available !== true) return null;
    if (!["pro", "max", "ultra"].includes(donnees.subscription_type)) return null;
    if (donnees.session?.total_api_duration_ms !== 0) return null;
    const fenetres = {};
    for (const f of FENETRES) {
      const w = donnees.rate_limits?.[f.cle];
      const utilisePct = nombre(w?.utilization_precise ?? w?.utilization);
      if (utilisePct == null || utilisePct < 0 || utilisePct > 100) return null;
      if (w.resets_at === null && utilisePct === 0) {
        const limites = donnees.rate_limits.limits;
        const limite = Array.isArray(limites) && limites.find((l) => l?.kind === f.kind);
        if (limite?.is_active === false) {
          fenetres[f.id] = { utilisePct, resetA: null };
          continue;
        }
      }
      const reset = typeof w?.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
      if (!Number.isFinite(reset)) return null;
      fenetres[f.id] = { utilisePct, resetA: new Date(reset).toISOString() };
    }
    return { source: "claude-code", mesureA, fenetres };
  }
  return null;
}

function lireControle() {
  const args = ["-p", "--safe-mode", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
  return new Promise((resolve) => {
    const enfant = execFile("claude", args, { timeout: 6500, windowsHide: true, maxBuffer: 1024 * 1024 }, (erreur, stdout) => {
      resolve(erreur ? null : instantaneDepuisControle(stdout, new Date().toISOString()));
    });
    enfant.stdin?.on("error", () => {});
    enfant.stdin?.end(JSON.stringify(REQUETE_USAGE) + "\n");
  });
}

// Décision, sans accès disque ni réseau : `maintenant` est une Date.
export function analyser(instantane, maintenant, { ageMaxMinutes = AGE_MAX_MINUTES, marge = MARGE } = {}) {
  const mesure = instantane?.mesureA ? Date.parse(instantane.mesureA) : NaN;
  const age = (maintenant - mesure) / 60000;
  const ageMinutes = Number.isNaN(age) ? null : Math.round(age);
  const fenetres = FENETRES.map((f) => {
    const w = instantane?.fenetres?.[f.id];
    if (!w || nombre(w.utilisePct) == null) {
      return { id: f.id, nom: f.nom, utilisePct: null, restantPct: null, resetA: null, reinitialisee: false };
    }
    // L’ancien pourcentage ne décrit plus la fenêtre après la remise à zéro.
    const reinitialisee = w.resetA != null && Date.parse(w.resetA) <= maintenant.getTime();
    const utilisePct = reinitialisee ? null : w.utilisePct;
    return { id: f.id, nom: f.nom, utilisePct, restantPct: utilisePct == null ? null : Math.round((100 - utilisePct) * 10) / 10, resetA: w.resetA, reinitialisee };
  });
  const inconnu = fenetres.some((f) => f.restantPct == null);
  const perime = !Number.isFinite(age) || age > ageMaxMinutes || age < -5;
  const epuise = fenetres.some((f) => f.restantPct != null && f.restantPct <= marge);
  const code = epuise ? 2 : inconnu || perime ? 1 : 0;
  const res = {
    outil: "claude",
    utilisable: code === 0,
    code,
    source: instantane?.source ?? null,
    mesureA: Number.isNaN(mesure) ? null : new Date(mesure).toISOString(),
    ageMinutes,
    perime,
    fenetres,
    // Champs plats alignés sur codex-usage.mjs --json.
    fenetre5hRestant: fenetres[0].restantPct,
    semaineRestant: fenetres[1].restantPct
  };
  return res;
}

export function formater(r, marge = MARGE) {
  const lignes = r.fenetres.map((f) => {
    if (f.reinitialisee) return `${f.nom} : réinitialisée, mesure à actualiser`;
    if (f.restantPct == null) return `${f.nom} : inconnue`;
    const reset = f.resetA ? new Date(f.resetA).toLocaleString("fr-FR") : "?";
    return `${f.nom} : ${f.restantPct} % restant (remise à zéro ${reset})`;
  });
  lignes.push(r.mesureA
    ? `Mesure : ${new Date(r.mesureA).toLocaleString("fr-FR")} (il y a ${r.ageMinutes} min)`
    : "Mesure : aucune");
  if (r.code === 2) lignes.push(`STOP : quota Claude à ${marge} % ou moins sur une fenêtre : ne pas déléguer à Claude.`);
  else if (r.code === 1) lignes.push(r.fenetres.some((f) => f.restantPct == null)
    ? "STOP : usage Claude illisible (une mesure actuelle manque)."
    : "STOP : mesure de l'usage Claude périmée : ouvrir ou relancer une session Claude Code pour la rafraîchir.");
  else lignes.push("OK : Claude utilisable.");
  return lignes.join("\n");
}

export function ligneEtat(inst) {
  const parties = FENETRES.map((f) => {
    const w = inst?.fenetres?.[f.id];
    return w ? `${f.id} ${Math.round(w.utilisePct)} %` : null;
  }).filter(Boolean);
  return parties.length ? `Claude ${parties.join(" · ")}` : "";
}

function lireJson(chemin) {
  try { return JSON.parse(readFileSync(chemin, "utf8")); } catch { return null; }
}

function ecrireAtomique(chemin, objet) {
  mkdirSync(dirname(chemin), { recursive: true });
  const tmp = `${chemin}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(objet, null, 2));
  renameSync(tmp, chemin);
}

export async function quotaClaude({ ageMaxMinutes = AGE_MAX_MINUTES } = {}) {
  const chemin = cheminCache();
  const cache = lireJson(chemin);
  const maintenant = new Date();
  const quota = analyser(cache, maintenant, { ageMaxMinutes });
  // Un fichier explicitement choisi sert aussi aux simulations hors réseau.
  if (process.env.HYDROGENE_CLAUDE_USAGE) return quota;
  const aRenouveler = quota.perime || maintenant - Date.parse(quota.mesureA) >= INTERVALLE_MS ||
    quota.fenetres.some((f) => f.restantPct == null);
  if (!aRenouveler) return quota;
  if (!actualisation && maintenant - derniereTentative >= DELAI_REESSAI_MS) {
    derniereTentative = maintenant.getTime();
    actualisation = lireControle().then((mesure) => {
      if (mesure) {
        try { ecrireAtomique(chemin, mesure); } catch { /* mesure utilisable pour cet appel */ }
      }
      return mesure;
    }).finally(() => { actualisation = undefined; });
  }
  const mesure = actualisation ? await actualisation : null;
  return analyser(mesure ?? lireJson(chemin) ?? cache, new Date(), { ageMaxMinutes });
}

async function lireEntree() {
  let texte = "";
  for await (const morceau of process.stdin) texte += morceau;
  return texte;
}

async function principal(argv) {
  const chemin = cheminCache();
  if (argv.includes("--statusline")) {
    // Ne jamais faire échouer la ligne d'état de Claude Code.
    try {
      const entree = JSON.parse(await lireEntree());
      const precedent = lireJson(chemin);
      const inst = instantaneDepuisStatusline(entree, new Date().toISOString());
      if (inst) ecrireAtomique(chemin, inst);
      process.stdout.write(ligneEtat(inst ?? precedent) + "\n");
    } catch {
      process.stdout.write("\n");
    }
    return 0;
  }
  const i = argv.indexOf("--max-age");
  const ageMaxMinutes = i >= 0 && Number(argv[i + 1]) > 0 ? Number(argv[i + 1]) : AGE_MAX_MINUTES;
  const r = await quotaClaude({ ageMaxMinutes });
  console.log(argv.includes("--json") ? JSON.stringify(r) : formater(r));
  return r.code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await principal(process.argv.slice(2));
}
