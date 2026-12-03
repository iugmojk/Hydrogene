// Lecture des journaux d'événements du relais (claude-suivi.mjs --events) :
// un arbre d'agents Claude par appel, avec états, simultanéité et progression.
// Seuls les champs de la liste blanche du relais sont repris.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dossierEvenements, eventFields } from './claude-suivi.mjs';

const CHAMPS = new Set(eventFields);
// Un appel dont l'agent principal tourne encore mais qui n'a rien écrit depuis
// ce délai est signalé « silencieux » : le relais a pu être interrompu.
export const SILENCE_MINUTES = 20;

function nettoyer(evenement) {
  const propre = {};
  for (const [cle, valeur] of Object.entries(evenement ?? {})) if (CHAMPS.has(cle)) propre[cle] = valeur;
  return propre;
}

// Réduit les événements d'un appel en un arbre. `maintenant` sert à la fraîcheur.
export function reduireAppel(evenements, { maintenant = new Date(), id } = {}) {
  const agents = new Map();
  let codexThread;
  let session;
  let debut;
  let derniere;
  let actifsMax = 0;
  for (const brut of evenements) {
    const e = nettoyer(brut);
    if (e.v !== 1 || !Number.isInteger(e.agent)) continue;
    // Valeurs contrôlées à la lecture : le fichier a pu être altéré.
    for (const n of ['parent', 'depth', 'tools', 'active']) {
      if (e[n] !== undefined && !(Number.isInteger(e[n]) && e[n] >= 0)) delete e[n];
    }
    for (const t of ['codexThread', 'session', 'type', 'state', 'model', 'effort', 'requestedModel', 'lastTool']) {
      if (e[t] !== undefined && !(typeof e[t] === 'string' && /^[A-Za-z0-9_.:[\]-]{1,128}$/.test(e[t]))) delete e[t];
    }
    const ts = Date.parse(e.ts);
    if (Number.isFinite(ts)) {
      debut = debut == null ? ts : Math.min(debut, ts);
      derniere = derniere == null ? ts : Math.max(derniere, ts);
    }
    codexThread ??= e.codexThread;
    session ??= e.session;
    actifsMax = Math.max(actifsMax, Number.isInteger(e.active) ? e.active : 0);
    const a = agents.get(e.agent) ?? { agent: e.agent, debut: e.ts };
    for (const champ of ['type', 'parent', 'depth', 'state', 'model', 'effort', 'requestedModel', 'tools', 'lastTool']) {
      if (e[champ] !== undefined) a[champ] = e[champ];
    }
    if (a.state !== 'running' && a.fin == null) a.fin = e.ts;
    if (a.state === 'running') delete a.fin;
    a.maj = e.ts;
    agents.set(e.agent, a);
  }
  const liste = [...agents.values()].sort((x, y) => x.agent - y.agent);
  const principal = agents.get(0);
  const silence = derniere == null ? Infinity : (maintenant - derniere) / 60000;
  const enCours = principal?.state === 'running';
  // Relais muet trop longtemps (tué, plantage) : ses agents ne comptent plus
  // comme actifs et leur état devient inconnu.
  if (enCours && silence > SILENCE_MINUTES) {
    for (const a of liste) if (a.state === 'running') a.state = 'unknown';
  }
  return {
    fournisseur: 'claude',
    id,
    codexThread,
    session,
    debut: debut == null ? null : new Date(debut).toISOString(),
    maj: derniere == null ? null : new Date(derniere).toISOString(),
    etat: enCours ? (silence > SILENCE_MINUTES ? 'silencieux' : 'running') : principal?.state ?? 'unknown',
    actifs: liste.filter((a) => a.agent !== 0 && a.state === 'running').length,
    actifsMax,
    agents: liste,
  };
}

export function lireJsonl(texte) {
  const sortie = [];
  for (const ligne of texte.split(/\r?\n/)) {
    if (!ligne.trim()) continue;
    try { sortie.push(JSON.parse(ligne)); } catch { /* ligne en cours d'écriture */ }
  }
  return sortie;
}

// Appels récents du dossier d'événements, du plus récent au plus ancien.
export function lireAppelsClaude({ dossier = dossierEvenements(), maintenant = new Date(), depuisHeures = 12, max = 100 } = {}) {
  let noms;
  try { noms = readdirSync(dossier).filter((n) => n.endsWith('.jsonl')); } catch { return []; }
  const limite = maintenant - depuisHeures * 3600000;
  return noms
    .map((nom) => {
      const chemin = join(dossier, nom);
      try { return { nom, chemin, mtime: statSync(chemin).mtimeMs }; } catch { return null; }
    })
    .filter((f) => f && f.mtime >= limite)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, max)
    .map((f) => {
      let texte = '';
      try { texte = readFileSync(f.chemin, 'utf8'); } catch { /* fichier déplacé */ }
      return reduireAppel(lireJsonl(texte), { maintenant, id: f.nom.replace(/\.jsonl$/, '') });
    })
    .filter((appel) => appel.agents.length);
}
