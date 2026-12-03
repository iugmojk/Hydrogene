// Tarifs API publics (USD par million de jetons), pour estimer le coût équivalent de
// l'activité de Claude Code et de Codex. Ce n'est pas ce que facture l'abonnement : c'est
// ce que coûteraient les mêmes jetons payés à l'API.
//
// Claude : tarifs d'Anthropic (référence de l'API Claude, relevée le 2026-11-22). Écriture
// du cache à 1,25 fois l'entrée (5 min) et 2 fois (1 h), lecture du cache au tarif indiqué
// par modèle. Mode rapide (`speed: "fast"`) : 2 fois le tarif standard. Recherche Web :
// 10 USD les 1 000 requêtes.
// Codex : page de tarifs d'OpenAI (developers.openai.com/api/docs/pricing, relevée le
// 2026-11-22, niveau Standard). Au-delà de 272 000 jetons d'entrée par requête, le tarif
// « long contexte » s'applique. Un modèle absent (gpt-reserve, codex-auto-review) n'a pas
// de tarif public : ses jetons sont comptés, son coût reste inconnu.

export const TARIFS_DATE = '2026-11-22';
export const TARIFS_SOURCES = [
  'https://platform.claude.com/docs/en/about-claude/pricing',
  'https://developers.openai.com/api/docs/pricing',
];

const M = 1e6;

// entree, sortie, lecture du cache ; écriture 5 min et 1 h dérivées de l'entrée.
const claude = (entree, sortie, lecture, extra = {}) => ({ entree, sortie, lecture, ecriture5m: entree * 1.25, ecriture1h: entree * 2, ...extra });

export const TARIFS_CLAUDE = {
  'claude-fable-5-2': claude(8, 40, 0.20),
  'claude-fable-5-1': claude(10, 50, 0.25),
  'claude-fable-5': claude(10, 50, 1),
  'claude-opus-5-5': claude(4, 20, 0.20),
  'claude-opus-5': claude(5, 25, 0.50),
  'claude-opus-4-8': claude(5, 25, 0.50),
  'claude-opus-4-7': claude(5, 25, 0.50),
  'claude-opus-4-6': claude(5, 25, 0.50),
  'claude-sonnet-5-5': claude(2, 10, 0.10),
  'claude-sonnet-5': claude(2, 10, 0.20),
  'claude-sonnet-4-6': claude(3, 15, 0.30),
  // Haiku 5.5 : deux grilles selon la taille de la requête (100 000 jetons au plus, ou au-delà).
  'claude-haiku-5-5': claude(0.10, 0.50, 0.01, { seuil: 100_000, long: claude(0.50, 2.50, 0.05) }),
  'claude-haiku-4-5': claude(1, 5, 0.10),
};

// entree (non mise en cache), lecture du cache, écriture du cache, sortie (raisonnement compris).
const gpt = (entree, lecture, ecriture, sortie, long = null) => ({ entree, lecture, ecriture, sortie, seuil: long ? 272_000 : null, long });

export const TARIFS_CODEX = {
  'gpt-5.5': gpt(5, 0.50, 5, 30, gpt(10, 1, 10, 45)),
  'gpt-5.6-sol': gpt(4, 0.40, 5, 20, gpt(8, 0.80, 10, 30)),
  'gpt-5.6-terra': gpt(2, 0.20, 2.50, 12, gpt(4, 0.40, 5, 18)),
  'gpt-6-sol': gpt(2, 0.20, 2.50, 10, gpt(4, 0.40, 5, 15)),
  'gpt-6-astra': gpt(10, 1, 12.50, 50, gpt(20, 2, 25, 75)),
  'gpt-6-luna': gpt(0.10, 0.01, 0.125, 0.50, gpt(0.20, 0.02, 0.25, 0.75)),
  'gpt-6.1-sol': gpt(2, 0.10, 2.50, 10, gpt(4, 0.20, 5, 15)),
  'gpt-6.2-sol': gpt(2, 0.10, 2.50, 10, gpt(4, 0.20, 5, 15)),
  'gpt-6.2-astra': gpt(8, 0.40, 10, 40, gpt(16, 0.80, 20, 60)),
};

// Identifiant exact, ou variante datée (« -20261101 ») ou « -latest » d'un identifiant connu.
// Un modèle plus récent (claude-opus-5-6) reste sans tarif plutôt que de prendre une grille
// périmée par préfixe.
function chercher(table, modele) {
  if (!modele) return null;
  const base = modele.replace(/-(\d{8}|latest)$/, '');
  return table[modele] ?? table[base] ?? null;
}

export const tarifConnu = (agent, modele) => chercher(agent === 'codex' ? TARIFS_CODEX : TARIFS_CLAUDE, modele) != null;

// u : { input, cacheWrite5m, cacheWrite1h, cacheRead, output, fast, webSearches } (jetons non mis en cache dans input).
export function coutClaude(modele, u) {
  let t = chercher(TARIFS_CLAUDE, modele);
  if (!t) return null;
  const requete = u.input + u.cacheWrite5m + u.cacheWrite1h + u.cacheRead;
  if (t.seuil && requete > t.seuil) t = t.long;
  const fois = u.fast ? 2 : 1;
  return fois * (u.input * t.entree + u.cacheWrite5m * t.ecriture5m + u.cacheWrite1h * t.ecriture1h
    + u.cacheRead * t.lecture + u.output * t.sortie) / M + (u.webSearches || 0) * 0.01;
}

// u : { input (non mis en cache), cacheRead, cacheWrite, output }.
export function coutCodex(modele, u) {
  let t = chercher(TARIFS_CODEX, modele);
  if (!t) return null;
  const requete = u.input + u.cacheRead + u.cacheWrite;
  if (t.seuil && t.long && requete > t.seuil) t = t.long;
  return (u.input * t.entree + u.cacheRead * t.lecture + u.cacheWrite * t.ecriture + u.output * t.sortie) / M;
}
