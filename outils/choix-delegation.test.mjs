import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyser as analyserClaude } from './claude-usage.mjs';
import { choisirDelegation, formaterDecision } from './choix-delegation.mjs';
import { analyser as analyserCodex, instantaneDepuisAppServer, oublierEchec, quotaCodex } from './codex-quota.mjs';

const maintenant = new Date('2026-11-19T12:00:00Z');
const il = (minutes) => new Date(maintenant - minutes * 60000).toISOString();
const dans = (heures) => new Date(maintenant.getTime() + heures * 3600000).toISOString();
const claude = (mesureA, h5 = 30, semaine = 10) => analyserClaude(
  { source: 'statusline', mesureA, fenetres: { '5h': { utilisePct: h5, resetA: dans(2) }, semaine: { utilisePct: semaine, resetA: dans(48) } } },
  maintenant,
);
const codex = (h5 = 50, semaine = 50, extra = {}) => analyserCodex(
  { source: 'app-server', mesureA: il(1), fenetres: { '5h': { utilisePct: h5, resetA: dans(3) }, semaine: { utilisePct: semaine, resetA: dans(70) } }, ...extra },
  maintenant,
);

test('quota Claude frais : les trois modèles Claude au choix du pilote', () => {
  const d = choisirDelegation({ claude: claude(il(5)), codex: codex() });
  assert.equal(d.claude.autorise, true);
  assert.deepEqual(d.claude.modeles, ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(d.defaut, { fournisseur: 'claude', choixDuPilote: true });
  assert.deepEqual(d.signaler, []);
});

test('quota Claude périmé : signalé à l’utilisateur, repli Sol effort moyen', () => {
  const d = choisirDelegation({ claude: claude(il(600)), codex: codex() });
  assert.equal(d.claude.autorise, false);
  assert.match(d.claude.raison, /périmée/);
  assert.deepEqual(d.defaut, { fournisseur: 'gpt', modele: 'gpt-6.2-sol', effort: 'medium' });
  assert.equal(d.gpt.autorise, true);
  assert.ok(d.gpt.modeles.includes('gpt-6.2-astra'));
  assert.match(d.signaler[0], /Repli sur GPT-6\.2 Sol/);
  assert.match(formaterDecision(d), /Défaut des délégations : gpt-6.2-sol, effort medium/);
});

test('quota Claude inconnu, épuisé ou fenêtre remise à zéro : même repli', () => {
  for (const q of [null, claude(il(5), 97), analyserClaude({ source: 'statusline', mesureA: il(30), fenetres: { '5h': { utilisePct: 20, resetA: il(1) }, semaine: { utilisePct: 5, resetA: dans(9) } } }, maintenant)]) {
    const d = choisirDelegation({ claude: q, codex: codex() });
    assert.equal(d.claude.autorise, false);
    assert.equal(d.defaut.modele, 'gpt-6.2-sol');
    assert.equal(d.signaler.length, 1);
  }
});

test('Codex à la marge ou bloqué : aucune délégation GPT, jamais de crédits payants', () => {
  for (const q of [codex(95), codex(10, 96), codex(10, 10, { bloque: true, creditsPayants: true }), null]) {
    const d = choisirDelegation({ claude: claude(il(600)), codex: q });
    assert.equal(d.gpt.autorise, false);
    assert.equal(d.defaut, null);
    assert.match(d.signaler.at(-1), /continue seul/);
  }
  const d = choisirDelegation({ claude: claude(il(5)), codex: codex(95) });
  assert.equal(d.claude.autorise, true);
  assert.equal(d.gpt.autorise, false);
});

test('conditions Claude non vérifiées : pas de Claude même avec du quota', () => {
  const d = choisirDelegation({ claude: claude(il(5)), codex: codex(), conditionsClaude: false });
  assert.equal(d.claude.autorise, false);
  assert.match(d.claude.raison, /conditions/);
});

test('codex-quota : instantané réduit, remise à zéro et péremption', () => {
  const inst = instantaneDepuisAppServer({
    ordinaryUsageAllowed: true,
    rateLimits: { primary: { usedPercent: 94, resetsAt: 1795000000 }, secondary: { usedPercent: 86, resetsAt: 1795500000 }, credits: { hasCredits: true }, planType: 'plus', accountId: 'SECRET' },
  }, new Date((1794990000 - 60) * 1000).toISOString());
  assert.equal(JSON.stringify(inst).includes('SECRET'), false);
  assert.equal(inst.fenetres['5h'].resetA, new Date(1795000000 * 1000).toISOString());
  const r = analyserCodex(inst, new Date(1794990000 * 1000), { ageMaxMinutes: 1e9 });
  assert.equal(r.code, 0);
  assert.equal(r.fenetre5hRestant, 6);
  assert.equal(r.creditsPayants, true);
  const apres = analyserCodex(inst, new Date(1795000001 * 1000), { ageMaxMinutes: 1e9 });
  assert.equal(apres.fenetres[0].reinitialisee, true);
  assert.equal(apres.code, 1);
  assert.equal(analyserCodex({ ...inst, mesureA: il(120) }, maintenant).perime, true);
});

test('codex-quota : cache frais réutilisé, échec de lecture sans perdre la dernière mesure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydrogene-codex-'));
  const chemin = join(dir, 'codex-usage.json');
  let appels = 0;
  const lire = async () => { appels += 1; return { rateLimits: { primary: { usedPercent: 40, resetsAt: 1795000000 }, secondary: { usedPercent: 20, resetsAt: 1795500000 } } }; };
  try {
    const t0 = new Date(1794990000 * 1000);
    const r1 = await quotaCodex({ chemin, lire, maintenant: () => t0 });
    assert.equal(r1.code, 0);
    await quotaCodex({ chemin, lire, maintenant: () => new Date(t0.getTime() + 60000) });
    assert.equal(appels, 1);
    let echecs = 0;
    const panne = async () => { echecs += 1; throw new Error('C:\\Users\\PRIVE\\chemin'); };
    const plusTard = () => new Date(t0.getTime() + 45 * 60000);
    const r3 = await quotaCodex({ chemin, lire: panne, maintenant: plusTard });
    assert.equal(r3.erreur, 'lecture impossible');
    assert.equal(r3.perime, true);
    assert.equal(r3.fenetre5hRestant, 60);
    assert.equal(JSON.parse(readFileSync(chemin, 'utf8')).source, 'app-server');
    // Pas de nouvelle tentative pendant la pause, ni de lectures en parallèle.
    await Promise.all([quotaCodex({ chemin, lire: panne, maintenant: plusTard }), quotaCodex({ chemin, lire: panne, maintenant: plusTard })]);
    assert.equal(echecs, 1);
  } finally {
    oublierEchec();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-quota : lectures simultanées regroupées en une seule', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hydrogene-codex-'));
  let appels = 0;
  const lire = () => new Promise((resolve) => { appels += 1; setTimeout(() => resolve({ rateLimits: { primary: { usedPercent: 1, resetsAt: 1795000000 }, secondary: { usedPercent: 1, resetsAt: 1795500000 } } }), 20); });
  try {
    const chemin = join(dir, 'c.json');
    const maintenant = () => new Date(1794990000 * 1000);
    await Promise.all([1, 2, 3].map(() => quotaCodex({ chemin, lire, maintenant, forcer: true })));
    assert.equal(appels, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
