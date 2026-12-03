// Serveur MCP minimal (stdio, JSON-RPC 2.0 ligne à ligne), sans dépendance.
// Sert les outils et ressources décrits par l'appelant ; utilisé par
// hydrogene-mcp.mjs et par les tests.
import { createInterface } from 'node:readline';

export const VERSIONS_PROTOCOLE = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export function creerServeur({ nom, version, instructions, outils = [], ressources = [] }) {
  const parNom = new Map(outils.map((o) => [o.name, o]));
  const parUri = new Map(ressources.map((r) => [r.uri, r]));

  async function traiter(msg) {
    const { id, method, params } = msg ?? {};
    if (method === 'initialize') {
      const demande = params?.protocolVersion;
      return {
        protocolVersion: VERSIONS_PROTOCOLE.includes(demande) ? demande : VERSIONS_PROTOCOLE[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: nom, version },
        ...(instructions ? { instructions } : {}),
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') {
      return { tools: outils.map(({ executer, ...description }) => description) };
    }
    if (method === 'tools/call') {
      const outil = parNom.get(params?.name);
      if (!outil) throw Object.assign(new Error(`Outil inconnu : ${params?.name}`), { code: -32602 });
      try {
        return await outil.executer(params.arguments ?? {}, params._meta ?? {});
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: `Erreur Hydrogène (${e.code ?? e.name ?? 'inconnue'}).` }] };
      }
    }
    if (method === 'resources/list') {
      return { resources: ressources.map(({ lire, ...description }) => description) };
    }
    if (method === 'resources/templates/list') return { resourceTemplates: [] };
    if (method === 'resources/read') {
      const r = parUri.get(params?.uri);
      if (!r) throw Object.assign(new Error(`Ressource inconnue : ${params?.uri}`), { code: -32002 });
      try {
        return { contents: [await r.lire()] };
      } catch (e) {
        throw Object.assign(new Error(`Ressource illisible (${e.code ?? e.name}).`), { code: -32603 });
      }
    }
    if (id === undefined) return undefined; // notification
    throw Object.assign(new Error(`Méthode non prise en charge : ${method}`), { code: -32601 });
  }

  // Une réponse par requête ; les notifications ne reçoivent rien.
  async function repondre(ligne) {
    let msg;
    try { msg = JSON.parse(ligne); } catch {
      return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide' } };
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Requête invalide' } };
    }
    try {
      const result = await traiter(msg);
      if (msg.id === undefined || msg.id === null) return null;
      return { jsonrpc: '2.0', id: msg.id, result };
    } catch (e) {
      if (msg.id === undefined || msg.id === null) return null;
      return { jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32603, message: e.message } };
    }
  }

  function ecouter(entree = process.stdin, sortie = process.stdout) {
    const lignes = createInterface({ input: entree, crlfDelay: Infinity });
    lignes.on('line', (ligne) => {
      if (!ligne.trim()) return;
      repondre(ligne)
        .then((reponse) => { if (reponse) sortie.write(`${JSON.stringify(reponse)}\n`); })
        .catch(() => {});
    });
    return new Promise((resolve) => lignes.on('close', resolve));
  }

  return { repondre, ecouter };
}
