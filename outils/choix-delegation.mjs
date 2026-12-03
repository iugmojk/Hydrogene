#!/usr/bin/env node
// Choix du fournisseur pour les sous-tâches qu'un pilote GPT (Sol ou Astra) délègue.
//
// Le pilote garde le choix des missions, du modèle et de l'effort. Ce module dit
// seulement ce qui est permis par les quotas mesurés :
//   - quota Claude vérifié (mesure fraîche, plus de MARGE % sur les deux
//     fenêtres) : Opus 5.5, Sonnet 5.5 ou Haiku 5.5 au choix du pilote ;
//   - quota Claude inconnu, périmé ou insuffisant : le signaler à l’utilisateur et
//     continuer côté GPT, Sol en effort moyen par défaut ;
//   - quota Codex à MARGE % ou moins, ou illisible : pas de délégation GPT non
//     plus (jamais de crédits payants ni de remise à zéro offerte).
// Entrées : les résultats de `analyser` (claude-usage.mjs) et de codex-quota.mjs.
// Aucun accès disque ni réseau ici.

export const MODELES_CLAUDE = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
export const MODELES_GPT = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna'];
export const EFFORTS_GPT = ['low', 'medium', 'high', 'xhigh'];
export const DEFAUT_GPT = { modele: 'gpt-6.2-sol', effort: 'medium' };
// Le relais appelle la CLI officielle `claude -p` avec la session active : c'est
// l'usage scripté documenté de Claude Code, couvert par l'abonnement.
export const CONDITIONS_CLAUDE = 'CLI Claude Code officielle en mode -p, abonnement actif';

function raisonClaude(q) {
  if (!q) return 'quota Claude non mesuré';
  if (q.code === 2) return 'quota Claude à 5 % ou moins sur une fenêtre';
  if (q.fenetres?.some((f) => f.reinitialisee)) return 'fenêtre Claude remise à zéro depuis la mesure : quota inconnu';
  if (q.perime) return `mesure du quota Claude périmée (${q.ageMinutes ?? '?'} min)`;
  if (q.code === 1) return 'quota Claude inconnu sur une fenêtre';
  return null;
}

function raisonCodex(q) {
  if (!q) return 'quota Codex non mesuré';
  if (q.code === 2) return 'quota Codex à 5 % ou moins sur une fenêtre';
  if (q.perime) return 'mesure du quota Codex périmée';
  if (q.code !== 0) return 'quota Codex illisible';
  return null;
}

export function choisirDelegation({ claude, codex, conditionsClaude = true } = {}) {
  const blocageClaude = conditionsClaude ? raisonClaude(claude) : "conditions d'utilisation Claude non vérifiées";
  const blocageCodex = raisonCodex(codex);
  const decision = {
    claude: blocageClaude
      ? { autorise: false, raison: blocageClaude }
      : { autorise: true, modeles: MODELES_CLAUDE, conditions: CONDITIONS_CLAUDE },
    gpt: blocageCodex
      ? { autorise: false, raison: blocageCodex }
      : { autorise: true, modeles: MODELES_GPT, efforts: EFFORTS_GPT },
    defaut: null,
    signaler: [],
  };
  if (!blocageClaude) decision.defaut = { fournisseur: 'claude', choixDuPilote: true };
  else if (!blocageCodex) decision.defaut = { fournisseur: 'gpt', ...DEFAUT_GPT };
  if (blocageClaude) {
    decision.signaler.push(`Claude indisponible pour la délégation : ${blocageClaude}. ${blocageCodex ? 'Pas de repli GPT possible.' : 'Repli sur GPT-6.2 Sol, effort moyen par défaut.'}`);
  }
  if (blocageCodex) decision.signaler.push(`Pas de sous-agent GPT : ${blocageCodex}.`);
  if (blocageClaude && blocageCodex) decision.signaler.push('Le pilote continue seul, sans délégation.');
  return decision;
}

// Lecture des deux quotas puis décision. Pour simuler un quota Claude périmé,
// pointer HYDROGENE_CLAUDE_USAGE vers un cache dont la mesure est ancienne.
async function cli(argv) {
  const { quotaClaude } = await import('./claude-usage.mjs');
  const { quotaCodex } = await import('./codex-quota.mjs');
  const [claude, codex] = await Promise.all([quotaClaude(), quotaCodex()]);
  const d = choisirDelegation({ claude, codex });
  console.log(argv.includes('--json') ? JSON.stringify(d) : formaterDecision(d));
  return d.defaut ? 0 : 1;
}

export function formaterDecision(d) {
  const lignes = [];
  lignes.push(d.claude.autorise
    ? `Claude : autorisé (${d.claude.modeles.join(', ')}), au choix du pilote.`
    : `Claude : non (${d.claude.raison}).`);
  lignes.push(d.gpt.autorise
    ? `GPT : autorisé (${d.gpt.modeles.join(', ')}).`
    : `GPT : non (${d.gpt.raison}).`);
  if (d.defaut?.fournisseur === 'gpt') lignes.push(`Défaut des délégations : ${d.defaut.modele}, effort ${d.defaut.effort}.`);
  for (const s of d.signaler) lignes.push(`À signaler : ${s}`);
  return lignes.join('\n');
}

const { fileURLToPath } = await import('node:url');
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await cli(process.argv.slice(2));
}
