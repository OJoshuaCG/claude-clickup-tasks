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
import { statePath, projectStateFile, notAProject, worktreeRoot, mainCheckoutOf } from './paths.mjs';
import { MODES, stateKeyFor, resolveProject, isActive } from './config.mjs';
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
  forgetWorktreeCopy: 'borrar-copia-de-worktree',
  keep: 'conservar',
});

export const GC_REASONS = Object.freeze({
  folderGone: 'la carpeta ya no existe',
  inactive: 'sin actividad',
  misfiled: 'guardado bajo la carpeta del worktree, donde el candado no lo lee',
  protectedByUser: 'protegido con --keep',
  unreadableDate: 'sin fecha legible: no se puede saber si está abandonado, revisalo a mano',
  notAProject: 'no es un proyecto',
  decidedElsewhere: 'el repo ya está decidido en otra entrada, que es la que vale',
  worktreeCopy: 'copia del destino de su repo hecha con adopt desde un worktree',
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

  // Primero las entradas del registro, porque cambian a qué proyecto pertenece cada carpeta: un
  // reclamo guardado bajo un worktree cuya entrada se borra pasa a pertenecer al repo.
  const accionesDeRegistro = planEntradasDeRegistro(config);
  const sinBorradas = { ...config, projects: { ...(config.projects ?? {}) } };
  for (const accion of accionesDeRegistro) delete sinBorradas.projects[accion.projectKey];

  const acciones = [];
  for (const archivo of listStateFiles()) {
    const proyecto = proyectoDelArchivo(archivo);
    if (!proyecto) continue;
    const estado = readState(proyecto);
    const proyectoExiste = carpetaExiste(proyecto);
    // Sin carpeta no hay remote que leer: no se puede saber a qué proyecto pertenecía.
    const claveCorrecta = proyectoExiste ? stateKeyFor(sinBorradas, proyecto) : proyecto;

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

  return [...acciones, ...accionesDeRegistro];
}

/**
 * Entradas del registro que sobran.
 *
 * Altas pendientes: carpetas que se vieron una vez y nunca se decidieron. Sobran si la carpeta
 * ya no existe, si no es un proyecto (caché de plugins, temporales de Claude Code), o si el
 * mismo repo ya está decidido en otra entrada — el pendiente de un workspace de Orca cuyo repo
 * se configuró después.
 *
 * Copias de worktree: un `adopt` hecho desde un workspace de Orca copiaba el destino del repo a
 * la carpeta del workspace. Desde que los worktrees heredan la decisión de su repo, la copia no
 * aporta nada y le falta lo que el repo sí tiene (idioma, público). Solo se borra si es un
 * worktree de un repo que sigue activo con la misma lista y el mismo remote: cualquier otra
 * decisión es del usuario.
 */
function planEntradasDeRegistro(config) {
  const acciones = [];
  const proyectos = config.projects ?? {};
  for (const [clave, entrada] of Object.entries(proyectos)) {
    if (entrada?.mode === MODES.PENDING) {
      let motivo = null;
      if (!carpetaExiste(clave)) motivo = GC_REASONS.folderGone;
      else {
        const porQueNo = notAProject(clave);
        if (porQueNo) motivo = `${GC_REASONS.notAProject}: ${porQueNo}`;
        else {
          const resuelto = resolveProject(config, clave);
          if (resuelto.matchedKey !== clave && resuelto.status !== 'pending' && resuelto.status !== 'unknown') {
            motivo = `${GC_REASONS.decidedElsewhere} (${resuelto.matchedKey})`;
          }
        }
      }
      if (motivo) acciones.push({ action: GC_ACTIONS.forgetPending, projectKey: clave, reason: motivo });
      continue;
    }

    if (esCopiaDeWorktree(clave, entrada, proyectos)) {
      acciones.push({
        action: GC_ACTIONS.forgetWorktreeCopy,
        projectKey: clave,
        reason: `${GC_REASONS.worktreeCopy} (${entrada.adopted_from})`,
      });
    }
  }
  return acciones;
}

function esCopiaDeWorktree(clave, entrada, proyectos) {
  if (!isActive(entrada) || !entrada.adopted_from) return false;
  // `adopt` no copia rol ni contraparte: si la entrada los tiene, alguien la personalizó después
  // y ya es una decisión del usuario, no una copia.
  const personalizadaDespues = entrada.role !== undefined || Boolean(entrada.counterpart);
  if (personalizadaDespues) return false;
  const mismoDestino = (otra) =>
    isActive(otra) &&
    otra.list_id === entrada.list_id &&
    Boolean(otra.git_remote) &&
    otra.git_remote === entrada.git_remote;

  // Con la carpeta viva tiene que ser un worktree de un repo configurado con la misma lista. No
  // importa de quién copió: medido el 17 dic 2026, los workspaces de Orca se adoptaban en cadena
  // (cada uno del anterior), y solo el primero copiaba directo del repo.
  if (carpetaExiste(clave)) {
    const principal = mainCheckoutOf(clave);
    return Boolean(principal) && mismoDestino(proyectos[principal]);
  }
  // Sin carpeta (Orca borra el workspace al cerrarlo) alcanza con que copie a un proyecto del
  // mismo remote y la misma lista, siempre que la carpeta que la contenía exista: si tampoco está,
  // puede ser un disco desmontado, no un workspace cerrado.
  if (!carpetaExiste(path.dirname(clave))) return false;
  return mismoDestino(proyectos[entrada.adopted_from]);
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
    } else if (accion.action === GC_ACTIONS.forgetPending || accion.action === GC_ACTIONS.forgetWorktreeCopy) {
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
