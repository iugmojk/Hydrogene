// Lecture des fichiers rollout de Codex (~/.codex/sessions/AAAA/MM/JJ/rollout-*.jsonl) :
// un fil par fichier, l'arbre des sous-agents (parent_thread_id), états, progression,
// modèle observé et demandé, quota. Sortie alignée sur suivi-claude.mjs
// (fournisseur, état, debut/maj en ISO, tools/lastTool).
//
// Confidentialité : seuls des identifiants, noms d'outil, modèles, efforts, chemins
// d'agent (/root/x), nombres et dates sont repris, et seulement s'ils collent à un
// motif court. Aucun texte de message, consigne, sortie d'outil, argument autre que
// model/reasoning_effort/task_name, ni chemin de fichier n'est conservé. Du résultat
// de list_agents, seule la clé d'état (errored, completed…) est lue, jamais sa valeur.
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const RE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const RE_OUTIL = /^[A-Za-z0-9_.:-]{1,64}$/;
const RE_MODELE = /^[A-Za-z0-9][A-Za-z0-9_.:[\]-]{0,63}$/;
const RE_NOM = /^[\p{L}\p{N}_.:-]{1,64}$/u;
const RE_CHEMIN = /^\/[A-Za-z0-9_/.-]{1,100}$/;
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'minimal', 'none']);
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RE_FORK = new RegExp(`${UUID}_${UUID}`, 'i');
const KINDS = new Set(['started', 'interacted', 'completed', 'interrupted']);
const ETATS_LISTE = { errored: 'failed', error: 'failed', failed: 'failed', completed: 'completed', running: 'running', interrupted: 'interrupted' };
const MAX_ENTREES = 200;

const texteSi = (re) => (v) => (typeof v === 'string' && re.test(v) ? v : null);
const id = texteSi(RE_ID);
const outil = texteSi(RE_OUTIL);
const modele = texteSi(RE_MODELE);
const nom = texteSi(RE_NOM);
const chemin = texteSi(RE_CHEMIN);
const effort = (v) => (typeof v === 'string' && EFFORTS.has(v) ? v : null);
const nombre = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

function iso(valeur) {
  const t = valeur instanceof Date ? valeur.getTime() : typeof valeur === 'string' ? Date.parse(valeur) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const isoSecondes = (s) => (nombre(s) == null ? null : new Date(s * 1000).toISOString());

// Instantané de quota depuis `rate_limits` d'un événement token_count, dans la forme
// de instantaneDepuisAppServer (codex-quota.mjs). Seul le limiteur « codex » compte.
export function instantaneQuotaRollout(rateLimits, timestamp) {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  if (rateLimits.limit_id != null && rateLimits.limit_id !== 'codex') return null;
  const fenetres = {};
  for (const [cle, idFenetre] of [['primary', '5h'], ['secondary', 'semaine']]) {
    const w = rateLimits[cle];
    const pct = nombre(w?.used_percent);
    if (pct == null) continue;
    fenetres[idFenetre] = { utilisePct: Math.min(100, Math.max(0, pct)), resetA: isoSecondes(w.resets_at) };
  }
  if (!Object.keys(fenetres).length) return null;
  return {
    source: 'rollout',
    mesureA: iso(timestamp),
    fenetres,
    bloque: rateLimits.rate_limit_reached_type != null,
    creditsPayants: typeof rateLimits.credits?.has_credits === 'boolean' ? rateLimits.credits.has_credits : null,
  };
}

const plusRecent = (a, b) => (!a ? b : !b ? a : Date.parse(b.mesureA ?? 0) >= Date.parse(a.mesureA ?? 0) ? b : a);

function limiter(map) {
  while (map.size > MAX_ENTREES) map.delete(map.keys().next().value);
}

export function creerAccumulateur() {
  return {
    exclu: false, meta: null, model: null, effort: null,
    ouverts: new Set(), derniereFin: null, tours: 0, tools: 0, lastTool: null, tourDebut: null,
    debut: null, maj: null, quota: null,
    appelsListe: new Set(), demandes: new Map(), statuts: new Map(), activites: new Map(),
  };
}

function lireMeta(p) {
  const spawn = p?.source?.subagent?.thread_spawn;
  const pathAgent = chemin(p.agent_path) ?? chemin(spawn?.agent_path);
  const segments = pathAgent ? pathAgent.split('/').filter(Boolean).length - 1 : null;
  const parent = id(p.parent_thread_id) ?? id(spawn?.parent_thread_id);
  const profondeur = Number.isInteger(spawn?.depth) && spawn.depth >= 0 && spawn.depth < 100 ? spawn.depth : null;
  return {
    thread: id(p.id),
    parent,
    path: pathAgent,
    nickname: nom(p.agent_nickname) ?? nom(spawn?.agent_nickname),
    depth: segments != null && segments >= 0 ? segments : profondeur ?? (parent ? 1 : 0),
  };
}

function statutsDepuisListe(sortie, acc, a) {
  let donnees = sortie;
  if (typeof sortie === 'string') {
    try { donnees = JSON.parse(sortie); } catch { return; }
  }
  if (!Array.isArray(donnees?.agents)) return;
  for (const agent of donnees.agents) {
    const path = chemin(agent?.agent_name);
    if (!path) continue;
    const statut = agent.agent_status;
    // Seule la clé d'état est lue, jamais sa valeur.
    const cle = typeof statut === 'string' ? statut : statut && typeof statut === 'object' ? Object.keys(statut)[0] : null;
    acc.statuts.set(path, { etat: ETATS_LISTE[cle] ?? 'unknown', a });
  }
  limiter(acc.statuts);
}

function appelOutil(p, acc, a) {
  const nomOutil = outil(p.name);
  if (acc.ouverts.size || !acc.tours) acc.tools += 1; // hors tour ouvert, le compteur du dernier tour ne bouge plus
  acc.lastTool = nomOutil;
  const callId = id(p.call_id);
  if (nomOutil === 'list_agents' && callId) {
    acc.appelsListe.add(callId);
    if (acc.appelsListe.size > MAX_ENTREES) acc.appelsListe.delete(acc.appelsListe.values().next().value);
  }
  if (nomOutil === 'spawn_agent' && typeof p.arguments === 'string') {
    let args;
    try { args = JSON.parse(p.arguments); } catch { return; }
    const tache = id(args?.task_name);
    if (tache) {
      acc.demandes.set(tache, { model: modele(args.model), effort: effort(args.reasoning_effort), a });
      limiter(acc.demandes);
    }
  }
}

function evenement(p, acc, a, ts) {
  switch (p?.type) {
    case 'task_started': {
      const tour = id(p.turn_id) ?? `#${acc.tours}`;
      acc.ouverts.add(tour);
      acc.tours += 1;
      acc.tools = 0;
      acc.tourDebut = isoSecondes(p.started_at) ?? a;
      break;
    }
    case 'task_complete':
    case 'turn_aborted': {
      const tour = id(p.turn_id);
      if (tour && acc.ouverts.has(tour)) acc.ouverts.delete(tour);
      else if (!tour) acc.ouverts.clear();
      acc.derniereFin = p.type === 'task_complete' ? 'completed' : 'interrupted';
      break;
    }
    case 'token_count': {
      const inst = instantaneQuotaRollout(p.rate_limits, ts);
      if (inst) acc.quota = plusRecent(acc.quota, inst);
      break;
    }
    case 'item_completed': {
      const item = p.item;
      if (item?.type !== 'SubAgentActivity') break;
      const thread = id(item.agent_thread_id);
      if (!thread || !KINDS.has(item.kind)) break;
      acc.activites.set(thread, { kind: item.kind, path: chemin(item.agent_path), model: modele(item.model), effort: effort(item.reasoning_effort), a });
      limiter(acc.activites);
      break;
    }
    default:
  }
}

export function ajouterLigne(acc, ligne) {
  if (acc.exclu || !ligne || typeof ligne !== 'object') return;
  const t = Date.parse(ligne.timestamp);
  const a = Number.isFinite(t) ? new Date(t).toISOString() : null;
  if (a) {
    if (!acc.debut || t < Date.parse(acc.debut)) acc.debut = a;
    if (!acc.maj || t > Date.parse(acc.maj)) acc.maj = a;
  }
  const p = ligne.payload;
  switch (ligne.type) {
    case 'session_meta':
      if (acc.meta || !p) break;
      if (p.history_base != null || p.thread_source === 'guardian_review' || p.source?.subagent?.other === 'guardian') {
        acc.exclu = true;
        break;
      }
      acc.meta = lireMeta(p);
      break;
    case 'turn_context':
      acc.model = modele(p?.model) ?? acc.model;
      acc.effort = effort(p?.effort) ?? acc.effort;
      break;
    case 'event_msg':
      evenement(p, acc, a, ligne.timestamp);
      break;
    case 'response_item':
      if (p?.type === 'function_call' || p?.type === 'custom_tool_call') appelOutil(p, acc, a);
      else if (p?.type === 'function_call_output' && acc.appelsListe.has(id(p.call_id))) statutsDepuisListe(p.output, acc, a);
      break;
    default:
  }
}

export function resumeAccumulateur(acc) {
  if (acc.exclu || !acc.meta?.thread) return null;
  const m = acc.meta;
  return {
    fournisseur: 'gpt',
    thread: m.thread,
    parent: m.parent,
    depth: m.depth,
    path: m.path,
    nickname: m.nickname,
    model: acc.model,
    effort: acc.effort,
    requestedModel: null,
    requestedEffort: null,
    state: acc.ouverts.size ? 'running' : acc.derniereFin ?? 'unknown',
    tours: acc.tours,
    tools: acc.tools,
    lastTool: acc.lastTool,
    debut: acc.debut,
    tourDebut: acc.ouverts.size ? acc.tourDebut : null,
    maj: acc.maj,
    quota: acc.quota,
    // Vues du parent sur ses enfants, utilisées par arbreCodex.
    demandesSpawn: Object.fromEntries(acc.demandes),
    enfantsListes: Object.fromEntries(acc.statuts),
    activitesEnfants: Object.fromEntries(acc.activites),
  };
}

// Résumé d'un fil depuis le texte d'un rollout. Rend null pour un fil exclu
// (guardian, fork/continuation) ou sans session_meta lisible.
export function lireRollout(texte, { nomFichier } = {}) {
  if (nomFichier && RE_FORK.test(nomFichier)) return null;
  const acc = creerAccumulateur();
  for (const ligne of texte.split(/\r?\n/)) {
    if (!ligne.trim()) continue;
    try { ajouterLigne(acc, JSON.parse(ligne)); } catch { /* ligne partielle ou corrompue */ }
    if (acc.exclu) return null;
  }
  return resumeAccumulateur(acc);
}

// Relie chaque enfant aux demandes (spawn_agent) et activités de son parent.
function relier(fils) {
  const index = new Map(fils.map((f) => [f.thread, f]));
  for (const f of fils) {
    const parent = f.parent ? index.get(f.parent) : null;
    if (!parent) continue;
    const tache = f.path ? f.path.split('/').filter(Boolean).pop() : null;
    const demande = tache ? parent.demandesSpawn?.[tache] : null;
    f.requestedModel ??= demande?.model ?? null;
    f.requestedEffort ??= demande?.effort ?? null;
    const activite = parent.activitesEnfants?.[f.thread];
    f.model ??= activite?.model ?? null;
    f.effort ??= activite?.effort ?? null;
    f.path ??= activite?.path ?? null;
  }
  return fils;
}

// Lecture incrémentale : taille + offset par chemin. Seules les lignes complètes
// (ou une dernière ligne qui se parse déjà) sont consommées.
const cacheParDefaut = new Map();

function lireIncrement(fichier, cache) {
  let st;
  try { st = statSync(fichier); } catch { cache.delete(fichier); return null; }
  let e = cache.get(fichier);
  if (!e || st.size < e.offset) {
    e = { offset: 0, acc: creerAccumulateur() };
    cache.set(fichier, e);
  }
  if (e.acc.exclu || st.size <= e.offset) return e.acc;
  let tampon;
  let fd;
  try {
    fd = openSync(fichier, 'r');
    const brut = Buffer.alloc(st.size - e.offset);
    const lu = readSync(fd, brut, 0, brut.length, e.offset);
    tampon = brut.subarray(0, lu);
  } catch { return e.acc; } finally { if (fd != null) try { closeSync(fd); } catch { /* déjà fermé */ } }
  const fin = tampon.lastIndexOf(0x0a);
  let consomme = fin + 1;
  const traiter = (texte) => {
    for (const ligne of texte.split(/\r?\n/)) {
      if (!ligne.trim()) continue;
      try { ajouterLigne(e.acc, JSON.parse(ligne)); } catch { /* ligne corrompue */ }
    }
  };
  if (fin >= 0) traiter(tampon.subarray(0, fin + 1).toString('utf8'));
  const reste = tampon.subarray(fin + 1);
  if (reste.length) {
    const texte = reste.toString('utf8');
    if (!texte.trim()) consomme += reste.length;
    else {
      try {
        const objet = JSON.parse(texte);
        ajouterLigne(e.acc, objet);
        consomme += reste.length;
      } catch { /* ligne partielle : relue après la prochaine écriture */ }
    }
  }
  e.offset += consomme;
  return e.acc;
}

const numerique = (n) => /^\d+$/.test(n);
const dir = (chemin2) => { try { return readdirSync(chemin2, { withFileTypes: true }); } catch { return []; } };
const jourLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function fichiersCandidats(racine, maintenant, limite, profondeurJours) {
  const hier = new Date(maintenant.getFullYear(), maintenant.getMonth(), maintenant.getDate() - 1);
  const recents = new Set([jourLocal(maintenant), jourLocal(hier)]);
  const plusAncien = new Date(maintenant.getFullYear(), maintenant.getMonth(), maintenant.getDate() - profondeurJours);
  const sortie = [];
  for (const an of dir(racine)) {
    if (!an.isDirectory() || !numerique(an.name)) continue;
    for (const mois of dir(join(racine, an.name))) {
      if (!mois.isDirectory() || !numerique(mois.name)) continue;
      for (const jour of dir(join(racine, an.name, mois.name))) {
        if (!jour.isDirectory() || !numerique(jour.name)) continue;
        const cle = `${an.name}-${mois.name.padStart(2, '0')}-${jour.name.padStart(2, '0')}`;
        const date = new Date(Number(an.name), Number(mois.name) - 1, Number(jour.name));
        const recent = recents.has(cle);
        if (!recent && date < plusAncien) continue;
        const dossier = join(racine, an.name, mois.name, jour.name);
        for (const f of dir(dossier)) {
          if (!f.isFile() || !f.name.startsWith('rollout-') || !f.name.endsWith('.jsonl') || RE_FORK.test(f.name)) continue;
          const fichier = join(dossier, f.name);
          if (!recent) {
            let mtime;
            try { mtime = statSync(fichier).mtimeMs; } catch { continue; }
            if (mtime < limite) continue;
          }
          sortie.push(fichier);
        }
      }
    }
  }
  return sortie;
}

function racineDans(index, f) {
  let courant = f;
  const vus = new Set();
  while (courant.parent && index.has(courant.parent) && !vus.has(courant.thread)) {
    vus.add(courant.thread);
    courant = index.get(courant.parent);
  }
  return courant;
}

// Fils récents sous `racine`, quota le plus récent tous fils confondus. Un fil est
// gardé si son dernier événement date de moins de `depuisHeures`, ainsi que tout
// l'arbre auquel il appartient. `profondeurJours` borne les anciens dossiers de date
// examinés (leurs fichiers ne sont lus que si leur mtime est récent).
export function lireFilsCodex({ racine = join(homedir(), '.codex', 'sessions'), maintenant = new Date(), depuisHeures = 12, profondeurJours = 14, cache = cacheParDefaut } = {}) {
  const limite = maintenant.getTime() - depuisHeures * 3600000;
  const lus = [];
  const presents = new Set();
  for (const fichier of fichiersCandidats(racine, maintenant, limite, profondeurJours)) {
    presents.add(fichier);
    const resume = resumeAccumulateur(lireIncrement(fichier, cache) ?? creerAccumulateur());
    if (resume) lus.push(resume);
  }
  relier(lus);
  const index = new Map(lus.map((f) => [f.thread, f]));
  const racinesGardees = new Set();
  for (const f of lus) if (f.maj && Date.parse(f.maj) >= limite) racinesGardees.add(racineDans(index, f).thread);
  const fils = lus.filter((f) => racinesGardees.has(racineDans(index, f).thread));
  let quota = null;
  for (const f of fils) quota = plusRecent(quota, f.quota);
  return { fils, quota };
}

// Remonte au fil racine (parent_thread_id jusqu'au bout) depuis CODEX_THREAD_ID.
// Si un ancêtre est absent de la liste, rend le plus haut fil connu.
export function filRacine(fils, threadId) {
  const index = new Map(fils.map((f) => [f.thread, f]));
  const depart = index.get(threadId);
  return depart ? racineDans(index, depart) : null;
}

// La racine et tous ses descendants, en parcours en profondeur, avec profondeur
// recalculée. L'état « failed » d'un enfant vient du dernier list_agents de son
// parent, s'il est postérieur à la dernière activité de l'enfant.
export function arbreCodex(fils, threadRacine) {
  const copies = relier(fils.map((f) => ({ ...f })));
  const index = new Map(copies.map((f) => [f.thread, f]));
  const enfants = new Map();
  for (const f of copies) {
    if (!f.parent) continue;
    if (!enfants.has(f.parent)) enfants.set(f.parent, []);
    enfants.get(f.parent).push(f);
  }
  const racine = index.get(threadRacine);
  if (!racine) return [];
  const sortie = [];
  const vus = new Set();
  const visiter = (f, profondeur, parent) => {
    if (vus.has(f.thread)) return;
    vus.add(f.thread);
    const statut = parent && f.path ? parent.enfantsListes?.[f.path] : null;
    if (statut?.etat === 'failed' && Date.parse(statut.a) > Date.parse(f.maj ?? 0)) f.state = 'failed';
    f.depth = profondeur;
    sortie.push(f);
    const suite = (enfants.get(f.thread) ?? []).sort((x, y) => String(x.debut).localeCompare(String(y.debut)));
    for (const enfant of suite) visiter(enfant, profondeur + 1, f);
  };
  visiter(racine, 0, null);
  return sortie;
}
