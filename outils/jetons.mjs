#!/usr/bin/env node
// Jetons de Claude Code et de Codex, jour par jour, lus dans leurs journaux locaux :
// - Claude Code : ~/.claude/projects/**/*.jsonl (une réponse du modèle par message
//   assistant, champ message.usage) ;
// - Codex : ~/.codex/sessions et ~/.codex/archived_sessions (enregistrements
//   token_usage_record, ou à défaut écarts du cumul des événements token_count), fils
//   compressés en Zstandard (.jsonl.zst) compris.
//
// S'y ajoute, dans `account.codex`, l'usage du compte Codex tel que l'affiche
// l'application (serveur d'application, voir « Usage du compte Codex » plus bas).
//
// Sortie : `--json` pour les clients qui consomment les statistiques, sinon un résumé texte. Le coût
// est un équivalent au tarif API public (tarifs.mjs), pas ce que facture l'abonnement.
//
// Cache incrémental : %LOCALAPPDATA%\Hydrogene\jetons-cache.json (ou HYDROGENE_JETONS),
// indexé par une empreinte du chemin de chaque journal, jamais par le chemin lui-même.
// Seule la fin ajoutée d'un journal est relue, sauf pour réévaluer les règles de dossier.
// Un journal effacé reste dans le cache : l'historique déjà lu est conservé.
//
// Confidentialité : le cache et la sortie ne gardent que des nombres de jetons, des
// dates, des identifiants de modèle, de session et de requête, et le nom du dossier de
// projet sous la racine (dossier de travail ou HYDROGENE_RACINE). Les rattachements par dossier
// ajoutent des empreintes de règle au cache. Aucun chemin complet ni contenu n'est repris.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, posix, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import { coutClaude, coutCodex, tarifConnu, TARIFS_DATE, TARIFS_SOURCES } from './tarifs.mjs';

const VERSION_CACHE = 2;
export const AUTRES = 'Autres dossiers';
const RE_NOM = /^[\p{L}\p{N} _.()-]{1,64}$/u;
const RE_ID = /^[A-Za-z0-9_.:-]{1,160}$/;
const RE_MODELE = /^[A-Za-z0-9][A-Za-z0-9_.:[\]-]{0,63}$/;
const TYPES_CODEX = ['"session_meta"', '"turn_context"', '"token_usage_record"', '"token_count"'];

const n = (x) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
const id = (v) => (typeof v === 'string' && RE_ID.test(v) ? v : null);
const modele = (v) => (typeof v === 'string' && RE_MODELE.test(v) ? v : null);
const empreinte = (valeur) => createHash('sha256').update(valeur).digest('hex').slice(0, 32);

function normaliserDossier(chemin) {
  if (typeof chemin !== 'string' || chemin.includes('\0')) return null;
  const windows = chemin.replace(/\//g, '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  if (/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(windows)) {
    return `w:${win32.normalize(windows).toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')}`;
  }
  if (chemin.startsWith('/')) return `p:${posix.normalize(chemin).replace(/\/+$/, '')}`;
  return null;
}

function lireRattachements(valeur) {
  if (!valeur) return null;
  let regles;
  try { regles = JSON.parse(valeur); } catch { return null; }
  const paires = (table) => table && typeof table === 'object' && !Array.isArray(table) ? Object.entries(table) : [];
  const dossiers = new Map();
  const sessions = new Map();
  for (const [dossier, nom] of paires(regles?.directories)) {
    const chemin = normaliserDossier(dossier);
    if (chemin && typeof nom === 'string' && RE_NOM.test(nom) && nom.trim()) dossiers.set(chemin, nom);
  }
  for (const [cle, nom] of paires(regles?.sessions)) {
    const separateur = cle.indexOf(':');
    const agent = cle.slice(0, separateur);
    if (separateur > 0 && (agent === 'claude' || agent === 'codex') && id(cle.slice(separateur + 1))
      && typeof nom === 'string' && RE_NOM.test(nom) && nom.trim()) sessions.set(cle, nom);
  }
  if (!dossiers.size && !sessions.size) return null;
  const chemins = [...dossiers.keys()].sort();
  return {
    sessions,
    empreinte: chemins.length ? empreinte(JSON.stringify(chemins)) : undefined,
    prefixes: chemins.map((chemin) => [chemin, empreinte(chemin)]).sort(([a], [b]) => b.length - a.length),
    projets: new Map(chemins.map((chemin) => [empreinte(chemin), dossiers.get(chemin)])),
  };
}

// Règle de dossier la plus précise qui couvre `cwd`. Une règle posée sur la racine ou
// au-dessus (pour les sessions lancées à la racine) ne prend que ce qui tomberait
// dans « Autres dossiers » : elle ne retire jamais une session à son dossier de projet.
function empreinteRattachement(cwd, rattachements, racine) {
  if (!rattachements?.prefixes.length) return undefined;
  const chemin = normaliserDossier(cwd);
  const regle = rattachements.prefixes.find(([prefixe]) => chemin === prefixe || chemin?.startsWith(`${prefixe}/`));
  if (!regle) return undefined;
  const sousRacine = regle[0].startsWith(`${normaliserDossier(racine)}/`);
  return sousRacine || projet(cwd, racine) === AUTRES ? regle[1] : undefined;
}

// -- Emplacements ---------------------------------------------------------------------

export function chemins(env = process.env) {
  const base = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Hydrogene') : join(homedir(), '.cache', 'hydrogene');
  const codexHome = env.CODEX_HOME || join(homedir(), '.codex');
  return {
    cache: env.HYDROGENE_JETONS || join(base, 'jetons-cache.json'),
    claude: (env.HYDROGENE_CLAUDE_PROJETS || join(homedir(), '.claude', 'projects')).split(';').filter(Boolean),
    codex: (env.HYDROGENE_CODEX_SESSIONS || `${join(codexHome, 'sessions')};${join(codexHome, 'archived_sessions')}`).split(';').filter(Boolean),
    racine: env.HYDROGENE_RACINE || 'C:\\dev',
    rattachements: lireRattachements(env.HYDROGENE_JETONS_RATTACHEMENTS),
  };
}

// Nom du projet d'un répertoire de travail : premier dossier sous la racine, worktrees
// ramenés à leur projet (racine\worktrees\<projet>\…). Rien d'autre du chemin n'est gardé.
export function projet(cwd, racine) {
  if (typeof cwd !== 'string' || !cwd) return null;
  const p = cwd.replace(/^\\\\\?\\/, '').replace(/\//g, '\\');
  const r = `${racine.replace(/\//g, '\\').replace(/\\+$/, '')}\\`;
  if (!`${p}\\`.toLowerCase().startsWith(r.toLowerCase())) return AUTRES;
  const parts = p.slice(r.length).split('\\').filter(Boolean);
  const nom = parts[0]?.toLowerCase() === 'worktrees' && parts[1] ? parts[1] : parts[0];
  if (!nom) return AUTRES;
  return RE_NOM.test(nom) ? nom : AUTRES;
}

function lister(dossier, sortie = []) {
  let entrees;
  try { entrees = readdirSync(dossier, { withFileTypes: true }); } catch { return sortie; }
  for (const e of entrees) {
    const p = join(dossier, e.name);
    if (e.isDirectory()) lister(p, sortie);
    else if (e.isFile() && (e.name.endsWith('.jsonl') || e.name.endsWith('.jsonl.zst'))) sortie.push(p);
  }
  return sortie;
}

// Lignes complètes entre `debut` et la fin du fichier ; la dernière ligne inachevée
// (session en cours d'écriture) sera relue la prochaine fois.
function lireLignes(fichier, debut, taille) {
  if (taille <= debut) return { lignes: [], fin: debut };
  const buf = Buffer.alloc(taille - debut);
  const fd = openSync(fichier, 'r');
  try {
    let lu = 0;
    while (lu < buf.length) {
      const k = readSync(fd, buf, lu, buf.length - lu, debut + lu);
      if (k <= 0) break;
      lu += k;
    }
  } finally { closeSync(fd); }
  const dernier = buf.lastIndexOf(0x0a);
  if (dernier < 0) return { lignes: [], fin: debut };
  return { lignes: buf.subarray(0, dernier).toString('utf8').split('\n'), fin: debut + dernier + 1 };
}

// Codex compresse ses anciens fils en Zstandard (rollout-….jsonl.zst) : un tel fichier ne
// change plus, il est lu en entier une fois puis gardé dans le cache.
function lireCompresse(fichier, taille) {
  return { lignes: zstdDecompressSync(readFileSync(fichier)).toString('utf8').split('\n'), fin: taille };
}

// -- Lecture des journaux ---------------------------------------------------------------
// Entrée de cache : [clé, horodatage ms, modèle, session, projet, sous-agent (0/1),
//   entrée hors cache, écriture cache 5 min, écriture cache 1 h, lecture cache, sortie,
//   raisonnement, rapide (0/1), recherches Web, sorte ('' Claude, 'r' ou 'c' Codex),
//   empreinte facultative du préfixe de dossier rattaché].

export function lignesClaude(lignes, etat, ctx) {
  const entrees = [];
  for (const ligne of lignes) {
    if (!ligne.includes('"usage"')) continue;
    let j;
    try { j = JSON.parse(ligne); } catch { continue; }
    if (j?.type !== 'assistant') continue;
    const m = j.message;
    const u = m?.usage;
    const mod = modele(m?.model);
    if (!u || !mod || mod === '<synthetic>') continue;
    const t = Date.parse(j.timestamp);
    if (!Number.isFinite(t)) continue;
    const ecriture = n(u.cache_creation_input_tokens);
    const ecriture1h = Math.min(ecriture, n(u.cache_creation?.ephemeral_1h_input_tokens));
    const e = [
      `${id(m.id) ?? id(j.uuid) ?? t}:${id(j.requestId) ?? ''}`, t, mod,
      id(j.sessionId) ?? etat.session ?? null,
      typeof j.cwd === 'string' ? projet(j.cwd, ctx.racine) : etat.projet ?? null,
      j.isSidechain || ctx.sousAgent ? 1 : 0,
      n(u.input_tokens), ecriture - ecriture1h, ecriture1h, n(u.cache_read_input_tokens), n(u.output_tokens),
      n(u.output_tokens_details?.thinking_tokens), u.speed === 'fast' ? 1 : 0, n(u.server_tool_use?.web_search_requests), '',
    ];
    if (e[6] + e[7] + e[8] + e[9] + e[10] === 0) continue;
    etat.session = e[3];
    etat.projet = e[4];
    if (typeof j.cwd === 'string') etat.rattachement = empreinteRattachement(j.cwd, ctx.rattachements, ctx.racine);
    if (etat.rattachement) e.push(etat.rattachement);
    entrees.push(e);
  }
  return entrees;
}

function usageCodex(u) {
  const lecture = n(u?.cached_input_tokens);
  return { entree: Math.max(0, n(u?.input_tokens) - lecture), lecture, ecriture: n(u?.cache_write_input_tokens),
    sortie: n(u?.output_tokens), raisonnement: n(u?.reasoning_output_tokens), total: n(u?.total_tokens) };
}

const ecart = (a, b) => ({ input_tokens: n(a.input_tokens) - n(b.input_tokens), cached_input_tokens: n(a.cached_input_tokens) - n(b.cached_input_tokens),
  cache_write_input_tokens: n(a.cache_write_input_tokens) - n(b.cache_write_input_tokens), output_tokens: n(a.output_tokens) - n(b.output_tokens),
  reasoning_output_tokens: n(a.reasoning_output_tokens) - n(b.reasoning_output_tokens), total_tokens: n(a.total_tokens) - n(b.total_tokens) });

export function lignesCodex(lignes, etat, ctx) {
  const entrees = [];
  const entree = (cle, t, u, sorte, session) => {
    const v = usageCodex(u);
    if (v.entree + v.lecture + v.ecriture + v.sortie === 0) return;
    const e = [cle, t, etat.modele ?? null, session ?? etat.session ?? null, etat.projet ?? null, etat.sousAgent ? 1 : 0,
      v.entree, v.ecriture, 0, v.lecture, v.sortie, v.raisonnement, 0, 0, sorte];
    if (etat.rattachement) e.push(etat.rattachement);
    entrees.push(e);
  };
  const lireProjet = (cwd) => {
    etat.projet = projet(cwd, ctx.racine);
    etat.rattachement = empreinteRattachement(cwd, ctx.rattachements, ctx.racine);
  };
  for (const ligne of lignes) {
    const tete = ligne.slice(0, 200);
    if (!TYPES_CODEX.some((type) => tete.includes(type))) continue;
    let j;
    try { j = JSON.parse(ligne); } catch { continue; }
    const p = j?.payload;
    const t = Date.parse(j?.timestamp);
    if (j?.type === 'session_meta') {
      etat.session = id(p?.id) ?? etat.session;
      if (typeof p?.cwd === 'string') lireProjet(p.cwd);
      etat.sousAgent = p?.thread_source === 'subagent' || Boolean(p?.source?.subagent);
    } else if (j?.type === 'turn_context') {
      etat.modele = modele(p?.model) ?? etat.modele;
      if (!etat.projet && typeof p?.cwd === 'string') lireProjet(p.cwd);
    } else if (j?.type === 'token_usage_record' && Number.isFinite(t)) {
      const cle = id(p?.response_id) ?? `${id(p?.turn_id) ?? ''}:${t}`;
      entree(`r:${cle}`, t, p?.usage, 'r', id(p?.session_id) ?? id(p?.thread_id));
    } else if (j?.type === 'event_msg' && p?.type === 'token_count' && p.info && Number.isFinite(t)) {
      // Ancien format : un événement répété (cumul inchangé) n'apporte rien. La requête se lit
      // dans last_token_usage : à la reprise d'un fil, le cumul peut sauter de plusieurs
      // millions sans requête correspondante. L'écart du cumul ne sert qu'en secours.
      const total = p.info.total_token_usage;
      if (!total) continue;
      const avant = etat.cumul;
      etat.cumul = total;
      if (avant && n(total.total_tokens) === n(avant.total_tokens)) continue;
      const u = p.info.last_token_usage
        ?? (avant && n(total.total_tokens) > n(avant.total_tokens) ? ecart(total, avant) : total);
      // Clé fondée sur les compteurs, pas sur le fil : un sous-agent Codex démarre en recopiant
      // les événements de son parent (mêmes cumuls, horodatage du fork), comptés une seule fois.
      const der = p.info.last_token_usage ?? {};
      const cle = [total.input_tokens, total.cached_input_tokens, total.output_tokens, total.reasoning_output_tokens,
        total.total_tokens, der.total_tokens].map(n).join(':');
      entree(`c:${cle}`, t, u, 'c');
    }
  }
  return entrees;
}

// -- Cache ------------------------------------------------------------------------------

export function chargerCache(fichier) {
  try {
    const c = JSON.parse(readFileSync(fichier, 'utf8'));
    if (c?.v === VERSION_CACHE && c.fichiers && typeof c.fichiers === 'object') return c;
  } catch { /* absent ou illisible : on repart de zéro */ }
  return { v: VERSION_CACHE, fichiers: {} };
}

function enregistrerCache(fichier, cache) {
  mkdirSync(dirname(fichier), { recursive: true });
  const tmp = `${fichier}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cache));
  renameSync(tmp, fichier);
}

// Entre deux copies d'une même réponse : la plus complète, puis la plus ancienne (la copie
// rejouée par un fork ou une reprise porte l'heure de la reprise, pas celle de la réponse).
const plusComplete = (e, deja) => !deja || e[10] > deja[10] || (e[10] === deja[10] && e[1] < deja[1]);

// Une réponse de Claude Code s'écrit sur plusieurs lignes (une par bloc de contenu) : on
// n'en garde qu'une, la plus complète, dès la lecture.
function garderPlusComplete(entrees) {
  const parCle = new Map();
  for (const e of entrees) {
    const deja = parCle.get(e[0]);
    if (plusComplete(e, deja)) parCle.set(e[0], e);
  }
  return parCle.size === entrees.length ? entrees : [...parCle.values()];
}

// Met à jour le cache à partir des journaux présents ; renvoie le nombre de fichiers relus.
export function actualiser(cache, ch) {
  const vus = new Set();
  let relus = 0;
  const regles = ch.rattachements?.empreinte;
  const sources = [...ch.claude.map((d) => ['claude', d]), ...ch.codex.map((d) => ['codex', d])];
  for (const [agent, dossier] of sources) {
    for (const fichier of lister(dossier)) {
      const cle = empreinte(fichier.toLowerCase());
      vus.add(cle);
      try {
        const st = statSync(fichier);
        let rec = cache.fichiers[cle];
        const aRattacher = regles && rec?.rattachements !== regles;
        if (!aRattacher && rec && !rec.disparu && st.size === rec.taille && st.mtimeMs === rec.mtime) continue;
        const compresse = fichier.endsWith('.zst');
        const garderRec = rec && rec.agent === agent && st.size >= rec.taille && st.mtimeMs >= rec.mtime;
        const garderEntrees = aRattacher && garderRec ? rec.entrees : [];
        const continuer = !aRattacher && !compresse && garderRec && rec.offset <= st.size;
        if (!continuer) rec = { agent, taille: 0, mtime: 0, offset: 0, etat: {}, entrees: [] };
        const ctx = { racine: ch.racine, rattachements: ch.rattachements,
          fichier: cle, sousAgent: agent === 'claude' && fichier.split(sep).includes('subagents') };
        const { lignes, fin } = compresse ? lireCompresse(fichier, st.size) : lireLignes(fichier, rec.offset, st.size);
        const nouvelles = agent === 'claude' ? lignesClaude(lignes, rec.etat, ctx) : lignesCodex(lignes, rec.etat, ctx);
        rec.entrees = garderPlusComplete([...rec.entrees, ...nouvelles, ...garderEntrees]);
        Object.assign(rec, { taille: st.size, mtime: st.mtimeMs, offset: fin, disparu: false, rattachements: regles });
        cache.fichiers[cle] = rec;
        relus += 1;
      } catch {
        // Journal effacé ou verrouillé entre-temps : il sera relu au prochain passage.
      }
    }
  }
  for (const [cle, rec] of Object.entries(cache.fichiers)) {
    if (!vus.has(cle)) rec.disparu = true;
  }
  return relus;
}

// -- Agrégation -------------------------------------------------------------------------

const pad = (x) => String(x).padStart(2, '0');
export const jourLocal = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

function vide() {
  return { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0, total: 0, cost: 0, unpricedTokens: 0, requests: 0 };
}

function cumuler(acc, e, cout) {
  const total = e[6] + e[7] + e[8] + e[9] + e[10];
  acc.input += e[6]; acc.cacheWrite += e[7] + e[8]; acc.cacheRead += e[9]; acc.output += e[10]; acc.reasoning += e[11];
  acc.total += total; acc.requests += 1;
  if (cout == null) acc.unpricedTokens += total; else acc.cost += cout;
}

function coutEntree(agent, e) {
  return agent === 'claude'
    ? coutClaude(e[2], { input: e[6], cacheWrite5m: e[7], cacheWrite1h: e[8], cacheRead: e[9], output: e[10], fast: e[12] === 1, webSearches: e[13] })
    : coutCodex(e[2], { input: e[6], cacheWrite: e[7], cacheRead: e[9], output: e[10] });
}

const arrondi = (o) => ({ ...o, cost: Math.round(o.cost * 10000) / 10000 });

export function agreger(cache, maintenant = new Date(), rattachements = null) {
  // Une même réponse peut figurer dans plusieurs journaux (session reprise, fil archivé) :
  // on la compte une fois, en gardant la version la plus complète.
  const uniques = { claude: new Map(), codex: new Map() };
  const sources = { claude: { files: 0, archived: 0 }, codex: { files: 0, archived: 0 } };
  for (const rec of Object.values(cache.fichiers)) {
    const s = sources[rec.agent];
    if (!s) continue;
    if (rec.disparu) s.archived += 1; else s.files += 1;
    const avecEnregistrements = rec.agent === 'codex' && rec.entrees.some((e) => e[14] === 'r');
    const carte = uniques[rec.agent];
    for (const e of rec.entrees) {
      if (avecEnregistrements && e[14] === 'c') continue;
      const deja = carte.get(e[0]);
      if (plusComplete(e, deja?.entree)) carte.set(e[0], { entree: e, rattachements: rec.rattachements });
      else if (rattachements?.empreinte && rec.rattachements === rattachements.empreinte
        && deja.rattachements !== rec.rattachements && deja.entree[3] === e[3]
        && deja.entree[1] === e[1] && deja.entree[10] === e[10]) {
        // Un fil archivé peut être présent deux fois. Reprend le rattachement du fichier relu.
        carte.set(e[0], { entree: [...deja.entree.slice(0, 15), e[15]], rattachements: rec.rattachements });
      }
    }
  }

  const jours = new Map(); const modeles = new Map(); const projets = new Map(); const heures = new Map();
  const nonTarifes = new Set();
  for (const agent of ['claude', 'codex']) {
    let premier = Infinity; let dernier = -Infinity;
    for (const { entree: e } of uniques[agent].values()) {
      const cout = coutEntree(agent, e);
      if (cout == null && e[2]) nonTarifes.add(e[2]);
      const date = jourLocal(e[1]);
      premier = Math.min(premier, e[1]); dernier = Math.max(dernier, e[1]);
      const cleJour = `${date}|${agent}`;
      if (!jours.has(cleJour)) jours.set(cleJour, { date, agent, ...vide(), sessionsSet: new Set(), subagentRequests: 0 });
      const j = jours.get(cleJour);
      cumuler(j, e, cout);
      if (e[3]) j.sessionsSet.add(e[3]);
      if (e[5]) j.subagentRequests += 1;

      const cleModele = `${agent}|${e[2] ?? 'inconnu'}`;
      if (!modeles.has(cleModele)) modeles.set(cleModele, { agent, model: e[2] ?? 'inconnu', ...vide(), priced: tarifConnu(agent, e[2]) });
      cumuler(modeles.get(cleModele), e, cout);

      const nomProjet = rattachements?.sessions.get(`${agent}:${e[3]}`)
        ?? rattachements?.projets.get(e[15]) ?? e[4] ?? AUTRES;
      const cleProjet = `${agent}|${nomProjet}`;
      if (!projets.has(cleProjet)) projets.set(cleProjet, { agent, project: nomProjet, total: 0, cost: 0, requests: 0, sessionsSet: new Set() });
      const p = projets.get(cleProjet);
      p.total += e[6] + e[7] + e[8] + e[9] + e[10]; p.cost += cout ?? 0; p.requests += 1;
      if (e[3]) p.sessionsSet.add(e[3]);

      const heure = new Date(e[1]).getHours();
      const cleHeure = `${agent}|${heure}`;
      if (!heures.has(cleHeure)) heures.set(cleHeure, { agent, hour: heure, total: 0, requests: 0 });
      const h = heures.get(cleHeure);
      h.total += e[6] + e[7] + e[8] + e[9] + e[10]; h.requests += 1;
    }
    Object.assign(sources[agent], {
      first: Number.isFinite(premier) ? jourLocal(premier) : null,
      last: Number.isFinite(dernier) ? jourLocal(dernier) : null,
      requests: uniques[agent].size,
    });
  }

  const sansSet = ({ sessionsSet, ...reste }) => ({ ...reste, sessions: sessionsSet.size });
  return {
    v: 1,
    generated: maintenant.toISOString(),
    pricing: { date: TARIFS_DATE, currency: 'USD', sources: TARIFS_SOURCES },
    sources,
    days: [...jours.values()].map((j) => arrondi(sansSet(j))).sort((a, b) => a.date.localeCompare(b.date) || a.agent.localeCompare(b.agent)),
    models: [...modeles.values()].map(arrondi).sort((a, b) => b.total - a.total),
    projects: [...projets.values()].map((p) => arrondi(sansSet(p))).sort((a, b) => b.total - a.total),
    hours: [...heures.values()].sort((a, b) => a.agent.localeCompare(b.agent) || a.hour - b.hour),
    unpriced: [...nonTarifes].sort(),
  };
}

export function statistiques(env = process.env, maintenant = new Date()) {
  const ch = chemins(env);
  const cache = chargerCache(ch.cache);
  const relus = actualiser(cache, ch);
  if (relus > 0 || !existsSync(ch.cache)) enregistrerCache(ch.cache, cache);
  return agreger(cache, maintenant, ch.rattachements);
}

// -- Usage du compte Codex --------------------------------------------------------------
// Les statistiques que montre l'application Codex (total, pic d'un jour, tâche la plus
// longue, séries, carte d'activité) viennent de `account/usage/read` du serveur
// d'application : l'usage du compte ChatGPT, tous appareils et Codex cloud compris. Les
// cases sont des jours UTC. Lire cet usage n'appelle aucun modèle et ne consomme aucun
// quota. Les journaux locaux restent la source du détail (modèles, projets, heures,
// coûts) : le compte les englobe, les deux ne s'additionnent jamais.
//
// Cache : %LOCALAPPDATA%\Hydrogene\codex-compte.json (ou HYDROGENE_CODEX_COMPTE ; « off »
// désactive la lecture), relu au plus toutes les AGE_COMPTE_MINUTES. Seuls des nombres
// et des dates y sont gardés, aucun identifiant de compte.

export const AGE_COMPTE_MINUTES = 15;
const RE_JOUR = /^\d{4}-\d{2}-\d{2}$/;
const entier = (x) => {
  const v = typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x;
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
};

export function cheminCompte(env = process.env) {
  if (env.HYDROGENE_CODEX_COMPTE) return env.HYDROGENE_CODEX_COMPTE === 'off' ? null : env.HYDROGENE_CODEX_COMPTE;
  const base = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Hydrogene') : join(homedir(), '.cache', 'hydrogene');
  return join(base, 'codex-compte.json');
}

// Réponse `account/usage/read` → instantané réduit (nombres et dates seulement).
export function compteDepuisReponse(reponse, mesureA) {
  const s = reponse?.summary;
  if (!s || typeof s !== 'object' || !Array.isArray(reponse.dailyUsageBuckets)) return null;
  const parJour = new Map();
  for (const b of reponse.dailyUsageBuckets) {
    const date = typeof b?.startDate === 'string' ? b.startDate.slice(0, 10) : '';
    const total = entier(b?.tokens);
    if (!RE_JOUR.test(date) || total == null) continue;
    parJour.set(date, (parJour.get(date) ?? 0) + total);
  }
  const days = [...parJour].sort(([a], [b]) => a.localeCompare(b)).map(([date, total]) => ({ date, total }));
  return {
    source: 'app-server',
    measuredAt: mesureA,
    timezone: 'UTC',
    summary: {
      lifetimeTokens: entier(s.lifetimeTokens),
      peakDailyTokens: entier(s.peakDailyTokens),
      longestTurnSeconds: entier(s.longestRunningTurnSec),
      currentStreakDays: entier(s.currentStreakDays),
      longestStreakDays: entier(s.longestStreakDays),
    },
    first: days[0]?.date ?? null,
    last: days.at(-1)?.date ?? null,
    days,
  };
}

const lireCompte = () => import('./codex-quota.mjs').then((m) => m.lireAppServer({ methode: 'account/usage/read' }));

// Renvoie `{ codex, error }` : `codex` est le dernier instantané connu (avec son âge) ou
// null, `error` un message fixe si la lecture du serveur a échoué.
export async function compteCodex({ chemin = cheminCompte(), maintenant = new Date(), ageCacheMinutes = AGE_COMPTE_MINUTES, lire = lireCompte, forcer = false } = {}) {
  if (!chemin) return { codex: null, error: null };
  let inst = null;
  try { inst = JSON.parse(readFileSync(chemin, 'utf8')); } catch { /* pas encore lu */ }
  if (!Array.isArray(inst?.days) || !inst?.measuredAt) inst = null;
  const age = inst ? (maintenant - Date.parse(inst.measuredAt)) / 60000 : Infinity;
  let error = null;
  if (forcer || !(age >= 0 && age < ageCacheMinutes)) {
    try {
      const frais = compteDepuisReponse(await lire(), maintenant.toISOString());
      if (frais) {
        inst = frais;
        try {
          mkdirSync(dirname(chemin), { recursive: true });
          const tmp = `${chemin}.${process.pid}.tmp`;
          writeFileSync(tmp, JSON.stringify(inst));
          renameSync(tmp, chemin);
        } catch { error = 'cache non écrit'; }
      } else error = 'réponse sans usage';
    } catch (e) {
      // Messages fixes seulement : rien du système ni du serveur ne sort.
      error = e?.message === 'délai dépassé' ? 'délai dépassé' : 'lecture impossible';
    }
  }
  if (!inst) return { codex: null, error };
  const ageMinutes = Math.round((maintenant - Date.parse(inst.measuredAt)) / 60000);
  return { codex: { ...inst, ageMinutes }, error };
}

// -- Ligne de commande ------------------------------------------------------------------

const compact = (x) => new Intl.NumberFormat('fr-FR', { notation: 'compact', maximumFractionDigits: 1 }).format(x);
const dollars = (x) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD' }).format(x);

export function resume(stats, maintenant = new Date()) {
  const lignes = [];
  const depuis = jourLocal(maintenant.getTime() - 6 * 86400000);
  for (const [agent, nom] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
    const jours = stats.days.filter((d) => d.agent === agent);
    const somme = (liste, cle) => liste.reduce((s, d) => s + d[cle], 0);
    const semaine = jours.filter((d) => d.date >= depuis);
    const s = stats.sources[agent];
    lignes.push(`${nom} : ${compact(somme(jours, 'total'))} jetons, ${dollars(somme(jours, 'cost'))} au tarif API`
      + ` (depuis ${s.first ?? '—'}) ; 7 derniers jours : ${compact(somme(semaine, 'total'))}, ${dollars(somme(semaine, 'cost'))}.`);
  }
  const compte = stats.account?.codex;
  if (compte?.summary?.lifetimeTokens != null) {
    lignes.push(`Compte Codex (tous appareils, jours UTC jusqu’au ${compte.last ?? '—'}) : ${compact(compte.summary.lifetimeTokens)} jetons`
      + `, pic ${compact(compte.summary.peakDailyTokens ?? 0)} sur un jour, série ${compte.summary.currentStreakDays ?? 0} jours.`);
  } else if (stats.account?.error) lignes.push(`Compte Codex : ${stats.account.error}.`);
  if (stats.unpriced.length) lignes.push(`Sans tarif public : ${stats.unpriced.join(', ')}.`);
  return lignes.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stats = statistiques();
  stats.account = await compteCodex({ forcer: process.argv.includes('--forcer') });
  process.stdout.write(process.argv.includes('--json') ? `${JSON.stringify(stats)}\n` : `${resume(stats)}\n`);
}
