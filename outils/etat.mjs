// État réuni d'une tâche pilotée depuis Codex : arbre GPT (fil principal et
// sous-agents), appels Claude rattachés à l'agent GPT qui les a lancés, quotas
// des deux abonnements et décision de délégation. Lecture seule, tout en local.
import { analyser as analyserClaude, quotaClaude } from './claude-usage.mjs';
import { choisirDelegation } from './choix-delegation.mjs';
import { analyser as analyserCodex, quotaCodex } from './codex-quota.mjs';
import { lireAppelsClaude } from './suivi-claude.mjs';
import { arbreCodex, filRacine, lireFilsCodex } from './suivi-codex.mjs';

// Un agent GPT peut attendre longtemps une commande sans rien écrire.
export const SILENCE_GPT_MINUTES = 60;

// Champs exposés d'un fil GPT (les tables internes du lecteur restent dedans).
const CHAMPS_GPT = ['fournisseur', 'thread', 'parent', 'depth', 'path', 'nickname', 'model', 'effort', 'requestedModel', 'requestedEffort', 'state', 'tours', 'tools', 'lastTool', 'debut', 'maj'];
function nœudPublic(f) {
  const n = {};
  for (const c of CHAMPS_GPT) if (f[c] != null) n[c] = f[c];
  if (n.state !== 'running' && f.maj) n.fin = f.maj;
  return n;
}

// Quota Codex : la mesure passive des fichiers de session si elle est récente,
// sinon le serveur d'application (mis en cache deux minutes).
export async function quotaCodexReuni({ passif, maintenant, lireServeur = quotaCodex }) {
  const depuisSession = passif ? analyserCodex(passif, maintenant) : null;
  if (depuisSession && !depuisSession.perime && depuisSession.ageMinutes <= 5) return depuisSession;
  const serveur = await lireServeur({ maintenant: () => maintenant });
  if (!depuisSession) return serveur;
  return Date.parse(serveur.mesureA ?? 0) >= Date.parse(depuisSession.mesureA ?? 0) ? serveur : depuisSession;
}

export async function etatHydrogene({
  thread,
  maintenant = new Date(),
  lireFils = lireFilsCodex,
  lireAppels = lireAppelsClaude,
  lireQuotaClaude,
  lireServeurCodex = quotaCodex,
  conditionsClaude = true,
} = {}) {
  const racineSessions = process.env.HYDROGENE_CODEX_SESSIONS;
  const { fils, quota: passif } = lireFils({ maintenant, ...(racineSessions ? { racine: racineSessions } : {}) });
  // Un fil demandé mais introuvable n'est jamais remplacé par une autre tâche.
  const racine = thread
    ? filRacine(fils, thread)?.thread
    : fils.filter((f) => f.depth === 0).sort((a, b) => Date.parse(b.maj ?? 0) - Date.parse(a.maj ?? 0))[0]?.thread;
  const appels = lireAppels({ maintenant });
  const claudeDe = (fil) => appels.filter((a) => a.codexThread === fil && a.etat === 'running');
  const gpt = (racine ? arbreCodex(fils, racine) : []).map((f) => {
    const n = nœudPublic(f);
    // Tour ouvert sans écriture depuis longtemps et sans appel Claude actif :
    // Codex a pu être fermé en plein tour.
    if (n.state === 'running' && (maintenant - Date.parse(n.maj ?? 0)) / 60000 > SILENCE_GPT_MINUTES && !claudeDe(n.thread).length) n.state = 'silencieux';
    return n;
  });
  const fileGpt = new Set(gpt.length ? gpt.map((n) => n.thread) : thread ? [thread] : []);
  const claude = appels.filter((a) => a.codexThread && fileGpt.has(a.codexThread));
  const horsTache = appels.filter((a) => !claude.includes(a));

  const [quotaC, quotaG] = await Promise.all([
    lireQuotaClaude ? analyserClaude(lireQuotaClaude(), maintenant) : quotaClaude(),
    quotaCodexReuni({ passif, maintenant, lireServeur: lireServeurCodex }),
  ]);
  const quotas = { claude: quotaC, codex: quotaG };
  const actifsGpt = gpt.filter((n) => n.state === 'running').length;
  const actifsClaude = claude.reduce((s, a) => s + a.agents.filter((x) => x.state === 'running').length, 0);
  return {
    v: 1,
    genereA: new Date(Math.max(maintenant.getTime(), Date.parse(quotaC.mesureA) || 0)).toISOString(),
    racine: racine ?? null,
    ...(thread && !racine ? { filIntrouvable: thread } : {}),
    actifs: { gpt: actifsGpt, claude: actifsClaude, total: actifsGpt + actifsClaude },
    gpt,
    claude,
    claudeHorsTache: horsTache.map(({ agents, ...resume }) => ({ ...resume, agents: agents.length })),
    quotas,
    delegation: choisirDelegation({ claude: quotas.claude, codex: quotas.codex, conditionsClaude }),
  };
}

const ETATS = { running: 'en cours', completed: 'terminé', failed: 'échec', interrupted: 'interrompu', stopped: 'arrêté', unknown: 'inconnu', silencieux: 'silencieux' };
const heure = (iso) => (iso ? new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : '?');

function ligneQuota(nom, q) {
  const fen = q.fenetres.map((f) => (f.restantPct == null ? `${f.id} inconnue` : `${f.id} ${f.restantPct} % (RAZ ${f.resetA ? new Date(f.resetA).toLocaleString('fr-FR', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '?'})`)).join(', ');
  const fraicheur = q.mesureA ? `mesuré à ${heure(q.mesureA)}${q.perime ? ', PÉRIMÉ' : ''}` : 'jamais mesuré';
  return `${nom} : ${fen} — ${fraicheur}`;
}

// Résumé texte, pour les clients MCP qui n'affichent pas l'interface.
export function resumeTexte(e) {
  const l = [];
  if (e.filIntrouvable) l.push(`Fil Codex ${e.filIntrouvable} introuvable dans les sessions des 12 dernières heures.`);
  l.push(`Actifs : ${e.actifs.total} (GPT ${e.actifs.gpt}, Claude ${e.actifs.claude})`);
  for (const n of e.gpt) {
    const qui = n.depth === 0 ? 'GPT principal' : `GPT ${n.path ?? n.thread}`;
    l.push(`${'  '.repeat(n.depth)}${qui} · ${n.model ?? '?'}${n.effort ? `/${n.effort}` : ''} · ${ETATS[n.state] ?? n.state}`);
    for (const appel of e.claude.filter((a) => a.codexThread === n.thread)) {
      for (const a of appel.agents) {
        const nom = a.agent === 0 ? 'Claude principal' : `Claude #${a.agent} ${a.type ?? ''}`.trim();
        const modele = a.model ?? (a.requestedModel ? `${a.requestedModel} (demandé)` : 'modèle non attesté');
        const etat = a.agent === 0 && appel.etat === 'silencieux' ? 'silencieux' : a.state;
        l.push(`${'  '.repeat(n.depth + 1 + (a.depth ?? 0))}${nom} · ${modele}${a.effort ? `/${a.effort}` : ''} · ${ETATS[etat] ?? etat}${a.tools ? ` · ${a.tools} appel${a.tools > 1 ? 's' : ''} d’outil` : ''}`);
      }
    }
  }
  l.push(ligneQuota('Quota Claude', e.quotas.claude));
  l.push(ligneQuota('Quota Codex', e.quotas.codex));
  for (const s of e.delegation.signaler) l.push(`À signaler : ${s}`);
  return l.join('\n');
}
