// Lectura del registro de entregas de claude-github-prs.
//
// Es el ÚNICO punto de contacto entre las dos herramientas, y es de solo lectura: este módulo
// nunca escribe el archivo. Marcar una tarea como procesada lo hace el modelo con
// `prs ledger ack`, que es dueño del archivo y lo escribe con bloqueo. Si claude-github-prs no
// está instalado, el archivo no existe y todo esto devuelve `null` sin hacer ruido.
//
// Contrato: ~/.claude/github-prs/prs/<owner>__<repo>.json — ver el README de claude-github-prs.

import fs from 'node:fs';
import path from 'node:path';
import { claudeHome, forwardSlash } from './paths.mjs';

const PROVIDER = 'clickup';
const PREFIX = 'CU-';

export function prsHome() {
  return path.join(claudeHome(), 'github-prs');
}

/** `owner/repo` de un remote ya normalizado (`github.com/owner/repo`). Otro host → null. */
export function repoFromRemote(normalised) {
  const m = String(normalised ?? '').match(/^github\.com\/([^/]+)\/([^/]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * El archivo del registro para `owner/repo`. La comparación ignora mayúsculas: el remote que
 * guarda esta herramienta está normalizado en minúsculas y el de claude-github-prs no.
 */
function ledgerFileFor(repo) {
  const dir = path.join(prsHome(), 'prs');
  const want = `${repo.replace(/[^A-Za-z0-9_.-]+/g, '__')}.json`.toLowerCase();
  try {
    const hit = fs.readdirSync(dir).find((f) => f.toLowerCase() === want);
    return hit ? path.join(dir, hit) : null;
  } catch {
    return null;
  }
}

/**
 * Tareas de ClickUp con algo pendiente: las que esta herramienta todavía no procesó en el estado
 * ACTUAL de su entrega. Un aviso dado con el PR abierto no tapa el de cuando se mezcla.
 * Devuelve `null` si no hay registro o no hay nada pendiente.
 */
export function pendingDeliveries(remote) {
  const repo = repoFromRemote(remote);
  if (!repo) return null;
  const file = ledgerFileFor(repo);
  if (!file) return null;
  let ledger;
  try {
    ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!ledger || !Array.isArray(ledger.deliveries)) return null;
  let count = 0;
  let deliveries = 0;
  for (const d of ledger.deliveries) {
    const seen = d?.consumed?.[PROVIDER]?.seen ?? {};
    const tasks = (d?.tasks ?? []).filter((t) => String(t?.ref).startsWith(PREFIX) && seen[t.ref] !== d.status);
    if (tasks.length) {
      count += tasks.length;
      deliveries++;
    }
  }
  if (count === 0) return null;
  return {
    repo: ledger.repo || repo,
    count,
    deliveries,
    prsCli: `node "${forwardSlash(path.join(prsHome(), 'src', 'cli.mjs'))}"`,
  };
}
