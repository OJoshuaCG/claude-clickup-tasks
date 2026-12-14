// Limpieza del estado: reclamos que nadie va a soltar y altas pendientes que ya no apuntan a nada.
//
// POR QUÉ EXISTE. La retro del 12 dic 2026 encontró reclamos de worktrees ya borrados (Orca borra
// la carpeta al cerrar el workspace) y reclamos guardados bajo la carpeta del worktree, donde el
// candado nunca los busca. Nadie los iba a soltar a mano: el agente que los hizo ya no existe.
//
// Dos pasos separados a propósito: `planGc` solo LEE y arma la lista; `applyGc` la ejecuta. Así el
// comando puede mostrar exactamente lo que va a cambiar (`--dry-run`) antes de tocar nada.

import fs from 'node:fs';
import path from 'node:path';
import { statePath, projectStateFile, notAProject, worktreeRoot } from './paths.mjs';
import { MODES, stateKeyFor } from './config.mjs';
import {
  listStateFiles,
  readState,
  activeClaims,
  claimStale,
  claimActivityAt,
  removeClaim,
  adoptClaim,
  clearSyncFailed,
  clearTimer,
  timerStatus,
} from './state.mjs';

/** Días sin actividad desde los que un reclamo se da por abandonado. */
export const DEFAULT_GC_DAYS = 3;
/** Menos de un día ya no es "abandonado": es alguien que paró a almorzar. */
export const MIN_GC_DAYS = 1;
const HOURS_PER_DAY = 24;

/** Registro de lo que `gc` cambió, una línea JSON por acción. El `_` lo saca de `listStateFiles`. */
export const GC_LOG_FILE = '_gc-log.jsonl';

export const GC_ACTIONS = Object.freeze({
  release: 'soltar',
  move: 'mover',
  forgetPending: 'borrar-alta-pendiente',
  keep: 'conservar',
});

export const GC_REASONS = Object.freeze({
  folderGone: 'la carpeta ya no existe',
  inactive: 'sin actividad',
  misfiled: 'guardado bajo la carpeta del worktree, donde el candado no lo lee',
  protectedByUser: 'protegido con --keep',
  unreadableDate: 'sin fecha legible: no se puede saber si está abandonado, revisalo a mano',
  notAProject: 'no es un proyecto',
});

function carpetaExiste(carpeta) {
  try {
    return Boolean(carpeta) && fs.existsSync(String(carpeta));
  } catch {
    return false;
  }
}

/** El proyecto al que pertenece un archivo de estado, leído del propio archivo. */
function proyectoDelArchivo(archivo) {
  try {
    const crudo = JSON.parse(fs.readFileSync(archivo, 'utf8'));
    const proyecto = crudo?.project ? String(crudo.project) : null;
    // Si el nombre del archivo no sale de ese proyecto, `readState(proyecto)` leería OTRO archivo.
    // Antes que limpiar lo que no corresponde, se saltea.
    if (!proyecto || projectStateFile(proyecto) !== archivo) return null;
    return proyecto;
  } catch {
    return null;
  }
}

/**
 * Lo que `gc` haría, sin tocar nada. Cada acción dice qué, dónde y por qué.
 *
 * Un reclamo se suelta si su carpeta ya no existe o si lleva `days` días sin actividad (reclamo,
 * retoma o mutación en ClickUp: ver `claimActivityAt`). Uno vivo guardado bajo la carpeta de un
 * worktree se mueve al archivo del proyecto registrado. Las tareas de `keep` no se tocan nunca.
 */
export function planGc(config, { days = DEFAULT_GC_DAYS, keep = [] } = {}) {
  const diasValidos = Number.isFinite(days) && days > 0 ? days : DEFAULT_GC_DAYS;
  const horasLimite = diasValidos * HOURS_PER_DAY;
  const protegidas = new Set(keep.map((id) => String(id)));
  const acciones = [];

  for (const archivo of listStateFiles()) {
    const proyecto = proyectoDelArchivo(archivo);
    if (!proyecto) continue;
    const estado = readState(proyecto);
    const proyectoExiste = carpetaExiste(proyecto);
    // Sin carpeta no hay remote que leer: no se puede saber a qué proyecto pertenecía.
    const claveCorrecta = proyectoExiste ? stateKeyFor(config, proyecto) : proyecto;

    for (const reclamo of activeClaims(estado)) {
      const base = { stateKey: proyecto, taskId: reclamo.task_id, title: reclamo.title ?? null };
      const carpetaDelReclamo = reclamo.worktree || proyecto;

      if (protegidas.has(reclamo.task_id)) {
        acciones.push({ ...base, action: GC_ACTIONS.keep, reason: GC_REASONS.protectedByUser });
      } else if (!carpetaExiste(carpetaDelReclamo)) {
        acciones.push({
          ...base,
          action: GC_ACTIONS.release,
          reason: GC_REASONS.folderGone,
          detail: carpetaDelReclamo,
        });
      } else if (!claimActivityAt(estado, reclamo)) {
        // `claimStale` da por vencido lo que no tiene fecha (para no trabar una tarea por un
        // timestamp roto), pero eso no prueba abandono: soltarlo con "N días" sería mentir.
        acciones.push({ ...base, action: GC_ACTIONS.keep, reason: GC_REASONS.unreadableDate });
      } else if (claimStale(estado, reclamo, horasLimite)) {
        acciones.push({
          ...base,
          action: GC_ACTIONS.release,
          reason: `${GC_REASONS.inactive} desde hace ${diasValidos} día(s) o más`,
          detail: claimActivityAt(estado, reclamo),
        });
      } else if (claveCorrecta !== proyecto) {
        acciones.push({
          ...base,
          action: GC_ACTIONS.move,
          reason: GC_REASONS.misfiled,
          detail: claveCorrecta,
          claim: reclamo,
          writes: (estado.mcp?.writes ?? []).filter((w) => w?.task_id === reclamo.task_id),
        });
      }
    }
  }

  // Altas pendientes: carpetas que se vieron una vez y nunca se decidieron. Si la carpeta ya no
  // existe, o no es un proyecto (caché de plugins, temporales de Claude Code), la entrada solo
  // ensucia `project list`. Las decididas (tasks, umbrella, excluded) no se tocan: son del usuario.
  for (const [clave, entrada] of Object.entries(config.projects ?? {})) {
    if (entrada?.mode !== MODES.PENDING) continue;
    let motivo = null;
    if (!carpetaExiste(clave)) motivo = GC_REASONS.folderGone;
    else {
      const porQueNo = notAProject(clave);
      if (porQueNo) motivo = `${GC_REASONS.notAProject}: ${porQueNo}`;
    }
    if (motivo) acciones.push({ action: GC_ACTIONS.forgetPending, projectKey: clave, reason: motivo });
  }

  return acciones;
}

/**
 * Ejecutar el plan. Cambia `config` en memoria (quien llama la guarda) y escribe el log.
 * Devuelve las acciones con `done` en cada una: un movimiento puede no hacerse si el destino ya
 * tenía esa tarea, y eso se informa en vez de pisar el reclamo que el candado viene leyendo.
 */
export function applyGc(config, acciones, { now = new Date() } = {}) {
  const hechas = [];
  for (const accion of acciones) {
    let hecha = false;
    if (accion.action === GC_ACTIONS.release) {
      hecha = Boolean(removeClaim(accion.stateKey, accion.taskId));
      // Lo mismo que hace `release`: la deuda y el cronómetro parado de esa tarea se van con ella.
      // Sin esto el candado seguiría bloqueando por una tarea que ya nadie tiene.
      if (hecha) {
        clearSyncFailed(accion.stateKey, accion.taskId);
        const reloj = timerStatus(readState(accion.stateKey));
        if (!reloj.running && reloj.taskId === accion.taskId) clearTimer(accion.stateKey);
      }
    } else if (accion.action === GC_ACTIONS.move) {
      // La carpeta de origen pasa a ser la del reclamo: es la segunda señal de dueño que usa
      // `claimIsMine`, y sin ella la sesión del worktree dejaría de reconocer su propio reclamo.
      const carpetaDeOrigen = accion.claim.worktree || worktreeRoot(accion.stateKey) || accion.stateKey;
      hecha = adoptClaim(accion.detail, { ...accion.claim, worktree: carpetaDeOrigen }, accion.writes ?? []);
      if (hecha) removeClaim(accion.stateKey, accion.taskId);
    } else if (accion.action === GC_ACTIONS.forgetPending) {
      hecha = Boolean(config.projects?.[accion.projectKey]);
      if (hecha) delete config.projects[accion.projectKey];
    }
    hechas.push({ ...accion, done: hecha });
  }

  const registrables = hechas.filter((a) => a.action !== GC_ACTIONS.keep);
  if (registrables.length) {
    fs.mkdirSync(statePath(), { recursive: true });
    const lineas = registrables.map((a) => {
      const { claim, writes, ...resumen } = a;
      return JSON.stringify({ at: now.toISOString(), ...resumen });
    });
    fs.appendFileSync(path.join(statePath(), GC_LOG_FILE), `${lineas.join('\n')}\n`, 'utf8');
  }
  return hechas;
}
