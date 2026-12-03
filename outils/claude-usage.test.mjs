// Tests de claude-usage.mjs sur des données synthétiques : aucun appel réseau,
// aucun accès au vrai cache (HYDROGENE_CLAUDE_USAGE pointe vers un dossier
// temporaire pour les essais de bout en bout).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  analyser, cheminCache, formater, instantaneDepuisControle, instantaneDepuisStatusline, ligneEtat
} from "./claude-usage.mjs";

const SCRIPT = fileURLToPath(new URL("./claude-usage.mjs", import.meta.url));
const T0 = "2026-01-01T10:00:00.000Z";
const epoch = (iso) => Date.parse(iso) / 1000;
const apres = (min) => new Date(Date.parse(T0) + min * 60000);

test("réponse de contrôle : seuls les quotas de l’abonnement sont retenus", () => {
  const donnees = {
    subscription_type: "pro",
    rate_limits_available: true,
    session: { total_api_duration_ms: 0 },
    rate_limits: {
      five_hour: { utilization: 17, resets_at: "2026-01-01T12:00:00.000123+00:00" },
      seven_day: { utilization: 21, resets_at: "2026-01-05T00:00:00Z" },
    },
    autres_donnees: "à écarter",
  };
  const serialiser = (response, request_id = "hydrogene-usage") => JSON.stringify({
    type: "control_response", response: { subtype: "success", request_id, response },
  });
  assert.deepEqual(instantaneDepuisControle("ligne ignorée\n" + serialiser(donnees), T0), {
    source: "claude-code",
    mesureA: T0,
    fenetres: {
      "5h": { utilisePct: 17, resetA: "2026-01-01T12:00:00.000Z" },
      semaine: { utilisePct: 21, resetA: "2026-01-05T00:00:00.000Z" },
    },
  });
  assert.equal(instantaneDepuisControle(serialiser(donnees, "autre"), T0), null);
  const limites = {
    five_hour: { utilization: 0, resets_at: null },
    seven_day: { ...donnees.rate_limits.seven_day, utilization: 97, utilization_precise: 96.6 },
    limits: [{ kind: "session", is_active: false }],
  };
  const lire = () => instantaneDepuisControle(serialiser({ ...donnees, rate_limits: limites }), T0);
  const quota = analyser(lire(), apres(1));
  assert.equal(quota.fenetre5hRestant, 100);
  assert.equal(quota.fenetres[0].resetA, null);
  assert.equal(quota.semaineRestant, 3.4);
  assert.equal(quota.code, 2);
  limites.limits[0].is_active = true;
  assert.equal(lire(), null);
  delete limites.limits;
  assert.equal(lire(), null);
  for (const modification of [
    { subscription_type: "api" },
    { rate_limits_available: false },
    { session: { total_api_duration_ms: 1 } },
    { rate_limits: { five_hour: donnees.rate_limits.five_hour } },
  ]) {
    assert.equal(instantaneDepuisControle(serialiser({ ...donnees, ...modification }), T0), null);
  }
});

// Forme documentée de la ligne d'état (resets_at en secondes epoch).
const entreeStatusline = (p5, p7) => ({
  model: { id: "claude-test" },
  rate_limits: {
    five_hour: { used_percentage: p5, resets_at: epoch("2026-01-01T12:00:00Z") },
    seven_day: { used_percentage: p7, resets_at: epoch("2026-01-05T00:00:00Z") }
  }
});

test("ligne d'état : secondes epoch converties en ISO, mesure gardée", () => {
  const inst = instantaneDepuisStatusline(entreeStatusline(23.5, 41.2), T0);
  assert.deepEqual(inst, {
    source: "statusline",
    mesureA: T0,
    fenetres: {
      "5h": { utilisePct: 23.5, resetA: "2026-01-01T12:00:00.000Z" },
      semaine: { utilisePct: 41.2, resetA: "2026-01-05T00:00:00.000Z" }
    }
  });
});

test("ligne d'état sans quotas (clé API, début de session) : rien à enregistrer", () => {
  assert.equal(instantaneDepuisStatusline({ model: {} }, T0), null);
  assert.equal(instantaneDepuisStatusline({ rate_limits: {} }, T0), null);
  assert.equal(instantaneDepuisStatusline({ rate_limits: { five_hour: { used_percentage: "x" } } }, T0), null);
});

test("ligne d’état partielle : la fenêtre absente reste inconnue", () => {
  const inst = instantaneDepuisStatusline({ rate_limits: { seven_day: { used_percentage: 60, resets_at: epoch("2026-01-05T00:00:00Z") } } }, T0);
  assert.equal(inst.fenetres["5h"], undefined);
  assert.equal(inst.fenetres.semaine.utilisePct, 60);
  assert.equal(analyser(inst, apres(0)).code, 1);
});

test("analyse : utilisable, restant arrondi, champs plats alignés sur codex-usage", () => {
  const r = analyser(instantaneDepuisStatusline(entreeStatusline(23.5, 41.2), T0), apres(10));
  assert.equal(r.code, 0);
  assert.equal(r.utilisable, true);
  assert.equal(r.ageMinutes, 10);
  assert.equal(r.fenetre5hRestant, 76.5);
  assert.equal(r.semaineRestant, 58.8);
  assert.equal(r.fenetres[0].resetA, "2026-01-01T12:00:00.000Z");
  assert.match(formater(r), /OK : Claude utilisable/);
});

test("analyse : 5 % ou moins restant sur une fenêtre donne le code 2", () => {
  assert.equal(analyser(instantaneDepuisStatusline(entreeStatusline(95, 10), T0), apres(1)).code, 2);
  assert.equal(analyser(instantaneDepuisStatusline(entreeStatusline(10, 96), T0), apres(1)).code, 2);
  assert.equal(analyser(instantaneDepuisStatusline(entreeStatusline(94.9, 10), T0), apres(1)).code, 0);
  assert.equal(analyser(instantaneDepuisStatusline(entreeStatusline(150, 10), T0), apres(1)).fenetre5hRestant, 0);
});

test("analyse : remise à zéro passée depuis la mesure, la nouvelle fenêtre reste inconnue", () => {
  const inst = instantaneDepuisStatusline(entreeStatusline(99, 10), T0);
  const r = analyser(inst, apres(121), { ageMaxMinutes: 600 });
  assert.equal(r.fenetres[0].reinitialisee, true);
  assert.equal(r.fenetre5hRestant, null);
  assert.equal(r.code, 1);
});

test("analyse : mesure périmée ou absente donne le code 1", () => {
  const entree = entreeStatusline(10, 10);
  entree.rate_limits.five_hour.resets_at = epoch("2026-01-01T14:00:00Z");
  const inst = instantaneDepuisStatusline(entree, T0);
  const r = analyser(inst, apres(121));
  assert.equal(r.perime, true);
  assert.equal(r.code, 1);
  assert.match(formater(r), /périmée/);
  assert.equal(analyser(inst, apres(121), { ageMaxMinutes: 180 }).code, 0);
  const vide = analyser(null, apres(0));
  assert.equal(vide.code, 1);
  assert.equal(vide.fenetre5hRestant, null);
  assert.match(formater(vide), /illisible/);
  const partiel = analyser({ mesureA: T0, fenetres: { "5h": { utilisePct: 1, resetA: null } } }, apres(0));
  assert.equal(partiel.code, 1, "semaine inconnue");
});

test("analyse : l'épuisement prime sur la péremption", () => {
  const inst = instantaneDepuisStatusline(entreeStatusline(10, 99), T0);
  assert.equal(analyser(inst, apres(500)).code, 2);
});

test("ligne courte et chemin de cache", () => {
  assert.equal(ligneEtat(instantaneDepuisStatusline(entreeStatusline(23.5, 41.2), T0)), "Claude 5h 24 % · semaine 41 %");
  assert.equal(ligneEtat(null), "");
  assert.equal(cheminCache({ HYDROGENE_CLAUDE_USAGE: "x.json" }), "x.json");
  assert.match(cheminCache({ LOCALAPPDATA: "C:\\L" }), /Hydrogene[\\/]claude-usage\.json$/);
});

test("bout en bout : --statusline écrit le cache, la lecture rend le code", () => {
  const dossier = mkdtempSync(join(tmpdir(), "claude-usage-"));
  const cache = join(dossier, "cache.json");
  const env = { ...process.env, HYDROGENE_CLAUDE_USAGE: cache };
  try {
    const lancer = (args, input) => spawnSync(process.execPath, [SCRIPT, ...args], { env, input, encoding: "utf8" });
    assert.equal(lancer(["--json"]).status, 1, "pas de cache");
    const entree = entreeStatusline(20, 30);
    const demain = Math.floor(Date.now() / 1000) + 86400;
    entree.rate_limits.five_hour.resets_at = demain;
    entree.rate_limits.seven_day.resets_at = demain;
    const sl = lancer(["--statusline"], JSON.stringify(entree));
    assert.equal(sl.status, 0);
    assert.match(sl.stdout, /Claude 5h 20 %/);
    const ecrit = JSON.parse(readFileSync(cache, "utf8"));
    assert.equal(ecrit.source, "statusline");
    assert.ok(!JSON.stringify(ecrit).includes("claude-test"), "seuls les quotas sont gardés");
    // Une entrée sans quotas ne doit pas effacer la mesure.
    assert.equal(lancer(["--statusline"], "{}").status, 0);
    assert.equal(lancer(["--statusline"], "pas du json").status, 0);
    assert.equal(JSON.parse(readFileSync(cache, "utf8")).fenetres["5h"].utilisePct, 20);
    const lu = lancer(["--json"]);
    const r = JSON.parse(lu.stdout);
    assert.equal(lu.status, 0);
    assert.equal(r.fenetre5hRestant, 80);
    writeFileSync(cache, JSON.stringify({ source: "statusline", mesureA: new Date().toISOString(), fenetres: { "5h": { utilisePct: 97, resetA: "2999-01-01T00:00:00Z" }, semaine: { utilisePct: 1, resetA: "2999-01-01T00:00:00Z" } } }));
    const plein = lancer([]);
    assert.equal(plein.status, 2);
    assert.match(plein.stdout, /STOP/);
  } finally {
    rmSync(dossier, { recursive: true, force: true });
  }
});
