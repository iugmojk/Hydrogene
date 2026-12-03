#!/usr/bin/env node
// Quota Codex (abonnement ChatGPT) avec fenêtres, remises à zéro et fraîcheur,
// dans la même forme que `analyser` de claude-usage.mjs.
//
// Source : `account/rateLimits/read` du serveur d'application de la CLI Codex,
// Lire le quota n'appelle aucun modèle. La dernière lecture est
// gardée dans %LOCALAPPDATA%\Hydrogene\codex-usage.json (ou
// HYDROGENE_CODEX_USAGE) pour que le panneau ne relance pas le serveur à chaque
// rafraîchissement.
//
//   node codex-quota.mjs [--json] [--max-age <minutes>]   lit (cache si frais)
// Sortie : 0 = utilisable, 2 = MARGE % ou moins sur une fenêtre, 1 = illisible.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARGE = 5;
export const AGE_MAX_MINUTES = 30;
export const AGE_CACHE_MINUTES = 2;
const FENETRES = [
  { id: '5h', cle: 'primary', nom: 'Fenêtre 5 h' },
  { id: 'semaine', cle: 'secondary', nom: 'Semaine' },
];

export function cheminCache(env = process.env) {
  if (env.HYDROGENE_CODEX_USAGE) return env.HYDROGENE_CODEX_USAGE;
  const base = env.LOCALAPPDATA ?? join(homedir(), '.cache');
  return join(base, env.LOCALAPPDATA ? 'Hydrogene' : 'hydrogene', 'codex-usage.json');
}

const nombre = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

// Instantané réduit depuis la réponse `account/rateLimits/read` : pourcentages,
// dates, indicateurs. Aucun identifiant de compte.
export function instantaneDepuisAppServer(reponse, mesureA) {
  const rl = reponse?.rateLimits;
  if (!rl || typeof rl !== 'object') return null;
  const fenetres = {};
  for (const f of FENETRES) {
    const w = rl[f.cle];
    const pct = nombre(w?.usedPercent);
    if (pct == null) continue;
    const reset = nombre(w.resetsAt);
    fenetres[f.id] = {
      utilisePct: Math.min(100, Math.max(0, pct)),
      resetA: reset == null ? null : new Date(reset * 1000).toISOString(),
    };
  }
  return {
    source: 'app-server',
    mesureA,
    fenetres,
    bloque: reponse.ordinaryUsageAllowed === false || rl.rateLimitReachedType != null,
    creditsPayants: typeof rl.credits?.hasCredits === 'boolean' ? rl.credits.hasCredits : null,
  };
}

export function analyser(inst, maintenant, { ageMaxMinutes = AGE_MAX_MINUTES, marge = MARGE } = {}) {
  const mesure = inst?.mesureA ? Date.parse(inst.mesureA) : NaN;
  const age = (maintenant - mesure) / 60000;
  const fenetres = FENETRES.map((f) => {
    const w = inst?.fenetres?.[f.id];
    if (!w || nombre(w.utilisePct) == null) {
      return { id: f.id, nom: f.nom, utilisePct: null, restantPct: null, resetA: null, reinitialisee: false };
    }
    const reinitialisee = w.resetA != null && Date.parse(w.resetA) <= maintenant.getTime();
    const utilisePct = reinitialisee ? null : w.utilisePct;
    return {
      id: f.id, nom: f.nom, utilisePct,
      restantPct: utilisePct == null ? null : Math.round((100 - utilisePct) * 10) / 10,
      resetA: w.resetA, reinitialisee,
    };
  });
  const inconnu = fenetres.some((f) => f.restantPct == null);
  const perime = !Number.isFinite(age) || age > ageMaxMinutes || age < -5;
  const epuise = Boolean(inst?.bloque) || fenetres.some((f) => f.restantPct != null && f.restantPct <= marge);
  const code = epuise ? 2 : inconnu || perime ? 1 : 0;
  return {
    outil: 'codex',
    utilisable: code === 0,
    code,
    source: inst?.source ?? null,
    mesureA: Number.isNaN(mesure) ? null : new Date(mesure).toISOString(),
    ageMinutes: Number.isFinite(age) ? Math.round(age) : null,
    perime,
    fenetres,
    creditsPayants: inst?.creditsPayants ?? null,
    fenetre5hRestant: fenetres[0].restantPct,
    semaineRestant: fenetres[1].restantPct,
  };
}

// Interroge `codex app-server` (JSON-RPC ligne à ligne). Délai borné, arbre de
// processus arrêté à la fin. `methode` : une méthode de lecture seule
// (`account/rateLimits/read` par défaut, `account/usage/read` pour jetons.mjs).
export function lireAppServer({ delaiMs = 30000, methode = 'account/rateLimits/read' } = {}) {
  const windows = process.platform === 'win32';
  const proc = windows
    ? spawn('codex app-server', { shell: true, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    : spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
  let suivant = 1;
  const attente = new Map();
  let tampon = '';
  const arreter = () => {
    try { proc.stdin.end(); } catch {}
    if (windows && proc.pid) spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else try { proc.kill(); } catch {}
  };
  proc.stdout.on('data', (morceau) => {
    tampon += morceau;
    let i;
    while ((i = tampon.indexOf('\n')) >= 0) {
      const ligne = tampon.slice(0, i).trim();
      tampon = tampon.slice(i + 1);
      let msg;
      try { msg = JSON.parse(ligne); } catch { continue; }
      const p = msg?.id != null && attente.get(msg.id);
      if (!p) continue;
      attente.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? 'erreur app-server'));
      else p.resolve(msg.result);
    }
  });
  const envoyer = (m) => proc.stdin.write(`${JSON.stringify(m)}\n`);
  const requete = (method, params) => new Promise((resolve, reject) => {
    const id = suivant++;
    attente.set(id, { resolve, reject });
    envoyer({ id, method, params });
  });
  let minuterie;
  const delai = new Promise((_, reject) => {
    minuterie = setTimeout(() => reject(new Error('délai dépassé')), delaiMs);
  });
  const echec = new Promise((_, reject) => {
    proc.on('error', reject);
    proc.on('exit', () => reject(new Error('serveur arrêté')));
  });
  return Promise.race([
    (async () => {
      await requete('initialize', { clientInfo: { title: 'Hydrogène', name: 'hydrogene-codex-quota', version: '1.0.0' }, capabilities: { experimentalApi: false } });
      envoyer({ method: 'initialized', params: {} });
      return requete(methode, {});
    })(),
    delai,
    echec,
  ]).finally(() => { clearTimeout(minuterie); arreter(); });
}

function lireJson(chemin) {
  try { return JSON.parse(readFileSync(chemin, 'utf8')); } catch { return null; }
}

function ecrireAtomique(chemin, objet) {
  mkdirSync(dirname(chemin), { recursive: true });
  const tmp = `${chemin}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(objet, null, 2));
  renameSync(tmp, chemin);
}

// Une seule lecture du serveur à la fois, et pas de nouvel essai pendant
// ECHEC_PAUSE_MS après un échec : le widget rappelle l'outil toutes les 4 s.
export const ECHEC_PAUSE_MS = 120000;
let enVol = null;
let dernierEchec = null;
function lireUneFois(lire, maintenant) {
  if (dernierEchec && maintenant - dernierEchec.a < ECHEC_PAUSE_MS) return Promise.reject(new Error(dernierEchec.message));
  enVol ??= lire().then(
    (r) => { dernierEchec = null; return r; },
    (e) => { dernierEchec = { a: Date.now(), message: e.message === 'délai dépassé' ? e.message : 'lecture impossible' }; throw new Error(dernierEchec.message); },
  ).finally(() => { enVol = null; });
  return enVol;
}
export function oublierEchec() { dernierEchec = null; }

// Renvoie l'analyse. Relit le serveur seulement si le cache date de plus de
// `ageCacheMinutes` ; en cas d'échec, l'ancien instantané reste affiché avec
// son âge réel (et devient périmé au-delà de `ageMaxMinutes`).
export async function quotaCodex({ maintenant = () => new Date(), chemin = cheminCache(), ageCacheMinutes = AGE_CACHE_MINUTES, ageMaxMinutes = AGE_MAX_MINUTES, lire = lireAppServer, forcer = false } = {}) {
  let inst = lireJson(chemin);
  const age = inst?.mesureA ? (maintenant() - Date.parse(inst.mesureA)) / 60000 : Infinity;
  let erreur = null;
  if (forcer || !(age >= 0 && age < ageCacheMinutes)) {
    try {
      const frais = instantaneDepuisAppServer(await lireUneFois(lire, Date.now()), maintenant().toISOString());
      if (frais) {
        inst = frais;
        try { ecrireAtomique(chemin, inst); } catch { erreur = 'cache non écrit'; }
      } else erreur = 'réponse sans quota';
    } catch (e) {
      // Messages fixes seulement : rien du système ni du serveur ne sort.
      erreur = ['délai dépassé', 'lecture impossible'].includes(e.message) ? e.message : 'lecture impossible';
    }
  }
  const r = analyser(inst, maintenant(), { ageMaxMinutes });
  if (erreur) r.erreur = erreur;
  return r;
}

export function formater(r) {
  const lignes = r.fenetres.map((f) => {
    if (f.reinitialisee) return `${f.nom} : réinitialisée, mesure à actualiser`;
    if (f.restantPct == null) return `${f.nom} : inconnue`;
    const reset = f.resetA ? new Date(f.resetA).toLocaleString('fr-FR') : '?';
    return `${f.nom} : ${f.restantPct} % restant (remise à zéro ${reset})`;
  });
  lignes.push(r.mesureA ? `Mesure : ${new Date(r.mesureA).toLocaleString('fr-FR')} (il y a ${r.ageMinutes} min)` : 'Mesure : aucune');
  if (r.code === 2) lignes.push(`STOP : quota Codex à ${MARGE} % ou moins : pas de sous-agent GPT.`);
  else if (r.code === 1) lignes.push('STOP : usage Codex illisible ou périmé.');
  else lignes.push('OK : Codex utilisable.');
  return lignes.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--max-age');
  const ageMaxMinutes = i >= 0 && Number(argv[i + 1]) > 0 ? Number(argv[i + 1]) : AGE_MAX_MINUTES;
  const r = await quotaCodex({ ageMaxMinutes, forcer: argv.includes('--forcer') });
  console.log(argv.includes('--json') ? JSON.stringify(r) : formater(r));
  process.exitCode = r.code;
}
