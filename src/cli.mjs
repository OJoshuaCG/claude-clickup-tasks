#!/usr/bin/env node
//
// clickup-flow — runtime CLI and hook entry point.
//
// Two kinds of subcommand live here:
//
//   * HOOKS (`session-start`, `prompt-hook`, `guard`) — run by the Claude Code harness, not by
//     the model. That is the whole point: an instruction can be forgotten or diluted when a long
//     context gets compacted; a hook cannot.
//   * WRITE-BACK COMMANDS (`claim`, `release`, `identity set`, `project set`, …) — run by the
//     model or the user to record decisions.
//
// THE GOLDEN RULE FOR HOOKS: they never crash and they never block for the wrong reason. This
// tool installs GLOBALLY, so its hooks fire in every repository on the machine — including the
// ones that have nothing to do with ClickUp. A hook that throws, or a lock that engages in an
// unconfigured project, would turn a task-tracking convenience into something that breaks
// unrelated work. Hence: fail OPEN when unconfigured, fail CLOSED only when the user explicitly
// configured this project and asked for the lock.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  canonicalProjectKey,
  configPath,
  toolHome,
  statePath,
  projectRelative,
  cliInvocation,
  notAProject,
  worktreeRoot,
  mainCheckoutOf,
} from './lib/paths.mjs';
import { detectBashWrites } from './lib/bash-writes.mjs';
import { planGc, applyGc, DEFAULT_GC_DAYS, MIN_GC_DAYS, GC_ACTIONS, GC_LOG_FILE } from './lib/gc.mjs';
import {
  questionChannel,
  assignedTaskId,
  ASK_IN_TEXT,
  HOST_ENV,
  PLAUSIBLE_TASK_ID,
} from './lib/host.mjs';

// How to invoke this CLI in messages a person or the model will copy. `clickup-flow` alone is
// not on PATH, so naming it in a message sends people to a command that does not exist.
const CLI_SHOW = cliInvocation();
import {
  MODES,
  ROLES,
  roleBehaviour,
  formatListPath,
  OVERRIDABLE,
  AUDIENCES,
  isLanguageCode,
  STATUS_ROLES,
  loadConfig,
  saveConfig,
  upsertProject,
  identityReady,
  timeTrackingReady,
  isActive,
  undecidedWritingStyle,
  markPending,
  decisionKeyFor,
  rememberGitEmail,
  gitEmail,
  resolveProject,
  stateKeyFor,
  normaliseRemote,
  effectiveDefaults,
  suggestFromOrg,
  DEFAULT_EXEMPTION_HOURS,
  MAX_EXEMPTION_HOURS,
} from './lib/config.mjs';
import {
  readState,
  addClaim,
  removeClaim,
  recordTaskName,
  claimNameMismatch,
  clearAllClaims,
  activeClaims,
  findClaim,
  claimVerified,
  claimStale,
  claimIsMine,
  claimActivityAt,
  setExemption,
  clearExemption,
  bindExemption,
  clampExemptionHours,
  dropState,
  listStateFiles,
  recordMcpWrite,
  markClaimWork,
  markEvidenceSeen,
  evidenceHealth,
  recordTimerEvent,
  markTimerSeen,
  timerHealth,
  timerStatus,
  clearTimer,
  hasMcpEvidence,
  setSyncFailed,
  clearSyncFailed,
  bumpStopBlocks,
  resetStopBlocks,
} from './lib/state.mjs';
import {
  buildContext,
  renderContext,
  shortSummary,
  restante,
  duracionHoras,
} from './lib/protocol.mjs';
import { readSettings, inspectInstalled, HOOK_COUNT, MCP_TIME_TOOLS } from './lib/settings.mjs';
import { scanProject, importUsers } from './lib/migrate.mjs';

// ---------------------------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------------------------

/** Minimal `--flag value` / `--flag=value` / `--bool` parser. Positionals kept in `_`. */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      out._.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf('=');
    if (eq !== -1) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[body] = true;
    } else {
      out[body] = next;
      i++;
    }
  }
  return out;
}

function truthy(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'si', 'sí', 'yes', 'y', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(s)) return false;
  return fallback;
}

// ---------------------------------------------------------------------------------------------
// Hook plumbing
// ---------------------------------------------------------------------------------------------

/**
 * Read the hook payload from stdin.
 *
 * The harness sends JSON (`cwd`, `tool_name`, `tool_input`, …). We take `cwd` from there because
 * it is the directory the SESSION is in, which is what we want to match against the project
 * registry — `process.cwd()` of the hook process is not guaranteed to be that.
 *
 * Bounded by a timeout: if stdin never closes we must still exit, or we would hang the turn.
 */
async function readHookInput(timeoutMs = 2000) {
  if (process.stdin.isTTY) return {};
  return new Promise((resolve) => {
    let raw = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) finish(); // defensive: never buffer unbounded
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      finish();
    });
  });
}

/**
 * La sesión en la que estamos, por las dos vías que existen.
 *
 * DOS FUENTES, y ninguna hubo que inventarla:
 *
 *   `payload.session_id`         — el harness se lo pasa a TODOS los hooks por stdin. El código
 *                                  ya lo venía usando en `bumpStopBlocks` y en la llave de
 *                                  "omitir" del guard.
 *   `CLAUDE_CODE_SESSION_ID`     — variable de entorno del Bash donde corren los comandos del
 *                                  CLI. Es un id de primera clase: le corresponde un transcript
 *                                  en `~/.claude/projects/<proyecto>/<id>.jsonl`.
 *
 * `null` cuando no hay ninguna, que es un estado legítimo (harness viejo, ejecución a mano desde
 * una terminal común) y NO se trata como error. Quien compara decide qué hacer con eso — ver la
 * degradación en escalera de `exemptionStatus`.
 */
function sessionIdFrom(payload) {
  const delHook = String(payload?.session_id ?? '').trim();
  if (delHook) return delHook;
  const delEntorno = String(process.env.CLAUDE_CODE_SESSION_ID ?? '').trim();
  return delEntorno || null;
}

/** Best available project directory, in order of trustworthiness. */
function hookCwd(payload) {
  return canonicalProjectKey(
    payload?.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd() || '',
  );
}

// ---------------------------------------------------------------------------------------------
// Hook: SessionStart
// ---------------------------------------------------------------------------------------------

async function cmdSessionStart() {
  const payload = await readHookInput();
  const cwd = hookCwd(payload);
  const { config, ok } = loadConfig();

  if (!ok) {
    // A corrupt config is worth saying once per session, but it must not read as a task rule.
    say(
      '[clickup-flow] La configuración global no se pudo leer (JSON inválido en ' +
        `${configPath()}). El protocolo de tareas queda DESACTIVADO en esta sesión; ` +
        'corré `' + CLI_SHOW + ' doctor` para verlo.',
    );
    return 0;
  }

  const ctx = buildContext(config, cwd, sessionIdFrom(payload));

  // Silence is the correct output for a project the user excluded. Anything else re-litigates a
  // decision they already made, every single session.
  if (ctx.excluded) return 0;

  // Ídem para una carpeta que no puede ser un proyecto: ni aviso ni pregunta pendiente.
  if ((ctx.status === 'unknown' || ctx.status === 'pending') && notAProject(cwd)) return 0;

  if (ctx.pending) {
    const sug = ctx.orgSuggestions;
    say(
      // Antes decía "el protocolo NO aplica y se puede trabajar normalmente". Es la misma frase
      // que el aviso de proyecto sin configurar tuvo que sacar (ver abajo): el modelo la
      // parafraseaba, no preguntaba, y la primera escritura lo frenaba sin aviso.
      '[clickup-flow] Este proyecto tiene una decisión PENDIENTE: se vio antes pero nadie dijo ' +
        'todavía si acá se generan tareas de ClickUp, y la PRIMERA escritura de código va a ' +
        'quedar frenada hasta que haya respuesta. Preguntale al usuario ahora y ejecutá su ' +
        `respuesta: \`/clickup-setup\` (sí), \`${ctx.cli} project exclude\` (no)` +
        (sug.length ? `, \`${ctx.cli} project adopt --like "${sug[0].key}"\` (mismo destino que ${sug[0].key})` : '') +
        `, o \`${ctx.cli} project skip\` (ahora no). Leer, investigar y responder no requieren ` +
        `nada. No inventes coordenadas por tu cuenta. ${ESCALAR_SIN_PERSONA}` +
        (questionChannel() === 'texto' ? ` ${ASK_IN_TEXT}` : ''),
    );
    return 0;
  }

  if (!ctx.registered) {
    // EL ORDEN DE ESTAS FRASES IMPORTA, y se cambió por un caso observado.
    //
    // La versión anterior abría con "el protocolo NO aplica y se puede trabajar normalmente". El
    // modelo parafraseaba justo esa oración —"el candado está abierto y sigo directo"— y tiraba
    // la mitad que pedía ofrecer el setup. O sea: el mensaje inducía la omisión que venía a
    // evitar, y encima dejaba al usuario sin saber que en la primera escritura se iba a frenar.
    //
    // Ahora abre por lo que está POR PASAR. Lo permisivo va después, acotado.
    say(
      '[clickup-flow] Falta decidir si este proyecto lleva seguimiento en ClickUp, y la ' +
        'herramienta va a preguntarlo en la PRIMERA escritura de código acá. Podés adelantarte: ' +
        'preguntale al usuario si el trabajo de este proyecto debería quedar registrado como ' +
        'tareas, y ejecutá su respuesta — `/clickup-setup` si dice que sí, ' +
        `\`${ctx.cli} project exclude\` si dice que no. Hasta que haya un sí o un no registrado, ` +
        'leer, investigar y responder no requieren nada, pero no inventes coordenadas ni crees ' +
        `tareas por tu cuenta. ${ESCALAR_SIN_PERSONA}` +
        (questionChannel() === 'texto' ? ` ${ASK_IN_TEXT}` : ''),
    );
    return 0;
  }

  const lines = [`[clickup-flow] Protocolo de tareas ACTIVO — ${shortSummary(ctx)}.`];

  const asignada = assignedTaskId();
  if (asignada) {
    lines.push(
      `TAREA ASIGNADA POR EL ENTORNO (${HOST_ENV.assignedTask}): ${asignada}. Se reclama sola en la ` +
        'primera escritura; igual dejá en ClickUp el comentario START, el avance y el cierre.',
    );
  }
  if (questionChannel() === 'texto') {
    lines.push(
      ASK_IN_TEXT,
    );
  }

  const estiloSinDecidir = avisoEstiloSinDecidir(ctx.project, ctx.defaults, ctx.cli);
  if (estiloSinDecidir) lines.push(estiloSinDecidir);

  if (!ctx.identityReady) {
    lines.push(
      'FALTA RESOLVER LA IDENTIDAD DE CLICKUP: no asignes tareas hasta hacerlo. Buscá el miembro ' +
        `con clickup_get_workspace_members${ctx.identity.pending_query ? ` (dato del install: "${ctx.identity.pending_query}")` : ''}, ` +
        'confirmalo CON EL USUARIO y guardalo con `' + CLI_SHOW + ' identity set --id <id> --confirmed`.',
    );
  }

  // Un cronómetro olvidado se descubre acá o no se descubre nunca.
  //
  // Es el aviso más valioso de toda la función y por eso va antes que el claim: el reloj que
  // quedó corriendo anoche se ve a la mañana siguiente, al abrir la sesión, y en ningún otro
  // momento. Se dice siempre que haya uno andando, aunque el proyecto ya no registre tiempo —
  // apagar la preferencia no apaga un reloj que ya está corriendo en el tablero.
  if (ctx.timer.running) {
    lines.push(
      `⏱ CRONÓMETRO CORRIENDO sobre ${ctx.timer.taskId ?? 's/id'} desde hace ` +
        `${ctx.timer.hours.toFixed(1)}h (arrancó ${ctx.timer.startedAt}). Si eso NO es trabajo ` +
        'real en curso, paralo ya con `clickup_stop_time_tracking` y decíselo al usuario.',
    );
  }

  // Entregas de claude-github-prs (PRs abiertos o mezclados) que todavía no se reflejaron en
  // ClickUp. Solo aparece si esa herramienta está instalada y dejó algo pendiente.
  const deliveries = ctx.deliveries;
  if (deliveries) {
    lines.push(
      `ENTREGAS DE GITHUB SIN REFLEJAR: ${deliveries.count} tarea(s) en ${deliveries.deliveries} ` +
        `entrega(s) de ${deliveries.repo}. Corré \`${ctx.cli} context\` (sección "Entregas de ` +
        'GitHub") y actualizá cada tarea en ClickUp antes de seguir.',
    );
  }

  if (ctx.orphanClaims.length) {
    // Un reclamo ajeno o viejo NO es "ya estás cubierto". Se anuncia como lo que es.
    lines.push(
      'RECLAMOS HUÉRFANOS (no son de esta sesión o llevan ' +
        `más de ${ctx.defaults.claim_stale_hours}h sin señales; NO te cubren, no los trates como tu tarea): ` +
        ctx.orphanClaims.map((c) => `${c.task_id} — ${c.title ?? 's/título'}`).join(' · ') +
        `. Retomá el tuyo con \`claim --task-id <id>\` o soltá el abandonado con ` +
        '`release --task-id <id> --force`.',
    );
  }
  const enCurso = ctx.liveMine;
  if (enCurso.length === 1) {
    const c = enCurso[0];
    lines.push(
      `TAREA EN CURSO: ${c.task_id} — ${c.title ?? 's/título'}. ` +
        // Este es EL momento en que la divergencia importa: una sesión que arranca y ve un claim
        // cuyo título no reconoce contra el tablero. Sin esta línea, deducir "estado viejo" y
        // soltarlo es un paso razonable — y produce el incidente que esto viene a evitar.
        (claimNameMismatch(c) ? `En ClickUp se llama "${c.clickup_name}". ` : '') +
        `Al terminar, /task fin ${c.task_id}.`,
    );
  } else if (enCurso.length > 1) {
    // Con varias activas, el dato que hay que dar no es cuáles hay: es que hace falta el id.
    // Una sesión que abre viendo dos tareas y no lee esto va a cerrar la que recuerde.
    lines.push(
      `${enCurso.length} TAREAS EN CURSO a la vez (conviven, ninguna bloquea a la otra): ` +
        enCurso.map((c) => `${c.task_id} — ${c.title ?? 's/título'}`).join(' · ') +
        '. Al cerrar o comentar, NOMBRÁ EL ID: /task fin <id>. Sin id no se elige ninguna, ' +
        'a propósito.',
    );
  } else if (ctx.exemption.active) {
    // ESTA LÍNEA DECÍA "Exención vigente (...). Se puede escribir sin tarea." y esa redacción
    // participó de un incidente real: una sesión la leyó como luz verde y escribió un breaking
    // change en 43 archivos bajo una exención que hablaba de commitear trabajo ya cerrado.
    //
    // El defecto es de orden. La conclusión ("se puede escribir sin tarea") venía en la misma
    // respiración que el motivo, incondicional, y nada empujaba a comparar una cosa con la otra.
    // Ahora el motivo va primero y la conclusión es una CONDICIÓN, no un permiso.
    lines.push(
      `HAY UNA EXENCIÓN DECLARADA PARA ESTO: "${ctx.exemption.reason}" (le quedan ` +
        `${restante(ctx.exemption)}). Si lo que te van a pedir NO es eso, la exención no lo ` +
        'cubre: reclamá tarea.',
    );
  } else if (ctx.exemption.foreign && !ctx.exemption.expired) {
    lines.push(
      `Hay una exención vigente, pero la usó OTRA sesión: "${ctx.exemption.reason}". No se ` +
        `hereda. Si tu trabajo es ESO mismo, re-declarala con \`${ctx.cli} exempt --reason ` +
        '"<motivo actual>"`; si es otra cosa, reclamá tarea.',
    );
  } else {
    lines.push(
      'Ninguna tarea reclamada. Antes de implementar, arreglar o refactorizar algo, corré ' +
        '`' + CLI_SHOW + ' context` y seguí el protocolo. Responder preguntas o leer código no ' +
        'requiere tarea.',
    );
  }

  say(lines.join(' '));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Hook: UserPromptSubmit
// ---------------------------------------------------------------------------------------------

/**
 * OBSOLETO. Se conserva como salida inmediata, no como funcionalidad.
 *
 * POR QUÉ SE FUE. Este hook spawneaba `node` en CADA prompt de CADA proyecto de la máquina —
 * medido, 0.14 s por turno en un repo NO registrado, donde el resultado estaba garantizado que
 * era `return 0`. Con un proyecto registrado de N, el costo se pagaba N veces y el beneficio se
 * cobraba una. Y cuando el proyecto SÍ estaba registrado, inyectaba ~70 palabras por turno para
 * repetir algo que el modelo ya había leído en `SessionStart`: presupuesto de contexto quemado
 * para decir lo mismo otra vez.
 *
 * Su única razón real era que una sesión larga no se olvidara del protocolo tras una compactación.
 * Eso lo resuelve `SessionStart`, que TIENE un matcher `compact` y vuelve a inyectar el bloque
 * cuando el contexto se compacta — una vez por compactación, no una vez por prompt.
 *
 * La función sobrevive porque un `settings.json` viejo puede seguir invocándola: un comando
 * inexistente sería un error en cada turno hasta que el usuario reinstale.
 */
async function cmdPromptHook() {
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Hook: PreToolUse — the actual lock
// ---------------------------------------------------------------------------------------------

/**
 * Archivos que el candado nunca bloquea: la configuración de Claude Code y del propio flujo.
 *
 * La exención existe para que la herramienta no se bloquee a sí misma — pedir una tarea de
 * ClickUp para poder escribir el CLAUDE.md que configura ClickUp es un círculo.
 *
 * POR QUÉ ESTO SE REESCRIBIÓ. La versión anterior preguntaba `p.includes('/.claude/')` sobre la
 * ruta ABSOLUTA. Claude Code crea sus worktrees en `<repo>/.claude/worktrees/<nombre>/`, así que
 * trabajar en un worktree eximía el proyecto ENTERO: cada archivo de código, no solo la
 * configuración. Un usuario con `worktree.baseRef: head` en sus settings —o sea, alguien que usa
 * worktrees— tenía el candado apagado sin enterarse.
 *
 * Un `includes()` sobre un absoluto no puede distinguir "la config de la herramienta" de "todo el
 * repo, visto desde otro lado". La comparación tiene que ser sobre la ruta RELATIVA al proyecto y
 * ANCLADA al principio, con `worktrees/` excluido explícitamente.
 */
function isTrivialTarget(filePath, baseDir = null) {
  if (!filePath) return false;
  const crudo = String(filePath);
  const absoluto =
    path.isAbsolute(crudo) || /^[A-Za-z]:[\\/]/.test(crudo)
      ? crudo
      : path.resolve(baseDir || process.cwd(), crudo);
  const p = canonicalProjectKey(absoluto);

  const nombre = p.split('/').pop() ?? '';
  if (nombre === 'CLAUDE.md' || nombre === 'claude.md' || nombre === '.gitignore') return true;

  const base = baseDir ? canonicalProjectKey(baseDir) : null;
  const rel = base ? projectRelative(p, base) : null;

  // Fuera del proyecto no hay nada que proteger: el candado cuida el trabajo de ESTE proyecto.
  // Editar el `~/.claude` global, o un archivo de otro repo, no es lo que el tablero registra.
  if (base && rel === null) return true;

  // Sin `baseDir` (llamadas sueltas, tests unitarios) se cae al absoluto, pero con el MISMO
  // anclaje: `/.claude/` sí, `/.claude/worktrees/` no.
  const objetivo = rel ?? p;
  if (/(^|\/)\.claude\/worktrees\//.test(objetivo)) return false;
  return /(^|\/)\.claude(-plugin)?\//.test(objetivo);
}

/**
 * ¿Este uso de herramienta escribe en el disco, y sobre qué?
 *
 * Unifica las herramientas de edición con Bash. Bash entró al matcher porque sin él el candado
 * era decorativo: `cat > archivo <<EOF`, `sed -i`, `tee`, `git apply` y `python -c` pasaban de
 * largo, y el modo `bypassPermissions` le RECOMIENDA al agente justamente esas formas.
 */
function writeIntent(payload, cwd) {
  const tool = payload?.tool_name ?? '';

  if (tool === 'Bash') {
    const d = detectBashWrites(payload?.tool_input?.command);
    if (!d.writes) return { writes: false, tool, trivial: false, targets: [], reasons: [] };
    // Un destino que no se puede nombrar (`git apply`, un script embebido) NUNCA es trivial:
    // si no sé qué archivo toca, no puedo afirmar que sea inofensivo.
    const trivial =
      !d.unknownTarget && d.targets.length > 0 && d.targets.every((t) => isTrivialTarget(t, cwd));
    return { writes: true, tool, trivial, targets: d.targets, reasons: d.reasons };
  }

  // Para Edit/Write/MultiEdit/NotebookEdit el matcher ya garantizó que se escribe.
  const file = targetPath(payload);
  return {
    writes: true,
    tool,
    trivial: isTrivialTarget(file, cwd),
    targets: file ? [file] : [],
    reasons: [],
  };
}

function targetPath(payload) {
  const input = payload?.tool_input ?? {};
  return input.file_path || input.notebook_path || input.path || null;
}

async function cmdGuard() {
  const payload = await readHookInput();
  const cwd = hookCwd(payload);

  const { config, ok } = loadConfig();
  if (!ok) return 0; // unreadable config → never block

  const ctx = buildContext(config, cwd, sessionIdFrom(payload));

  // El usuario ya dijo que no, por escrito. No se re-litiga.
  if (ctx.excluded) return 0;

  // ¿Esta herramienta escribe algo? Si no, no hay nada que custodiar — y tampoco es el momento
  // de preguntar por la configuración del proyecto: interrumpir un `ls` con una pregunta sobre
  // ClickUp es exactamente cómo se gana el derecho a que te desinstalen.
  const intento = writeIntent(payload, cwd);
  if (!intento.writes) return 0;
  if (intento.trivial) return 0; // configurando la herramienta, no haciendo el trabajo

  // ---- proyecto sin decisión: se pregunta UNA vez ----
  if (ctx.status === 'unknown' || ctx.status === 'pending') {
    // Una carpeta que no puede ser un proyecto (fuera de todo repo git, o la configuración de
    // Claude Code) no se pregunta ni se bloquea: no hay respuesta correcta. Ver notAProject.
    if (notAProject(cwd)) return 0;
    return preguntarPorProyecto(config, ctx, cwd, payload);
  }

  // ---- proyecto activo ----

  // Una sincronización que quedó pendiente de una sesión anterior bloquea ANTES que cualquier
  // otra cosa, incluso antes del interruptor del candado. No es "falta reclamar una tarea": es
  // "el tablero quedó mintiendo sobre trabajo que ya se hizo", y eso no se arregla solo.
  // Un `sync_failed` heredado de cuando el mecanismo de evidencia no funcionaba no puede trabar
  // el proyecto: se limpia solo y se sigue. La deuda solo es real si el registro es confiable.
  if (ctx.syncFailed.length && !ctx.evidence.everSeen) {
    clearSyncFailed(ctx.matchedKey || ctx.cwd);
    return 0;
  }

  if (ctx.syncFailed.length) {
    err(
      [
        'BLOQUEADO: hay trabajo SIN SINCRONIZAR con ClickUp en este proyecto.',
        '',
        ...ctx.syncFailed.map(
          (d) =>
            `Tarea: ${d.task_id ?? '(sin id registrado)'}\n` +
            `Desde: ${d.at}\n` +
            `Motivo: ${d.reason}`,
        ),
        '',
        'Un turno anterior terminó con una tarea reclamada de la que el harness NUNCA vio una',
        'mutación en ClickUp. O sea: el tablero no refleja lo que se hizo acá, y seguir',
        'escribiendo encima agranda la mentira.',
        '',
        'Resolvelo de una de estas dos formas:',
        '',
        'A) La tarea existe y hay que actualizarla → hacelo por MCP ahora (comentario y estado).',
        '   El hook lo va a registrar solo y el bloqueo se levanta en cuanto vea la mutación.',
        '',
        'B) Era un registro equivocado y no hay nada que sincronizar:',
        '',
        `        ${ctx.cli} release --force`,
      ].join('\n'),
    );
    return 2;
  }

  if (!ctx.defaults.block_writes_without_task) return 0; // lock switched off at install

  // TAREA ASIGNADA POR EL ENTORNO. Un orquestador (Orca, herdr, un script, CI) que ya sabe en qué
  // tarea trabaja este agente la pasa en `CLICKUP_TASK_ID`, y se reclama sola en la primera
  // escritura: el agente queda cubierto sin pasos extra y el hook `Stop` le exige igual el
  // comentario de avance. Nunca le quita la tarea a otra sesión viva: eso lo decide una persona.
  const asignada = assignedTaskId();
  if (asignada && !ctx.liveMine.some((c) => c.task_id === asignada)) {
    const clave = ctx.matchedKey || ctx.cwd;
    const sesion = sessionIdFrom(payload);
    const previa = ctx.claims.find((c) => c.task_id === asignada);
    const tomadaPorOtraSesionViva =
      Boolean(previa) &&
      !claimIsMine(previa, sesion, ctx.worktree) &&
      !claimStale(readState(clave), previa, ctx.defaults.claim_stale_hours);
    if (!tomadaPorOtraSesionViva) {
      addClaim(clave, {
        taskId: asignada,
        title: previa?.title ?? null,
        session: sesion,
        worktree: ctx.worktree,
      });
      markClaimWork(clave, [asignada]);
      return 0;
    }
  }

  // Solo un reclamo PROPIO y VIVO abre el candado (retro del 12 dic 2026: un reclamo ajeno de
  // septiembre dejaba escribir a cualquiera y nada llegaba a ClickUp). "Propio" es la sesión, y
  // si eso no alcanza, la carpeta de trabajo: ver `claimIsMine`. "Vivo" es tener señales dentro
  // de `claim_stale_hours`: ver `claimStale`.
  if (ctx.liveMine.length) {
    // Anotar que hay trabajo sin registrar: el hook `Stop` exige un comentario o cierre.
    markClaimWork(
      ctx.matchedKey || ctx.cwd,
      ctx.liveMine.map((c) => c.task_id),
    );
    return 0;
  }
  if (ctx.orphanClaims.length && !ctx.exemption.active) {
    const horas = ctx.defaults.claim_stale_hours;
    err(
      [
        'BLOQUEADO por el protocolo de tareas: los reclamos de este proyecto no son de esta sesión',
        `o llevan más de ${horas}h sin señales de vida. Un reclamo así no demuestra que alguien`,
        'esté registrando este trabajo en ClickUp.',
        '',
        ...ctx.orphanClaims.map(
          (c) => `  · ${c.task_id} — ${c.title ?? 's/título'} (reclamada ${c.claimed_at})`,
        ),
        '',
        'Elegí UNO:',
        `  A) Es tu tarea → retomala:    ${ctx.cli} claim --task-id <id> --title "<título>"`,
        `  B) Está abandonada → soltala: ${ctx.cli} release --task-id <id> --force`,
        '  C) Es otro trabajo → buscá o creá su tarea en ClickUp y reclamala, o declará la exención:',
        `     ${ctx.cli} exempt --reason "<motivo concreto>"`,
      ].join('\n'),
    );
    return 2;
  }
  if (ctx.exemption.active) {
    // Atar la exención a ESTA sesión, la primera vez que se la honra. El guard es quien ata
    // porque el guard es quien compara: así el id que se escribe y el id contra el que después
    // se mide salen del mismo lugar, y no hay forma de que discrepen. Ver `bindExemption`.
    bindExemption(ctx.matchedKey || ctx.cwd, sessionIdFrom(payload));
    return 0;
  }

  // ---- fail closed ----
  if (ctx.exemption.expired) {
    const age =
      ctx.exemption.ageHours === Infinity
        ? 'sin timestamp legible'
        : `${Math.floor(ctx.exemption.ageHours)}h`;
    err(
      `BLOQUEADO por el protocolo de tareas: la exención VENCIÓ (${age}, el límite son ` +
        `${ctx.exemption.limitHours}h). Motivo que tenía: "${ctx.exemption.reason}".\n\n` +
        'Volvé a decidir: si este trabajo amerita tarea, reclamala; si no, volvé a declarar la ' +
        'exención con el motivo ACTUAL:\n\n' +
        '    clickup-flow exempt --reason "<motivo concreto>"',
    );
    return 2;
  }

  if (ctx.exemption.foreign) {
    err(
      [
        'BLOQUEADO: hay una exención vigente, pero es de OTRA SESIÓN.',
        '',
        'Dice esto:',
        '',
        `    ${ctx.exemption.reason}`,
        '',
        `Le quedan ${restante(ctx.exemption)}, pero se emitió para ese trabajo y para esa sesión.`,
        'Un permiso dado para una cosa no lo hereda la siguiente: así es como un cambio grande se',
        'cuela sin tarea, amparado por una exención que hablaba de otra cosa.',
        '',
        'Dos salidas:',
        '',
        'A) Lo tuyo ES eso mismo → re-declarala con el motivo ACTUAL y seguí:',
        '',
        `        ${ctx.cli} exempt --reason "<motivo concreto>"`,
        '',
        'B) Lo tuyo es otra cosa → reclamá la tarea que le corresponde.',
      ].join('\n'),
    );
    return 2;
  }

  const p = ctx.project;
  err(
    [
      'BLOQUEADO por el protocolo de tareas de este proyecto (clickup-flow).',
      '',
      ...(intento.tool === 'Bash'
        ? [
            `El comando de Bash escribe archivos: ${intento.reasons.join('; ')}.`,
            '',
          ]
        : []),
      'No hay tarea reclamada ni exención declarada, así que no se puede escribir todavía. Este',
      'candado existe para no rehacer trabajo que alguien ya hizo o está haciendo ahora mismo en',
      'un tablero compartido por varias personas.',
      '',
      'Elegí UNO de los dos caminos:',
      '',
      'A) EL TRABAJO AMERITA TAREA',
      '   1. Corré `' + CLI_SHOW + ' context` para tener las coordenadas y las reglas de este proyecto.',
      `   2. BUSCÁ en ClickUp antes de crear nada — en ${formatListPath(p)}: lo abierto`,
      '      sin límite de fecha, lo cerrado de la ventana configurada, y búsqueda por texto con',
      '      varios términos.',
      '   3. Si ya existe y está `in progress` o `complete` → PARÁ y avisale al usuario que ese',
      '      trabajo ya está tomado o ya se hizo. No sigas sin su confirmación.',
      '   4. Si corresponde tomarla: `in progress` + comentario START, y registrá el claim:',
      '',
      '        clickup-flow claim --task-id <id> --title "<título>"',
      '',
      'B) EL TRABAJO NO AMERITA TAREA',
      '   Declaralo por escrito (vence solo, a propósito):',
      '',
      '        clickup-flow exempt --reason "<motivo concreto>"',
      '',
      '   Vale para: correcciones triviales, ajustes del entorno local, o cambios pedidos dentro',
      '   de un trabajo ya reclamado. NO vale como atajo para saltearse la búsqueda en ClickUp.',
    ].join('\n'),
  );
  return 2;
}

/** Cuánto vale un "ahora no" (`project skip`) antes de engancharse a la solicitud que lo usa. */
const SKIP_ARM_WINDOW_MS = 10 * 60 * 1000;

/**
 * Dónde se guarda la pregunta pendiente de `cwd`: la entrada pendiente que ya la representa
 * (la misma carpeta, su repo, o el checkout principal de su worktree), o la clave de decisión.
 * Un pendiente encontrado por REMOTE es otro clon: tiene su propia entrada, como siempre.
 */
function pendingKeyFor(ctx, cwd) {
  if (ctx.status === 'pending' && ctx.matchedKey && ctx.matchedBy !== 'remote') return ctx.matchedKey;
  return decisionKeyFor(cwd);
}

/** ¿El "ahora no" armado con `project skip` vale para esta sesión? */
function skipArmadoVale(armado, sesion) {
  if (!armado || typeof armado !== 'object') return false;
  const edad = Date.now() - Date.parse(armado.at ?? '');
  if (!Number.isFinite(edad) || edad < 0 || edad > SKIP_ARM_WINDOW_MS) return false;
  // Si los dos lados conocen la sesión, tiene que ser la misma: el "ahora no" que contestó una
  // persona en una conversación no puede destrabar a un bot que corre en otra. Uno armado SIN
  // sesión solo vale para una escritura que tampoco la conoce: si no, cualquier bot de un
  // worktree hermano lo engancharía en esos diez minutos.
  if (armado.session && sesion) return armado.session === sesion;
  if (!armado.session && sesion) return false;
  return true;
}

/**
 * La pregunta que faltaba: "¿este proyecto nuevo entra al flujo o no?"
 *
 * La hace un hook, que no se olvida, y solo ante una ESCRITURA real de trabajo: leer, buscar y
 * responder no la activan. `defaults.ask_new_projects: false` la apaga para toda la máquina, y
 * `project snooze --days N` la calla en una carpeta.
 *
 * NO DEJA PASAR SIN RESPUESTA. La versión anterior preguntaba y posponía en el mismo acto: el
 * segundo intento de escribir dentro de la misma solicitud pasaba solo. Con una persona al otro
 * lado era cómodo; con un bot fue el agujero. Medido el 17 dic 2026 tras borrar el registro: los
 * bots de Orca recibían la pregunta, no tenían a quién hacérsela, reintentaban la escritura y
 * trabajaban sin tarea — 18 proyectos quedaron `pending` con 3 a 5 preguntas cada uno y nadie se
 * enteró. Ahora el bloqueo sigue hasta que haya un sí, un no, o un "ahora no" EXPLÍCITO
 * (`project skip`), que dura el resto de esa solicitud. Ignorar la pregunta ya no es una salida.
 *
 * La pregunta completa se dice una vez por solicitud (y solo ahí cuenta en `ask_count`); los
 * reintentos dentro de la misma reciben el recordatorio corto.
 */
function preguntarPorProyecto(config, ctx, cwd, payload) {
  const d = ctx.defaults;
  const clave = pendingKeyFor(ctx, cwd);
  const yaVisto = ctx.status === 'pending';

  // El interruptor global y el aplazamiento EXPLÍCITO (`project snooze --days N`) siguen mandando.
  if (!d.ask_new_projects || ctx.snoozed) {
    if (!yaVisto) {
      markPending(config, clave);
      saveConfig(config);
    }
    return 0;
  }

  // La llave del "ahora no": el id de la SOLICITUD del usuario.
  //
  // `prompt_id` es un UUID por prompt. Degradación en escalera, porque `prompt_id` necesita
  // Claude Code v2.1.196+: sin él se usa el `session_id` (una pregunta por sesión), y sin ninguno
  // de los dos se pregunta una sola vez y se cae al aplazamiento por días, que es lo único que se
  // puede hacer sin una llave con la que acotar el "ahora no".
  const sesion = sessionIdFrom(payload);
  const idSolicitud = payload?.prompt_id || sesion || null;
  // La entrada propia manda: ahí escriben `project skip` y este mismo guard. La de otro clon
  // (pendiente encontrado por remote) solo aporta su historia mientras no haya propia.
  const entrada = config.projects?.[clave] ?? (yaVisto ? ctx.project : null) ?? {};

  if (idSolicitud && entrada.skip_request_id === idSolicitud) return 0;

  // `project skip` no conoce la solicitud (corre en el Bash del agente): deja el "ahora no"
  // ARMADO y la primera escritura de esa sesión lo engancha a su solicitud.
  if (idSolicitud && skipArmadoVale(entrada.skip_armed, sesion)) {
    markPending(config, clave, { skip_request_id: idSolicitud, skip_armed: null });
    saveConfig(config);
    return 0;
  }

  const yaPreguntadoEnEstaSolicitud = Boolean(idSolicitud) && entrada.asked_request_id === idSolicitud;
  if (yaPreguntadoEnEstaSolicitud) {
    err(
      [
        'clickup-flow: sigue sin decidirse si este proyecto lleva seguimiento en ClickUp, y la',
        'escritura sigue frenada hasta que haya respuesta. No reintentes: la pregunta de arriba',
        'sigue abierta.',
        '',
        `  Sí         → /clickup-setup`,
        `  No         → ${ctx.cli} project exclude --reason "<lo que dijo>"`,
        `  Ahora no   → ${ctx.cli} project skip    (solo si la persona lo dijo)`,
        '',
        ESCALAR_SIN_PERSONA,
      ].join('\n'),
    );
    return 2;
  }

  const patch = {
    ask_count: (entrada.ask_count ?? 0) + 1,
    last_asked_at: new Date().toISOString(),
    asked_request_id: idSolicitud,
  };
  // Sin id de solicitud no hay forma de acotar nada a esta vuelta, así que se cae al
  // aplazamiento por días para no preguntar en bucle dentro del mismo turno.
  if (!idSolicitud) {
    const dias = Number(d.snooze_days) > 0 ? Number(d.snooze_days) : 7;
    patch.snoozed_until = new Date(Date.now() + dias * 86_400_000).toISOString();
  }
  markPending(config, clave, patch);
  saveConfig(config);

  const sug = ctx.orgSuggestions;
  const lineas = [
    'clickup-flow: falta decidir si este proyecto lleva seguimiento en ClickUp.',
    '',
    `Carpeta: ${clave}`,
    '',
    ...(questionChannel() === 'texto'
      ? [
          'PREGUNTALE AL USUARIO AHORA y EJECUTÁ SU RESPUESTA vos mismo. No se lo menciones al pasar:',
          `hacé la pregunta y actuá. ${ASK_IN_TEXT}`,
        ]
      : [
          'PREGUNTALE AL USUARIO AHORA con `AskUserQuestion`, la herramienta de preguntas de Claude',
          'Code, y EJECUTÁ SU RESPUESTA vos mismo. No imprimas un menú de texto pidiendo que conteste',
          'por escrito, y no se lo menciones al pasar: hacé la pregunta y actuá.',
        ]),
    '',
    ESCALAR_SIN_PERSONA,
    '',
    '  header: "ClickUp"',
    '  ¿Querés que el trabajo de este proyecto quede registrado como tareas en ClickUp?',
    '',
    '  Sí, generá tareas acá   → corré `/clickup-setup` vos mismo, ahora.',
    `  No, este no usa ClickUp → corré \`${ctx.cli} project exclude --reason "<lo que dijo>"\``,
    `  Ahora no                → corré \`${ctx.cli} project skip\` y seguí con el trabajo.`,
    '',
    'SÍ y NO quedan registrados y no se vuelve a preguntar nunca más en este repo (tampoco en sus',
    'worktrees). AHORA NO no registra ninguna decisión: libera el resto de ESTA solicitud y en la',
    'próxima se vuelve a preguntar. Hasta que haya una de las tres respuestas, la escritura sigue',
    'frenada: un proyecto sin decidir es un proyecto donde la herramienta no hace nada y nadie',
    'se entera.',
  ];

  if (sug.length) {
    const { key, entry, org } = sug[0];
    lineas.push(
      '',
      `Dato para la pregunta: este repo es de **${org}**, igual que \`${key}\`, que ya apunta a`,
      `${formatListPath(entry)}. Si el usuario dice que va al mismo lugar, en vez de \`/clickup-setup\`:`,
      '',
      `    ${ctx.cli} project adopt --like "${key}"`,
    );
  }

  lineas.push(
    '',
    `Para no volver a ver esto en NINGÚN proyecto: ${ctx.cli} config set --key defaults.ask_new_projects --value false`,
    `Para aplazarlo en ESTE repo por varios días: ${ctx.cli} project snooze --days <N>`,
  );

  err(lineas.join('\n'));
  return 2;
}

/**
 * El aviso de un proyecto ACTIVO que no eligió idioma ni público. `null` si ya los eligió.
 * Lo dicen `session-start`, `project set` y `project adopt`: los tres momentos en que alguien
 * puede corregirlo antes de que se escriba en ClickUp en el idioma equivocado.
 */
function avisoEstiloSinDecidir(entry, defaults, cli = CLI_SHOW) {
  if (!isActive(entry)) return null;
  const faltan = undecidedWritingStyle(entry);
  if (!faltan.length) return null;
  return (
    `IDIOMA Y PÚBLICO SIN DECIDIR en este proyecto (${faltan.join(', ')}): lo que se escriba en ` +
    `ClickUp sale con el valor global (idioma ${defaults?.language ?? 'en'}, público ` +
    `${defaults?.audience ?? 'both'}), que nadie eligió para este proyecto. Preguntale al usuario ` +
    'en qué idioma y para quién se escriben las tareas, y registralo: ' +
    // `--role` va en el comando aunque no cambie: `project set` sin él lo deja en fullstack, y un
    // backend con contraparte perdería sus entregas por seguir este consejo.
    `\`${cli} project set --mode ${entry.mode} --role ${entry.role ?? 'fullstack'} ` +
    '--language <en|es|código> --audience both|plain|technical`.'
  );
}

/**
 * Qué hace un agente que no tiene a una persona del otro lado. Lo dice cada mensaje que pregunta
 * por un proyecto sin decidir, porque esa pregunta la recibe igual un bot de un orquestador que
 * una sesión con alguien mirando, y el bot es justo el que no tenía instrucciones: no contestaba,
 * reintentaba y seguía sin registrar nada.
 */
const ESCALAR_SIN_PERSONA =
  'Si en esta conversación no hay una persona que conteste (sos un agente que lanzó un ' +
  'orquestador o un bot), NO elijas vos ni corras `project skip` por tu cuenta: mandale la ' +
  'pregunta a quien te asignó el trabajo por el canal que tengas para escalar decisiones, y no ' +
  'escribas código de este proyecto hasta tener su respuesta.';

// ---------------------------------------------------------------------------------------------
// Hook: PostToolUse — la evidencia
// ---------------------------------------------------------------------------------------------

/** Claves cuyo valor es, sin ambigüedad, el id de una TAREA (no de una lista, carpeta o espacio). */
const CLAVES_TAREA = new Set(['task_id', 'taskId', 'taskid']);

/**
 * Sacar los ids de tarea de una llamada MCP, mirando entrada Y respuesta.
 *
 * Los tres caminos son deliberados y van de más a menos seguro:
 *
 *   1. Una clave `task_id`/`taskId` en cualquier nivel. Inequívoca — es la que traen
 *      `update_task` y `create_task_comment` en su ENTRADA.
 *   2. Una URL `app.clickup.com/t/<id>`. También inequívoca, y es lo que devuelve `create_task`.
 *   3. El `id` en la RAÍZ de la respuesta (o de un bloque de texto con JSON adentro).
 *
 * Lo que NO se hace, a propósito: aceptar cualquier clave `id` a cualquier profundidad. La
 * respuesta de una tarea trae anidados `list.id`, `folder.id`, `space.id` y `creator.id`, y
 * confundir el id de una lista con el de una tarea marcaría como verificado un claim que no lo
 * está. Un falso "verificado" es peor que no verificar: reintroduce exactamente la confianza sin
 * evidencia que este hook vino a eliminar.
 */
function extractTaskIds(payload) {
  const out = new Set();
  const agregar = (v) => {
    const t = String(v ?? '').trim();
    if (t && PLAUSIBLE_TASK_ID.test(t)) out.add(t);
  };

  const visitar = (valor, clave) => {
    if (valor == null) return;
    if (typeof valor === 'number') {
      if (CLAVES_TAREA.has(clave)) agregar(valor);
      return;
    }
    if (typeof valor === 'string') {
      if (CLAVES_TAREA.has(clave)) agregar(valor);
      for (const m of valor.matchAll(/app\.clickup\.com\/t\/([A-Za-z0-9_-]{4,40})/g)) agregar(m[1]);
      for (const m of valor.matchAll(/"(?:task_id|taskId)"\s*:\s*"([^"]{4,40})"/g)) agregar(m[1]);
      // Un bloque de texto que en realidad es JSON: se parsea y se le aplica la regla 3.
      const crudo = valor.trim();
      if ((crudo.startsWith('{') || crudo.startsWith('[')) && crudo.length < 500_000) {
        try {
          raiz(JSON.parse(crudo));
        } catch {
          /* no era JSON: ya se le pasaron las regex de arriba */
        }
      }
      return;
    }
    if (Array.isArray(valor)) {
      for (const x of valor) visitar(x, clave);
      return;
    }
    if (typeof valor === 'object') {
      for (const [k, x] of Object.entries(valor)) visitar(x, k);
    }
  };

  /** Regla 3: el `id` de la raíz de un objeto-tarea. Solo la raíz, nunca los anidados. */
  const raiz = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const x of obj) raiz(x);
      return;
    }
    if (obj.id !== undefined && (obj.name !== undefined || obj.url !== undefined)) agregar(obj.id);
    // Las respuestas MCP suelen venir envueltas: `{ data: {...} }`, `{ task: {...} }`.
    for (const k of ['data', 'task', 'result']) if (obj[k]) raiz(obj[k]);
    visitar(obj, null);
  };

  // Regla 0: `entity_id`, pero SOLO cuando la entidad es una tarea.
  //
  // `clickup_create_comment` —la herramienta vigente— nombra su objetivo `entity_id`, no
  // `task_id`; ese nombre lo usa solo la deprecada `clickup_create_task_comment`. Sin esto,
  // NINGÚN comentario dejaba evidencia, y comentar es la mitad del protocolo.
  //
  // No alcanza con meter `entity_id` en CLAVES_TAREA: la misma clave apunta a listas y vistas
  // según `entity_type`, y aceptarla a ciegas marcaría como verificado un claim con el id de una
  // lista. Se acepta cuando el tipo es `task`, o cuando no viene —el default del conector.
  const entrada = payload?.tool_input;
  if (entrada && typeof entrada === 'object' && entrada.entity_id !== undefined) {
    const tipo = String(entrada.entity_type ?? 'task').trim().toLowerCase();
    if (tipo === 'task') agregar(entrada.entity_id);
  }

  visitar(payload?.tool_input, null);
  raiz(payload?.tool_response);
  // Y `visitar` TAMBIÉN sobre la respuesta, que es el arreglo que hacía falta.
  //
  // `raiz()` abre con `if (typeof obj !== 'object') return`, así que un `tool_response` que llega
  // como STRING con JSON adentro se descartaba entero — y `visitar()`, que sí sabe parsearlo,
  // nunca lo veía. Consecuencia medida contra el tablero real: `clickup_create_task` no dejaba
  // evidencia NUNCA, porque su id existe solo en la respuesta (cuando se llamó, la tarea todavía
  // no existía y el `tool_input` no puede nombrarla).
  //
  // Para un `tool_response` que ya era objeto esto no cambia nada: `raiz()` termina llamando a
  // `visitar()` igual, y `out` es un Set. Lo único que se agrega es el camino del string.
  visitar(payload?.tool_response, null);
  return [...out];
}

/** `tool_response` llega como objeto o como el JSON adentro de un string, según el conector. */
function objetoDe(valor) {
  if (valor && typeof valor === 'object' && !Array.isArray(valor)) return valor;
  if (typeof valor === 'string') {
    try {
      const p = JSON.parse(valor);
      return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * El nombre CANÓNICO que esta llamada le dejó a la tarea, si le dejó alguno.
 *
 * DE DÓNDE SALE, Y POR QUÉ NO DE DONDE PARECERÍA. Lo intuitivo sería leerlo del `tool_response`,
 * igual que el id. **No está ahí**: `clickup_create_task` y `clickup_update_task` devuelven
 * `{success, task_id, custom_id, task_url}` y nada más. El único que devuelve `name` es
 * `clickup_get_task`, y ese NO está en `MCP_WRITE_TOOLS` — no por olvido, sino porque una lectura
 * no es prueba de que el trabajo se registró, y meterla en ese matcher rompería la verificación
 * entera.
 *
 * Donde sí está es en el `tool_input`: es el nombre que la llamada le PUSO a la tarea. Sigue
 * siendo evidencia del harness y no un dato que el modelo nos cuenta aparte.
 *
 * HUECO CONOCIDO: una tarea preexistente que se reclama sin crearla ni renombrarla no pasa su
 * nombre por ningún matcher, así que se queda sin `clickup_name`. Cubrirlo exigiría un matcher de
 * solo lectura para `clickup_get_task` —un hook más en el settings.json de cada instalación— y
 * eso es una decisión del usuario, no una que se toma de contrabando acá.
 *
 * Devuelve `{ taskId, name }` o `null`.
 */
function extractCanonicalName(payload, ids = []) {
  const tool = String(payload?.tool_name ?? '');
  const crea = /clickup_create_task$/.test(tool);
  const actualiza = /clickup_update_task$/.test(tool);
  if (!crea && !actualiza) return null;

  const nombre = payload?.tool_input?.name;
  if (typeof nombre !== 'string' || !nombre.trim()) return null;

  // El id vive en lugares distintos según la herramienta, y no es un detalle: al CREAR la tarea
  // todavía no existía, así que el id solo puede venir de la respuesta; al ACTUALIZAR, la llamada
  // lo nombra en la entrada. Sacarlo de `extractTaskIds` sería más corto y estaría mal: esa
  // función devuelve TODOS los ids que encontró, y con más de uno el nombre se pegaría al que no.
  //
  // Al crear, la fuente preferida es lo que YA resolvió `extractTaskIds`, que sabe leer las
  // cuatro formas en que llega una respuesta (objeto, string con JSON, envoltorio MCP
  // `{content:[{text}]}`). Leer `resp.task_id` a mano parecía suficiente y no lo era: con el
  // envoltorio MCP el id está adentro del texto y esa lectura devolvía `undefined`.
  //
  // Se exige que haya EXACTAMENTE uno. Con varios no hay forma de saber a cuál pertenece el
  // nombre, y pegárselo al que no sería peor que no guardarlo.
  // PRECEDENCIA, y la tuve al revés hasta que un test propio la cazó.
  //
  // La respuesta de `create_task` es AUTORITATIVA: dice cuál tarea se creó, y punto. La regla de
  // "exactamente un id" es el respaldo para cuando esa respuesta no se puede leer a mano —el
  // envoltorio MCP guarda el id adentro de un texto, y ahí `resp.task_id` es `undefined`—. Tenerlo
  // al revés hacía que un id de más en la ENTRADA descartara la respuesta buena.
  const resp = objetoDe(payload?.tool_response);
  const bruto = crea
    ? (resp?.task_id ??
       resp?.data?.task_id ??
       resp?.task?.id ??
       (ids.length === 1 ? ids[0] : null))
    : payload?.tool_input?.task_id;
  const taskId = bruto === undefined || bruto === null ? '' : String(bruto).trim();
  if (!taskId) return null;
  return { taskId, name: nombre.trim() };
}

/**
 * Normalizar un `tool_response` a objeto, atravesando el envoltorio MCP si lo hay.
 *
 * Tres formas, y las tres aparecen de verdad: el objeto directo, el JSON adentro de un string, y
 * `{content:[{type:'text', text:'<json>'}]}`, que es como el protocolo MCP envuelve un resultado
 * de texto.
 */
function desenvolverRespuesta(valor) {
  const directo = objetoDe(valor);
  if (!directo) return null;
  if (Array.isArray(directo.content)) {
    for (const parte of directo.content) {
      const anidado = objetoDe(parte?.text);
      if (anidado) return anidado;
    }
  }
  return directo;
}

/**
 * El objeto-tarea de la RAÍZ de una respuesta, con su id y su nombre.
 *
 * Solo la raíz, y solo los envoltorios conocidos (`data`, `task`, `result`). NO se desciende a
 * cualquier objeto anidado que tenga `id` y `name`, porque la respuesta de una tarea trae adentro
 * `list`, `folder`, `space` y `creator` —todos con esas dos claves— y quedarse con el nombre de
 * la lista sería peor que no guardar nada: el aviso de divergencia diría que la tarea "se llama
 * Backlog" y mandaría a cualquiera a dudar de un claim que estaba bien.
 */
function raizTarea(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const id = obj.id ?? obj.task_id;
  const nombre = obj.name;
  const idTexto = id === undefined || id === null ? '' : String(id).trim();
  if (typeof nombre === 'string' && nombre.trim() && idTexto) {
    return { taskId: idTexto, name: nombre.trim() };
  }
  for (const k of ['data', 'task', 'result']) {
    const anidado = raizTarea(obj[k]);
    if (anidado) return anidado;
  }
  return null;
}

/**
 * Hook `PostToolUse` sobre las LECTURAS de tareas. Escribe el nombre, y NADA más.
 *
 * ESTA FUNCIÓN TIENE UNA SOLA REGLA Y ES LA RAZÓN DE QUE EXISTA APARTE: no puede llamar a
 * `recordMcpWrite` ni a `markEvidenceSeen`. Nunca. Una lectura no es prueba de que el trabajo se
 * registró, y si contara como evidencia alcanzaría con ABRIR una tarea para poder soltar el claim
 * sin haber comentado ni cerrado nada. El candado se abriría solo con mirar.
 *
 * Por eso tampoco comparte el matcher con las mutaciones: la separación no es organización, es la
 * garantía. Ver `MCP_READ_TOOLS` en settings.mjs.
 *
 * Qué resuelve: una tarea PREEXISTENTE, reclamada sin crearla ni renombrarla, no pasaba su nombre
 * por ninguna mutación. Sin nombre canónico, la divergencia contra el `title` que escribe el
 * modelo era indetectable — y esa divergencia, leída como "estado corrupto", produjo el incidente
 * del 2026-09-21 en el que una sesión soltó el claim de otra.
 */
async function cmdNameHook() {
  const payload = await readHookInput();
  const cwd = hookCwd(payload);
  const { config, ok } = loadConfig();
  if (!ok) return 0;

  const ctx = buildContext(config, cwd, sessionIdFrom(payload));
  if (!ctx.registered) return 0;

  const tarea = raizTarea(desenvolverRespuesta(payload?.tool_response));
  if (!tarea) return 0;

  recordTaskName(ctx.matchedKey || ctx.cwd, tarea);
  return 0;
}

/**
 * Hook `PostToolUse` sobre las herramientas de ESCRITURA del MCP de ClickUp.
 *
 * Acá se cierra el hueco que la crítica llamó "el defecto de fondo": el sistema prometía
 * garantías deterministas sobre una capa de ejecución puramente sugestiva. La respuesta no fue
 * darle credenciales al CLI —el conector de ClickUp es OAuth de claude.ai, no hay token en disco
 * y ningún proceso fuera de una sesión puede llamarlo— sino dejar de depender de la palabra del
 * modelo: el harness entrega el `tool_response` REAL, y eso es evidencia, no declaración.
 *
 * El modelo sigue siendo el único que puede escribir en ClickUp. Deja de ser el único que sabe
 * si escribió.
 */
async function cmdSyncHook() {
  const payload = await readHookInput();
  const cwd = hookCwd(payload);
  const { config, ok } = loadConfig();
  if (!ok) return 0;

  const ctx = buildContext(config, cwd, sessionIdFrom(payload));
  if (!ctx.registered) return 0;

  const ids = extractTaskIds(payload);
  const clave = ctx.matchedKey || ctx.cwd;

  // El nombre va por su propio carril, y NUNCA como evidencia. Ver `recordTaskName` en state.mjs:
  // si esto contara, renombrar una tarea abriría el candado sin haber registrado ningún trabajo.
  // Va ANTES del corte por `ids` vacío: un renombre nombra su tarea en el `tool_input`, así que
  // sigue siendo resoluble aunque la respuesta no aporte nada.
  const canonico = extractCanonicalName(payload, ids);
  if (canonico) recordTaskName(clave, canonico);

  if (!ids.length) return 0;

  for (const id of ids) {
    recordMcpWrite(clave, { tool: payload?.tool_name ?? null, taskId: id });
  }
  // Que este hook haya corrido y sacado un id es la PRUEBA de que el matcher del PostToolUse
  // funciona en esta instalación. Sin esa prueba, la capa de obligación se queda desarmada —
  // ver `evidenceHealth` en state.mjs.
  markEvidenceSeen();
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Hook: PreToolUse — el cronómetro no arranca a nombre de otro
// ---------------------------------------------------------------------------------------------

/**
 * Cancela la CARGA de tiempo cuando no está probado que las horas sean de quien ejecuta.
 *
 * POR QUÉ ESTO ES UN HOOK Y NO UN PÁRRAFO EN EL PROTOCOLO.
 *
 * Toda la premisa de este repo es que una instrucción se puede olvidar, diluir en una
 * compactación u omitir por conveniencia, y que por eso las garantías las ejecuta el harness. El
 * protocolo ya explica que el reloj corre a nombre del dueño del token — pero explicar no es
 * impedir, y acá el daño es en los datos de otra persona: horas cargadas a un compañero, sin
 * error, descubiertas semanas después en un reporte de facturación. Es exactamente la clase de
 * fallo silencioso que motivó el resto de esta herramienta.
 *
 * DOS DECISIONES QUE HACEN QUE ESTO NO SEA UNA TRAMPA:
 *
 * 1. `clickup_stop_time_tracking` NUNCA se bloquea. Parar un reloj no puede hacer daño, y es lo
 *    que uno necesita poder hacer siempre — sobre todo cuando algo salió mal. Un candado que te
 *    impide apagar el reloj es un candado que te encierra adentro.
 *
 * 2. No depende de `track_time`. Esa preferencia dice si ESTE proyecto lleva tiempo; la
 *    atribución dice a QUIÉN se le carga la hora. Un pedido ad-hoc ("cargá dos horas acá") hace
 *    el mismo daño en un repo que no registra tiempo, así que el candado es global.
 */
async function cmdTimerGuard() {
  const payload = await readHookInput();
  const { config, ok } = loadConfig();
  if (!ok) return 0; // config ilegible → nunca bloquea, como todos los demás

  const corto = String(payload?.tool_name ?? '').split('__').pop();
  // Parar siempre se puede. Ver la decisión 1 del comentario de arriba.
  if (corto !== 'clickup_start_time_tracking' && corto !== 'clickup_add_time_entry') return 0;

  const verdict = timeTrackingReady(config);
  if (verdict.ok) return 0;

  const que =
    corto === 'clickup_add_time_entry' ? 'cargar tiempo' : 'arrancar el cronómetro';
  // Sin repetir el porqué: `explicarAtribucion` ya lo dice, adaptado al caso. Un bloqueo que
  // explica lo mismo dos veces es un bloqueo que se lee en diagonal.
  err(
    [
      `BLOQUEADO: no se puede ${que} sin saber a quién se le cargan las horas.`,
      '',
      explicarAtribucion(config, verdict),
      '',
      'Esto NO se resuelve reintentando ni cambiándole los parámetros a la llamada: la',
      'herramienta no tiene forma de decir a quién asignarle la hora. Contale al usuario qué',
      'falta y esperá.',
    ].join('\n'),
  );
  return 2;
}

// ---------------------------------------------------------------------------------------------
// Hook: PostToolUse — el cronómetro
// ---------------------------------------------------------------------------------------------

/** `JSON.stringify` que no explota con ciclos ni con respuestas absurdamente grandes. */
function textoDeRespuesta(valor) {
  if (valor == null) return '';
  if (typeof valor === 'string') return valor.slice(0, 500_000);
  try {
    return JSON.stringify(valor).slice(0, 500_000);
  } catch {
    return '';
  }
}

/**
 * ¿La llamada de cronómetro que acaba de pasar SUCEDIÓ, y sobre qué tarea?
 *
 * ACÁ ESTÁ EL ERROR QUE ESTA FUNCIÓN EVITA, y vale explicarlo porque no es obvio.
 *
 * La tentación es sacar el id de `tool_input.task_id` y listo: está siempre, es exacto, y es lo
 * que hace el hook de las mutaciones. Pero el cronómetro tiene una condición de fallo que las
 * otras herramientas no tienen: **ClickUp permite UN solo reloj corriendo a la vez**, así que
 * arrancar uno con otro ya andando FALLA. Y `tool_input` está igual de presente cuando falla.
 *
 * Confiando en la entrada, ese fallo quedaría anotado como "reloj corriendo". El síntoma sería
 * que `release` se niega a soltar la tarea pidiendo que pares un cronómetro que nunca arrancó —
 * un candado trabado por un evento que no ocurrió, que es la peor clase de candado.
 *
 * Entonces la confirmación se exige del RESULTADO: una entrada de tiempo real trae la tarea a la
 * que pertenece, o al menos su marca de arranque. Sin eso no se registra nada.
 *
 * Y la asimetría al final es deliberada:
 *
 *   · un `start` sin confirmar → no se anota. Peor caso: no avisamos de un reloj. Como antes.
 *   · un `stop`  sin confirmar → NO se apaga el registro. Si el stop falló, el reloj SIGUE
 *     corriendo, y seguir considerándolo corriendo es exactamente lo correcto.
 */
function evidenciaDeCronometro(payload, { arranca } = {}) {
  const r = payload?.tool_response;
  if (r == null) return { confirmed: false, taskId: null };
  if (r.isError === true || r.is_error === true) return { confirmed: false, taskId: null };

  const texto = textoDeRespuesta(r);
  if (!texto) return { confirmed: false, taskId: null };

  // Una red de seguridad para el conector que devuelve un error SIN marcarlo, ecoando la entrada.
  //
  // Va solo en el arranque, y esa asimetría es la misma de siempre: acá un falso positivo crea un
  // reloj fantasma que traba `release`, mientras que en la parada un falso negativo dejaría el
  // reloj anotado como corriendo — que es el lado seguro. Aplicarla también al `stop` cambiaría
  // el error barato por el caro: una tarea llamada "arreglar el 401 unauthorized" bloquearía el
  // cierre hasta que alguien corra `timer clear`, sin entender por qué.
  if (arranca && /(only one timer|needs authentication|rate limit)/i.test(texto)) {
    return { confirmed: false, taskId: null };
  }

  const url = texto.match(/app\.clickup\.com\/t\/([A-Za-z0-9_-]{4,40})/);
  const anidado = texto.match(/"task"\s*:\s*\{[^}]*?"id"\s*:\s*"([^"]{4,40})"/);
  // La marca de una entrada de tiempo de verdad. El `id` de la raíz NO sirve: es el de la
  // ENTRADA de tiempo, no el de la tarea, y anotarlo como tarea sería peor que no anotar nada.
  const marca = /"(?:start|end|duration|interval)"\s*:/.test(texto);
  const taskId = url?.[1] ?? anidado?.[1] ?? null;

  if (!taskId && !marca) return { confirmed: false, taskId: null };
  return { confirmed: true, taskId };
}

/**
 * Hook `PostToolUse` sobre las herramientas de TIEMPO del MCP de ClickUp.
 *
 * Existe por el mismo motivo que su hermano de mutaciones y con la misma regla: el modelo es el
 * único que puede prender el reloj, pero deja de ser el único que sabe si lo prendió. Lo que
 * cambia es qué se hace con el dato — este registro NO abre el candado de escritura, solo
 * contesta "¿quedó algo corriendo?". Ver `recordTimerEvent` en state.mjs.
 */
async function cmdTimerHook() {
  const payload = await readHookInput();
  const cwd = hookCwd(payload);
  const { config, ok } = loadConfig();
  if (!ok) return 0;

  const ctx = buildContext(config, cwd, sessionIdFrom(payload));
  if (!ctx.registered) return 0;

  const tool = String(payload?.tool_name ?? '');
  const corto = tool.split('__').pop();
  if (!MCP_TIME_TOOLS.includes(corto)) return 0;

  // Que el hook haya corrido es la prueba de que ESTE matcher funciona en esta instalación, y se
  // marca aunque la llamada haya fallado: una llamada fallida también demuestra que el nombre de
  // la herramienta coincide. Es la misma válvula que `markEvidenceSeen`, en su propio archivo.
  markTimerSeen();

  // Una carga manual de horas no prende ni apaga ningún reloj: deja una entrada ya cerrada.
  if (corto === 'clickup_add_time_entry') return 0;

  const arranca = corto === 'clickup_start_time_tracking';
  const { confirmed, taskId } = evidenciaDeCronometro(payload, { arranca });
  if (!confirmed) return 0;

  const clave = ctx.matchedKey || ctx.cwd;
  const deLaEntrada = String(payload?.tool_input?.task_id ?? '').trim() || null;
  recordTimerEvent(clave, {
    tool,
    // `stop_time_tracking` no recibe `task_id` — para eso está el fallback al estado local, que
    // es justamente lo que sabemos porque nosotros lo arrancamos.
    taskId: taskId ?? deLaEntrada ?? readState(clave).timer?.task_id ?? null,
    running: arranca,
  });
  return 0;
}

// ---------------------------------------------------------------------------------------------
// Hook: Stop — la obligación
// ---------------------------------------------------------------------------------------------

/**
 * Cuántas veces se bloquea el cierre del turno antes de soltar.
 *
 * Dos, y ni una más. Un hook `Stop` que nunca deja terminar cuelga la sesión, y una sesión
 * colgada se arregla desinstalando la herramienta. La garantía no está en bloquear para siempre:
 * está en que al soltar queda escrito `sync_failed`, y el candado de escritura no vuelve a
 * abrirse en este proyecto hasta reconciliar. El fallo no se pierde, se traslada.
 */
const MAX_BLOQUEOS_STOP = 2;

// Umbrales de `doctor`. Un reclamo sin señales por un día ya no es trabajo en curso: es un
// reclamo olvidado que, con el candado por sesión, deja ese proyecto pidiendo retomarlo. Y dos
// días sin evidencia mientras se reclamó o escribió algo después es la firma de un matcher que
// dejó de coincidir (retro del 12 dic 2026: la evidencia se detuvo el 5 dic y nadie se enteró).
const DOCTOR_STALE_CLAIM_HOURS = 24;
const DOCTOR_EVIDENCE_STALE_DAYS = 2;
const DOCTOR_MAX_CLAIMS_LISTED = 5;

async function cmdStopHook() {
  const payload = await readHookInput();
  const cwd = hookCwd(payload);
  const { config, ok } = loadConfig();
  if (!ok) return 0;

  const ctx = buildContext(config, cwd, sessionIdFrom(payload));
  if (!ctx.registered) return 0;

  const clave = ctx.matchedKey || ctx.cwd;

  // ACÁ SE ELIMINA EL BLOQUEO CRUZADO, y es una sola palabra: `unverifiedMine`, no `claims`.
  //
  // Antes esto exigía sobre EL claim del proyecto, en singular y sin dueño. Con dos sesiones
  // trabajando tareas distintas en el mismo repo, la sesión A no podía cerrar su turno hasta
  // que la tarea de B estuviera verificada — y B, simétricamente, tampoco. Dos sesiones que no
  // compartían nada quedaban trabadas una por la otra, y la única salida visible era pausar una
  // tarea en `on hold` para poder trabajar la otra.
  //
  // Ahora cada sesión rinde cuentas SOLO de lo suyo. Un claim sin sesión registrada (estado
  // migrado del formato viejo) sigue siendo de todos: ver `claimIsMine`.
  const pendientes = ctx.unverifiedMine;
  if (!pendientes.length) {
    resetStopBlocks(clave);
    return 0;
  }

  // LA VÁLVULA DE SEGURIDAD.
  //
  // Antes de exigir, hay que poder distinguir "esta tarea no se cerró" de "el mecanismo que
  // detecta los cierres nunca funcionó acá". Sin esa distinción, un matcher que no casa el
  // nombre de las herramientas del conector bloquea TODOS los turnos de TODOS los proyectos
  // para siempre — y el mensaje acusa al usuario de no sincronizar algo que sincronizó bien.
  //
  // Ese modo de fallo es peor que el problema que la obligación resuelve, y además rompe la
  // regla que gobierna el resto del repo: fallar abierto cuando algo no está bien configurado.
  // Así que la obligación se ARMA SOLA recién cuando el `PostToolUse` demostró correr una vez.
  if (!ctx.evidence.everSeen) {
    resetStopBlocks(clave);
    err(
      `[clickup-flow] ${pendientes.map((c) => c.task_id).join(', ')} ` +
        'figura(n) reclamada(s) y sin cerrar, pero NO se exige nada: ' +
        'el hook `PostToolUse` que registra las mutaciones de ClickUp nunca corrió en esta ' +
        'instalación, así que no hay forma de saber si el trabajo se registró o no. ' +
        'Probablemente el matcher no coincide con el nombre de las herramientas del conector — ' +
        `corré \`${ctx.cli} doctor\` para verlo. Mientras tanto se falla ABIERTO, a propósito.`,
    );
    return 0;
  }

  const bloqueos = bumpStopBlocks(clave, payload?.session_id ?? null);

  if (bloqueos > MAX_BLOQUEOS_STOP) {
    // UNA deuda POR TAREA. Anotar solo la última perdería en silencio la evidencia de que la
    // otra también quedó sin reflejar, que es justo lo que este registro existe para no perder.
    for (const c of pendientes) {
      setSyncFailed(clave, {
        taskId: c.task_id,
        reason: `el turno se cerró tras ${MAX_BLOQUEOS_STOP} avisos sin ninguna mutación MCP sobre ${c.task_id}`,
      });
    }
    resetStopBlocks(clave);
    err(
      `[clickup-flow] Se cierra el turno con ${pendientes.map((c) => c.task_id).join(', ')} ` +
        'SIN sincronizar. Queda registrado: el candado de escritura de este proyecto no se ' +
        'vuelve a abrir hasta que haya una mutación real en ClickUp sobre esa(s) tarea(s).',
    );
    return 0;
  }

  // DOS CASOS, DOS FRASES. Antes un solo texto decía "NO hay ninguna mutación registrada" también
  // para la tarea que sí estaba al día y solo tenía código nuevo sin comentar: el agente y el
  // usuario leían que algo había fallado cuando faltaba un paso normal (aviso en omnicanal-api,
  // 17 dic 2026, tarea ClickUp 1dfm34yf4g2).
  const sinRegistro = pendientes.filter((c) => !claimVerified(c));
  const sinAvance = pendientes.filter((c) => claimVerified(c));
  const varias = pendientes.length > 1;
  const renglon = (c) => `  · ${c.task_id} — ${c.title ?? 's/título'} (reclamada ${c.claimed_at})`;
  const texto = [
    '[clickup-flow] Antes de terminar falta poner ClickUp al día. Es un paso normal del protocolo,',
    'no un error: lo detectó el hook que registra las llamadas a ClickUp.',
    '',
    ...(sinRegistro.length
      ? ['Sin ningún registro en ClickUp todavía (ni alta, ni comentario, ni cambio de estado):', ...sinRegistro.map(renglon), '']
      : []),
    ...(sinAvance.length
      ? ['Con código escrito después de su último registro en ClickUp:', ...sinAvance.map(renglon), '']
      : []),
    'Hacé lo que corresponda por MCP, tarea por tarea:',
    '  · Si el trabajo sigue → comentario de avance en esa tarea.',
    `  · Si terminó → estado final + comentario de cierre, y después \`${ctx.cli} release --task-id <id>\`.`,
    `  · Si lo dejás a mitad → \`on hold\` con el motivo, y \`${ctx.cli} release --task-id <id>\`.`,
    `  · Si el reclamo fue un error → \`${ctx.cli} release --task-id <id> --force\`.`,
    // `null`, no `''`: la lista tiene líneas en blanco a propósito y filtrarlas por vacío
    // pegotearía los párrafos.
    varias ? 'El id no es opcional: son varias y ninguna es "la actual". Resolver una no cierra la otra.' : null,
    '',
    'No hace falta anunciárselo al usuario: hacelo y terminá. Si ClickUp no responde, decíselo.',
    `(Se recuerda ${MAX_BLOQUEOS_STOP} veces como máximo; después el turno cierra igual y el proyecto`,
    'queda bloqueado para escribir hasta poner ClickUp al día.)',
  ]
    .filter((l) => l !== null)
    .join('\n');
  return pedirAlAgenteAntesDeCerrar(texto);
}

/**
 * Devolverle al agente una indicación ANTES de que termine el turno, sin bloquear con error.
 *
 * POR QUÉ NO `exit 2`. Claude Code muestra el stderr de un `Stop` que sale con 2 como
 * "Stop hook feedback", y en el chat se lee como una falla aunque solo falte un comentario en
 * ClickUp. `hookSpecificOutput.additionalContext` es el canal que la documentación de hooks da
 * para "feedback que no es un error": el turno sigue y el agente lo recibe igual. La obligación no
 * se debilita: el conteo de `MAX_BLOQUEOS_STOP` y el `sync_failed` de después siguen intactos.
 */
function pedirAlAgenteAntesDeCerrar(texto) {
  const salida = { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: texto } };
  say(JSON.stringify(salida));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// context / status
// ---------------------------------------------------------------------------------------------

function cmdContext(args) {
  const cwd = canonicalProjectKey(args.cwd || process.cwd());
  const { config, ok, error } = loadConfig();
  if (!ok) {
    say(`# clickup-flow — configuración ilegible\n\n${configPath()}\n\n${error}`);
    say('\nCorré `' + CLI_SHOW + ' doctor`, o reinstalá la herramienta.');
    return 1;
  }
  const ctx = buildContext(config, cwd, sessionIdFrom());
  say(renderContext(ctx));
  return 0;
}

function cmdStatus(args) {
  const cwd = canonicalProjectKey(args.cwd || process.cwd());
  const { config, ok, error, existed } = loadConfig();
  if (!ok) {
    err(`config ilegible: ${error}`);
    return 1;
  }
  const ctx = buildContext(config, cwd, sessionIdFrom());
  const lines = [];
  lines.push(`config          ${configPath()}${existed ? '' : ' (no existe todavía)'}`);
  lines.push(`proyecto        ${ctx.cwd}`);
  lines.push(
    `registrado      ${ctx.registered ? `sí (${ctx.matchedBy})` : 'no'}${ctx.excluded ? ' — EXCLUIDO' : ''}`,
  );
  if (ctx.registered && !ctx.excluded) {
    const p = ctx.project;
    lines.push(`modo            ${p.mode}`);
    // `status` es la vista de DIAGNÓSTICO: acá van los cuatro niveles con su id, no la ruta
    // compacta. Cuando algo apunta al lugar equivocado, el id es el dato que se necesita.
    lines.push(`workspace       ${p.workspace_id ?? config.defaults.workspace_id ?? '— FALTA'}`);
    lines.push(`espacio         ${p.space_name ?? '—'} (${p.space_id ?? '—'})`);
    // La carpeta es OPCIONAL en ClickUp: una lista puede colgar directo del espacio. Solo se
    // muestra si existe — una fila vacía diría que falta algo que no falta.
    if (p.folder_id || p.folder_name) {
      lines.push(`carpeta         ${p.folder_name ?? '—'} (${p.folder_id ?? '—'})`);
    }
    lines.push(`lista           ${p.list_name ?? '—'} (${p.list_id ?? '—'})`);
    if (p.mode === MODES.UMBRELLA) lines.push(`paraguas        ${p.umbrella_task_id ?? '— FALTA'}`);
    const rb = roleBehaviour(p, config);
    lines.push(`rol             ${rb.role}${rb.counterpart ? ` · contraparte ${rb.counterpart}` : ' · sin contraparte'}`);
    lines.push(
      `entrega         ${rb.canHandoff ? 'puede parkear para la contraparte' : 'cierra la cadena'}` +
        `${rb.canRequestFromOther ? ' · puede pedir trabajo al otro rol' : ''}`,
    );
  }
  lines.push(
    `identidad       ${
      ctx.identityReady
        ? `${ctx.identity.clickup_user_id} (${ctx.identity.clickup_username ?? 's/n'})`
        : 'SIN RESOLVER'
    }`,
  );
  lines.push(`email de git    ${ctx.gitEmail ?? '—'}`);
  const overridden = Object.keys(ctx.project?.overrides || {});
  lines.push(
    `fechas ${ctx.defaults.use_dates ? 'sí' : 'no'} · prioridades ${
      ctx.defaults.use_priorities ? 'sí' : 'no'
    } · autoasignar ${ctx.defaults.auto_assign ? 'sí' : 'no'} · fin en ${ctx.defaults.end_date_field}` +
      ` · cerradas ${
        (ctx.defaults.search_window_days ?? 30) > 0
          ? `${ctx.defaults.search_window_days}d`
          : 'sin límite'
      }`,
  );
  if (overridden.length) {
    lines.push(`override        ${overridden.join(', ')} (definido en este proyecto)`);
  }
  if (ctx.registered && !ctx.excluded) {
    const st = ctx.statuses;
    lines.push(
      `estados         ${st.todo} / ${st.in_progress} / ${st.on_hold} / ${st.handoff} / ${st.done}` +
        `${st.__recorded ? '' : '   (por defecto, SIN confirmar contra el tablero)'}`,
    );
  }
  lines.push(`candado         ${ctx.defaults.block_writes_without_task ? 'activo' : 'desactivado'}`);
  if (!ctx.claims.length) {
    lines.push('claims          ninguno');
  } else {
    lines.push(`claims          ${ctx.claims.length} activa(s)`);
    for (const c of ctx.claims) {
      lines.push(
        `                ${c.task_id} — ${c.title ?? ''}` +
          `${c.verified_at ? '' : '  (sin evidencia MCP)'}`,
      );
      // El nombre real solo se imprime cuando DIFIERE. Repetirlo cuando coincide convertiría el
      // aviso en ruido, y un aviso que aparece siempre se deja de leer.
      if (claimNameMismatch(c)) {
        lines.push(`                  en ClickUp se llama: ${c.clickup_name}`);
      }
    }
    if (ctx.claims.length > 1) {
      lines.push('                al cerrar, el id es obligatorio: release --task-id <id>');
    }
  }
  // Acá también el motivo va primero: un `status` que abre con "vigente" invita a leer el estado
  // y saltear el alcance, que es justo el error que la exención tiene que hacer difícil.
  if (ctx.exemption.active) {
    lines.push(`exención        "${ctx.exemption.reason}"`);
    lines.push(
      `                cubre ESE trabajo y nada más — le quedan ${restante(ctx.exemption)} de ` +
        `${duracionHoras(ctx.exemption.limitHours)}`,
    );
  } else if (ctx.exemption.expired) {
    lines.push(`exención        VENCIDA — decía: "${ctx.exemption.reason}"`);
  } else if (ctx.exemption.foreign) {
    lines.push(`exención        "${ctx.exemption.reason}"`);
    lines.push('                DE OTRA SESIÓN — re-declarala con el motivo actual, o reclamá tarea');
  }
  if (ctx.defaults.track_time) {
    lines.push(
      `cronómetro      ${
        ctx.timer.running
          ? `CORRIENDO sobre ${ctx.timer.taskId ?? 's/id'} (${ctx.timer.hours.toFixed(1)}h)`
          : 'parado'
      }${ctx.timeTracking.ok ? '' : `   — atribución sin resolver (${ctx.timeTracking.reason})`}`,
    );
  }
  say(lines.join('\n'));
  return 0;
}

// ---------------------------------------------------------------------------------------------
// claim / release / exempt
// ---------------------------------------------------------------------------------------------

function requireRegistered(config, cwd, what) {
  const { entry } = resolveProject(config, cwd);
  if (!entry) {
    err(
      `Este proyecto no está configurado, así que no hay nada que ${what}.\n` +
        'Corré `/clickup-setup` (dentro de Claude Code) o `' + CLI_SHOW + ' project set …`.',
    );
    return null;
  }
  if (entry.mode === MODES.EXCLUDED) {
    err(
      `Este proyecto está EXCLUIDO de ClickUp a propósito${entry.excluded_reason ? ` (${entry.excluded_reason})` : ''}, ` +
        `así que no hay nada que ${what}.`,
    );
    return null;
  }
  // TENER ENTRADA NO ES ESTAR CONFIGURADO, y confundirlos dejaba pasar un proyecto a medio hacer.
  //
  // El guard le crea una entrada `pending` a cada proyecto por el que pregunta: es cómo recuerda
  // que ya lo vio. Eso NO es una decisión del usuario — es lo contrario, es la decisión pendiente.
  // Con el chequeo anterior (`hay entrada` y `no está excluido`) un `claim` procedía contra un
  // proyecto sin `list_id`, sin estados mapeados y sin destino: la tarea no se podía crear en
  // ningún lado, pero el claim quedaba escrito y el candado abierto.
  //
  // Lo encontró el suite, no una lectura: `claim no falló en un proyecto sin configurar`, después
  // de que un test anterior hiciera que el guard preguntara por ese mismo directorio.
  if (!isActive(entry)) {
    err(
      `Este proyecto se vio antes, pero nadie decidió todavía si lleva tareas en ClickUp, así que ` +
        `no hay nada que ${what}.\n` +
        'Decidilo: `/clickup-setup` para configurarlo, o `' + CLI_SHOW + ' project exclude` si no va.',
    );
    return null;
  }
  return entry;
}

function cmdClaim(args) {
  const carpeta = canonicalProjectKey(args.cwd || process.cwd());
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible — corré `' + CLI_SHOW + ' doctor`');
    return 1;
  }
  if (!requireRegistered(config, carpeta, 'reclamar')) return 1;
  // El estado va con la clave del proyecto registrado, la misma que leen los hooks: ver `stateKeyFor`.
  const clave = stateKeyFor(config, carpeta);
  const worktree = worktreeRoot(carpeta);

  const taskId = args['task-id'] || args.task || args._[0];
  if (!taskId) {
    err('Falta --task-id. Uso: clickup-flow claim --task-id <id> --title "<título>" [--role backend|frontend]');
    return 1;
  }

  // ───────────────────────────────────────────────────────────────────────────────────────
  // LA ÚNICA COLISIÓN QUE AMERITA FRENAR: la misma tarea, otra sesión, todavía con vida.
  //
  // EL PRINCIPIO, porque gobierna todo este archivo: **la unidad de exclusión es LA TAREA, no el
  // proyecto.** Dos sesiones sobre tareas DISTINTAS son trabajo en paralelo y no tienen por qué
  // estorbarse — por eso el rechazo del segundo claim se eliminó, y por eso el hook `Stop` exige
  // solo lo propio. Dos sesiones sobre LA MISMA tarea es trabajo duplicado, y eso es exactamente
  // lo que el protocolo existe para evitar.
  //
  // Al quitar aquel rechazo se lo quitó también a este caso, y el resultado medido fue el peor
  // posible: la segunda sesión se quedaba con la tarea EN SILENCIO y le pisaba el título. La
  // primera no se enteraba nunca. Un rechazo demasiado ancho tapaba, de rebote, el único caso
  // que sí había que frenar.
  //
  // TRES CONDICIONES, y las tres hacen falta:
  //   · misma tarea  — distinto id no es colisión, es trabajo en paralelo.
  //   · otra sesión  — reclamar lo propio dos veces es idempotente, no un conflicto.
  //   · con vida     — sin señales por más de `claim_stale_hours`, el archivo dejó de ser prueba
  //                    de que hay alguien. Tratarlo como persona sería tratar un timestamp viejo
  //                    como un compañero.
  //
  // Si alguna de las dos sesiones no se puede identificar, NO se frena. No se puede demostrar que
  // sea otra persona, y fallar cerrado ahí trabaría a alguien por no tener una variable de entorno.
  //
  // Y lo que el código NO puede hacer, que conviene que esté escrito: el usuario habló de "la
  // misma tarea O EL MISMO PROPÓSITO". Acá solo se puede exigir el id. Dos tareas distintas con
  // el mismo alcance son indistinguibles para un candado; eso lo resuelve el Paso 1 del protocolo
  // —buscar antes de crear, comparando por SIGNIFICADO— y es responsabilidad del modelo.
  // ───────────────────────────────────────────────────────────────────────────────────────
  {
    const estado = readState(clave);
    const previo = findClaim(estado, String(taskId));
    const miSesion = sessionIdFrom();
    // Misma regla de dueño que el candado: sesión, y si no alcanza, la carpeta. Ver `claimIsMine`.
    const deOtro = Boolean(previo) && !claimIsMine(previo, miSesion, worktree);
    const { entry } = resolveProject(config, carpeta);
    const horas = effectiveDefaults(config, entry).claim_stale_hours;
    if (previo && deOtro && !claimStale(estado, previo, horas) && !args.force) {
      const desde = claimActivityAt(estado, previo);
      const edad = desde ? (Date.now() - Date.parse(desde)) / 60000 : null;
      err(
        [
          `La tarea ${taskId} ya está reclamada por OTRA sesión en este proyecto.`,
          '',
          `  título:   ${previo.title ?? 's/título'}`,
          `  quién:    ${previo.git_email ?? 's/email'}`,
          `  reclamada: ${previo.claimed_at}`,
          desde && edad !== null
            ? `  última señal de vida: ${desde} (hace ${Math.round(edad)} min)`
            : '  sin señales de vida registradas',
          '',
          'Dos sesiones sobre tareas DISTINTAS no se estorban, y esta herramienta no las frena.',
          'Pero dos sobre LA MISMA tarea es trabajo duplicado, que es justo lo que el protocolo',
          'existe para evitar.',
          '',
          'Antes de seguir, mirá quién la tiene y desde cuándo:',
          '',
          `    clickup_get_task_comments  task_id:"${taskId}"`,
          '',
          'Y planteale al usuario las tres salidas del protocolo — no es la misma tarea (creá una',
          'nueva y vinculala), sí es la misma y la hace igual (sumate a los asignados y dejá un',
          'comentario PARALLEL WORK), o no la hace. Decide el usuario, no vos.',
          '',
          `Si decide seguir igual:  ${cliInvocation(config)} claim --task-id ${taskId} --force`,
          '',
          `(Un claim sin señales por más de ${horas}h deja de contar como que hay alguien encima,`,
          'y se puede tomar sin --force.)',
        ]
          .filter((l) => l !== null)
          .join('\n'),
      );
      return 1;
    }
    if (previo && deOtro && args.force) {
      say(`⚠ Tomando por --force una tarea que tenía OTRA sesión: ${previo.title ?? 's/título'}.`);
      say('  Dejá el comentario PARALLEL WORK en ClickUp, o la otra persona lo descubre en el merge.');
    } else if (previo && deOtro) {
      say(`⚠ Esta tarea la tenía otra sesión (${previo.git_email ?? 's/email'}), sin señales por más de ${horas}h.`);
      say('  Se toma igual. Si esa persona sigue en esto, coordinalo antes de escribir.');
    }
  }

  // ACÁ ESTABA EL RECHAZO ANCHO, y su eliminación es el cambio que este rediseño vino a hacer.
  //
  // Antes, una segunda tarea en el mismo proyecto fallaba pidiendo cerrar la anterior o pausarla
  // en `on hold`. El motivo original era real —dos sesiones se pisaban el ÚNICO claim que cabía
  // en el estado— pero la solución trataba un límite del formato como si fuera una regla del
  // trabajo. Y desequilibraba el tablero: una tarea perfectamente activa terminaba en `on hold`
  // sin estar detenida por nada, solo para que otra pudiera empezar.
  //
  // Ahora caben N. Reclamar dos veces la MISMA tarea no duplica: actualiza la entrada.
  const yaEstaban = activeClaims(readState(clave));
  const otras = yaEstaban.filter((c) => c.task_id !== String(taskId));

  const email = args.email || gitEmail(carpeta);
  const file = addClaim(clave, {
    taskId: String(taskId),
    title: args.title ? String(args.title) : null,
    url: args.url ? String(args.url) : null,
    role: args.role ? String(args.role) : null,
    gitEmail: email,
    // De quién es esta tarea. El hook `Stop` lo usa para no exigirle a una sesión lo de otra.
    session: sessionIdFrom(),
    worktree,
  });

  // Learning the git email here is how a second machine's alias stops looking like a colleague.
  if (email && rememberGitEmail(config, email)) saveConfig(config);

  say(`Tarea ${taskId} reclamada. Escritura desbloqueada.`);
  say(`  claim: ${file}`);

  // Decir qué MÁS hay activo, y decirlo acá, es lo que evita el error que sigue a este comando:
  // trabajar sobre dos y cerrar la que uno recuerde. No es una advertencia, es el inventario.
  if (otras.length) {
    say('');
    say(`Este proyecto ahora lleva ${otras.length + 1} tareas activas a la vez:`);
    for (const o of otras) say(`  · ${o.task_id} — ${o.title ?? 's/título'} (desde ${o.claimed_at})`);
    say(`  · ${taskId} — ${args.title ? String(args.title) : 's/título'} (recién)`);
    say('');
    say('Ninguna bloquea a la otra y ninguna hay que pausar. Pero al cerrar, el id es');
    say(`OBLIGATORIO:  ${cliInvocation(config)} release --task-id <id>`);
  }

  // El claim se verifica con la evidencia que dejó `PostToolUse`, no con lo que diga el llamador.
  // Si el orden fue el natural —crear la tarea por MCP y después registrarla— la evidencia ya
  // está y esto no aparece. Si aparece, es porque se reclamó un id que el harness nunca vio.
  if (!findClaim(readState(clave), String(taskId))?.verified_at) {
    say('');
    say(`⚠ Sin evidencia todavía: el harness no registró ninguna llamada MCP sobre ${taskId}.`);
    say('  Si la tarea ya existe, la próxima mutación (comentario o cambio de estado) la verifica.');
    say('  Si NO existe, creala ahora: el turno no va a poder cerrarse sin eso.');
  }
  return 0;
}

function cmdRelease(args) {
  // `release` tiene que funcionar con el config roto: `loadConfig` degrada a uno vacío, y entonces
  // la clave es la carpeta misma, que es lo que había antes. Ver `stateKeyFor`.
  const cwd = stateKeyFor(loadConfig().config, canonicalProjectKey(args.cwd || process.cwd()));
  const state = readState(cwd);
  const claims = activeClaims(state);
  const pedido = args['task-id'] || args.task || args._[0];

  const inventario = () =>
    claims.map((c) => `  · ${c.task_id} — ${c.title ?? 's/título'} (desde ${c.claimed_at})`);
  // `release` no construye contexto (tiene que funcionar con el config roto), así que la
  // invocación se resuelve acá. `loadConfig` degrada a `{}` y `cliInvocation` a su default.
  const cli = cliInvocation(loadConfig().config);

  if (args.all) {
    const n = clearAllClaims(cwd);
    clearSyncFailed(cwd);
    say(n ? `${n} claim(s) liberado(s).` : 'No había ningún claim.');
    return 0;
  }

  if (!claims.length) {
    // `release --force` sin claim sigue sirviendo para una cosa: saldar una sincronización que
    // quedó fallida. Es la salida "el registro estaba equivocado, no hay nada que sincronizar"
    // que el guard le ofrece al usuario, y sin esto no habría forma de destrabarse.
    if (args.force && state.sync_failed.length) {
      clearSyncFailed(cwd);
      say('Sincronización pendiente descartada por --force. El candado vuelve a la normalidad.');
      return 0;
    }
    say('No había ningún claim.');
    return 0;
  }

  // ESTA ES LA REGLA QUE EVITA CERRAR LA TAREA EQUIVOCADA, y es la razón de todo el rediseño.
  //
  // Con dos o más tareas activas, `release` sin id NO elige ninguna. No la más reciente, no la
  // primera, no "la actual". El pedido fue explícito: que terminar la tarea A nunca toque la B
  // por haber sido la última. Cualquier default acá produce exactamente ese error, y lo produce
  // en silencio — el comando reportaría éxito habiendo cerrado la que no era.
  //
  // Con UNA sola activa no hay ambigüedad posible, así que ahí el id sigue siendo opcional.
  if (!pedido && claims.length > 1) {
    err(
      [
        `Hay ${claims.length} tareas reclamadas en este proyecto y no dijiste cuál soltar.`,
        '',
        ...inventario(),
        '',
        'No elijo por vos: no existe "la última" ni "la actual". Soltar la equivocada dejaría',
        'una tarea abierta en ClickUp sin nadie encima y cerraría una que seguía en curso, y el',
        'comando te diría que salió bien.',
        '',
        `    ${cli} release --task-id <id>`,
        '',
        `Para soltarlas todas de una:  ${cli} release --all`,
      ].join('\n'),
    );
    return 1;
  }

  const current = pedido ? findClaim(state, pedido) : claims[0];

  if (!current) {
    const carpeta = canonicalProjectKey(args.cwd || process.cwd());
    const reclamoMalGuardado = carpeta !== cwd && Boolean(findClaim(readState(carpeta), pedido));
    err(
      [
        `No hay ningún claim para ${pedido} en este proyecto.`,
        '',
        'Lo que SÍ está reclamado acá:',
        ...inventario(),
        '',
        'Si esa tarea es de otro proyecto, corré el release desde su carpeta.',
        // Versiones anteriores guardaban el reclamo bajo la carpeta del worktree; `gc` lo mueve.
        reclamoMalGuardado
          ? `Está guardada bajo esta carpeta por una versión anterior: corré \`${cli} gc\` y repetí el release.`
          : null,
      ]
        .filter((linea) => linea !== null)
        .join('\n'),
    );
    return 1;
  }

  // No se suelta una tarea dejando el cronómetro corriendo.
  //
  // Es el modo de fallo clásico del time tracking, y no hace falta imaginarlo: se cierra la
  // tarea, el reloj queda andando, y a la mañana siguiente hay catorce horas cargadas en un
  // trabajo de dos. Nadie las corrige, porque para cuando se ven ya nadie se acuerda.
  //
  // Solo mira los relojes que ESTA herramienta vio arrancar (ver `timerStatus`): si el hook nunca
  // corrió no hay nada anotado y esto no se dispara nunca, que es el fallo abierto correcto.
  const reloj = timerStatus(state);
  // Solo traba el reloj DE ESTA TAREA.
  //
  // ClickUp lleva un único cronómetro por persona, así que con dos tareas activas el reloj puede
  // ser de la otra. Antes esto miraba `reloj.running` a secas y el resultado era el bloqueo
  // cruzado en su forma más confusa: cerrar la tarea A fallaba pidiendo parar un reloj que
  // pertenecía a la B, o sea pedía interrumpir trabajo en curso para poder cerrar otra cosa.
  //
  // Un reloj sin `task_id` (arrancado fuera de Claude Code y reconciliado acá) se trata como
  // propio: no se puede demostrar que sea ajeno, y el olvido es el fallo caro.
  const relojDeEstaTarea = !reloj.taskId || reloj.taskId === current.task_id;
  const relojMio = reloj.running && relojDeEstaTarea;
  if (relojMio && !args.force) {
    err(
      [
        `No se puede soltar ${current.task_id}: el cronómetro de ClickUp sigue CORRIENDO.`,
        '',
        `  arrancado:  ${reloj.startedAt}`,
        `  sobre:      ${reloj.taskId ?? current.task_id}`,
        `  lleva:      ${reloj.hours.toFixed(1)}h`,
        '',
        'Pará el reloj antes de cerrar, con la descripción de qué se hizo:',
        '',
        '    clickup_stop_time_tracking  description:"<qué se hizo>"',
        '',
        'Si el reloj ya lo paraste por fuera de Claude Code (la app, el móvil), reconciliá el',
        'registro local y volvé a soltar:  clickup-flow timer clear',
        '',
        `Si preferís soltar igual y dejarlo corriendo a propósito:  release --task-id ${current.task_id} --force`,
      ].join('\n'),
    );
    return 1;
  }

  // No se suelta una tarea de la que el harness nunca vio una mutación.
  //
  // Este es el chequeo que convierte el cierre en algo verificado en vez de anunciado. El hook
  // `PostToolUse` registra cada escritura al MCP de ClickUp con el id que devolvió la
  // herramienta; si para esta tarea no hay ninguna posterior al claim, entonces se reclamó, se
  // trabajó, y el tablero quedó exactamente igual que antes. Soltar el claim ahí borraría la
  // única evidencia de que ese trabajo pasó.
  //
  // `--force` existe porque hay un caso legítimo —el claim fue un error— y porque un candado sin
  // salida documentada es un candado que se saltea por afuera.
  // Misma válvula que en el `stop-hook`: si el mecanismo de evidencia nunca funcionó, negarse a
  // soltar solo trabaría el proyecto sin motivo. Se suelta, avisando fuerte.
  const salud = evidenceHealth();
  if (!hasMcpEvidence(state, current.task_id, current.claimed_at) && !salud.everSeen) {
    removeClaim(cwd, current.task_id);
    clearSyncFailed(cwd, current.task_id);
    say(`Claim liberado (${current.task_id ?? 's/id'}).`);
    say('');
    say('⚠ Se soltó SIN verificar, y no por culpa tuya: el hook `PostToolUse` que registra las');
    say('  mutaciones de ClickUp nunca corrió en esta instalación, así que no hay con qué');
    say('  verificar. Revisá `' + CLI_SHOW + ' doctor` — el matcher probablemente no coincide con el');
    say('  nombre de las herramientas de tu conector.');
    // Qué sigue abierto se dice en TODAS las salidas de `release`, no solo en la normal. Soltar
    // una de dos y no enterarse de que la otra sigue viva es justo el descuido a evitar.
    for (const c of activeClaims(readState(cwd))) {
      say(`  · sigue activa: ${c.task_id} — ${c.title ?? 's/título'}`);
    }
    return 0;
  }

  if (!hasMcpEvidence(state, current.task_id, current.claimed_at) && !args.force) {
    err(
      [
        `No se puede soltar ${current.task_id}: no hay NINGUNA mutación de ClickUp registrada`,
        'para esa tarea desde que se reclamó.',
        '',
        `  reclamada:      ${current.claimed_at}`,
        `  mutaciones MCP: ninguna sobre ${current.task_id}`,
        '',
        'Esto no es una sospecha del modelo: el hook `PostToolUse` mira el resultado real de cada',
        'llamada al MCP de ClickUp, y sobre esta tarea no vio ninguna. Si se soltara así, el',
        'tablero quedaría sin rastro de este trabajo.',
        '',
        'Cerrala de verdad primero — estado final y comentario de cierre por MCP — y volvé a',
        'correr `release`. El registro se actualiza solo.',
        '',
        `Si el claim fue un error y no hay nada que cerrar en ClickUp:  release --task-id ${current.task_id} --force`,
      ].join('\n'),
    );
    return 1;
  }

  const sinEvidencia = !hasMcpEvidence(state, current.task_id, current.claimed_at);
  removeClaim(cwd, current.task_id);
  // Se salda SOLO la deuda de esta tarea. Las otras siguen bloqueando, que es lo correcto.
  clearSyncFailed(cwd, current.task_id);
  // El cronómetro ya parado no le sirve a nadie: se limpia con el claim. Si sigue corriendo
  // (solo posible con --force) se DEJA anotado, para que el próximo `timer status` lo diga.
  // Y si el reloj es de OTRA tarea, no se toca: sigue siendo trabajo en curso de alguien.
  if (!reloj.running && relojDeEstaTarea) clearTimer(cwd);

  const quedan = activeClaims(readState(cwd));
  say(
    quedan.length
      ? `Claim liberado (${current.task_id ?? 's/id'}). Quedan ${quedan.length} tarea(s) activa(s), ` +
          'así que el candado sigue abierto.'
      : `Claim liberado (${current.task_id ?? 's/id'}). El candado vuelve a pedir tarea.`,
  );
  for (const c of quedan) say(`  · sigue activa: ${c.task_id} — ${c.title ?? 's/título'}`);
  if (relojMio) {
    say(`⚠ El cronómetro quedó corriendo sobre ${reloj.taskId ?? current.task_id}. Paralo vos.`);
  } else if (reloj.running) {
    say(`⏱ Sigue corriendo el cronómetro de ${reloj.taskId}, que es otra tarea. No lo toqué.`);
  }
  if (sinEvidencia) {
    say('⚠ Se soltó con --force SIN evidencia de ninguna mutación en ClickUp.');
    say('  Si esa tarea existe, quedó abierta y sin el registro de este trabajo.');
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// timer — el cronómetro, y de quién son las horas
// ---------------------------------------------------------------------------------------------

/** Las tres formas de no poder arrancar el reloj, dichas para un humano. */
function explicarAtribucion(config, verdict) {
  const mio = config?.identity?.clickup_user_id ?? '<sin resolver>';
  if (verdict.reason === 'identity') {
    return [
      'Todavía no sabemos quién sos en ClickUp, y el reloj corre a nombre del dueño del token —',
      'no de quien ejecuta. Sin tu id no hay contra qué comparar, así que no se puede saber si',
      'esas horas serían tuyas o de otra persona.',
      '',
      'Resolvé tu identidad primero:',
      '',
      '    clickup-flow identity set --id <id> --email <email> --confirmed',
    ].join('\n');
  }
  if (verdict.reason === 'unchecked') {
    return [
      'Falta verificar de quién es el token de este conector.',
      '',
      'Las herramientas de tiempo del MCP no reciben un asignado: el reloj corre SIEMPRE para el',
      'dueño del token OAuth, no para quien ejecuta. Si no son la misma persona, tus horas se le',
      'cargan a otro y no falla nada — se descubre semanas después mirando un reporte.',
      '',
      'Desde Claude Code, resolvé `clickup_resolve_assignees(["me"])` y registrá lo que devuelva:',
      '',
      '    clickup-flow timer verify --user-id <el id que devolvió "me">',
    ].join('\n');
  }
  return [
    `El token de este conector NO es tuyo: "me" resuelve a ${verdict.tokenUserId}, y vos sos ${mio}.`,
    '',
    'El cronómetro queda DESACTIVADO en esta máquina, a propósito. Cada hora que registres se le',
    `cargaría a ${verdict.tokenUserId} — es el mismo agujero que ya prohibimos para asignar con`,
    '"me", pero sobre datos de facturación, y en silencio.',
    '',
    'La salida real es conectar TU cuenta de ClickUp en claude.ai (Settings → Connectors) y',
    'volver a verificar. Si el conector es una cuenta de integración compartida, el tiempo hay',
    'que cargarlo desde la app de ClickUp de cada persona.',
  ].join('\n');
}

function cmdTimer(args) {
  const cwd = canonicalProjectKey(args.cwd || process.cwd());
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible — corré `' + CLI_SHOW + ' doctor`');
    return 1;
  }
  const sub = String(args._[0] ?? 'status');

  if (sub === 'verify') {
    const id = args['user-id'] || args.id;
    if (!id || !String(id).trim()) {
      err(
        [
          'Falta --user-id, y es el dato entero de este comando.',
          '',
          'Desde Claude Code: `clickup_resolve_assignees(["me"])`. Eso devuelve el id del DUEÑO',
          'DEL TOKEN, que es a quien se le van a cargar las horas. Registralo acá:',
          '',
          '    clickup-flow timer verify --user-id <ese id>',
        ].join('\n'),
      );
      return 1;
    }
    config.identity.token_user_id = String(id).trim();
    config.identity.token_checked_at = new Date().toISOString();
    saveConfig(config);

    const verdict = timeTrackingReady(config);
    if (verdict.ok) {
      say(`✓ El token de este conector es tuyo (${verdict.tokenUserId}).`);
      say('  El cronómetro puede usarse: las horas se registran a tu nombre.');
      return 0;
    }
    err(explicarAtribucion(config, verdict));
    return 1;
  }

  if (sub === 'clear') {
    // La misma clave que usan los hooks al anotar el cronómetro: ver `stateKeyFor`.
    const had = clearTimer(stateKeyFor(config, cwd));
    say(
      had
        ? 'Registro local del cronómetro borrado. Ojo: esto NO para el reloj en ClickUp.'
        : 'No había ningún cronómetro registrado.',
    );
    if (had) say('  Si quedó corriendo de verdad, paralo con `clickup_stop_time_tracking`.');
    return 0;
  }

  if (sub !== 'status') {
    err(`Subcomando desconocido: ${sub}. Uso: clickup-flow timer [status|verify|clear]`);
    return 1;
  }

  const ctx = buildContext(config, cwd, sessionIdFrom());
  const verdict = timeTrackingReady(config);
  const salud = timerHealth();
  const reloj = timerStatus(readState(ctx.matchedKey || ctx.cwd));

  say(`proyecto        ${ctx.cwd}`);
  say(`tiempo          ${ctx.defaults.track_time ? 'se registra en este proyecto' : 'no se registra acá'}`);
  say(
    `atribución      ${verdict.ok ? `verificada (${verdict.tokenUserId})` : `SIN RESOLVER (${verdict.reason})`}`,
  );
  say(`hook            ${salud.everSeen ? `armado (${salud.count} eventos)` : 'nunca corrió'}`);
  if (reloj.running) {
    say(`cronómetro      CORRIENDO sobre ${reloj.taskId ?? 's/id'} desde hace ${reloj.hours.toFixed(1)}h`);
  } else {
    say('cronómetro      parado');
  }
  if (!verdict.ok) {
    say('');
    say(explicarAtribucion(config, verdict));
  }
  return 0;
}

function cmdExempt(args) {
  const carpeta = canonicalProjectKey(args.cwd || process.cwd());
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible — corré `' + CLI_SHOW + ' doctor`');
    return 1;
  }
  // La misma clave que lee el candado. Ver `stateKeyFor`.
  const cwd = stateKeyFor(config, carpeta);
  if (args.clear) {
    const had = clearExemption(cwd);
    say(had ? 'Exención borrada.' : 'No había exención.');
    return 0;
  }
  if (!requireRegistered(config, cwd, 'exceptuar')) return 1;

  const reason = args.reason || args._.join(' ');
  if (!reason || !String(reason).trim()) {
    err(
      'Falta --reason, y no es un trámite: la exención existe para que quede DICHO por qué este ' +
        'trabajo no amerita tarea.\n' +
        '  clickup-flow exempt --reason "<motivo concreto>"',
    );
    return 1;
  }
  const porDefecto = config.defaults.exemption_hours ?? DEFAULT_EXEMPTION_HOURS;
  const pedidas = Number.parseFloat(args.hours ?? porDefecto);
  const { hours, clamped } = clampExemptionHours(pedidas, porDefecto);
  setExemption(cwd, reason, hours);
  if (clamped) {
    say(
      `Pediste ${pedidas}h y quedó acotada a ${MAX_EXEMPTION_HOURS}h, que es el techo. Por encima ` +
        'de eso la respuesta correcta no es una exención más larga: es una tarea.',
    );
  }
  say(`Exención declarada por ${duracionHoras(hours)}: ${String(reason).trim()}`);
  // Decirlo AL DECLARAR, y no sólo cuando bloquea. Quien declara una exención está eligiendo un
  // alcance, y el alcance incluye "hasta que termine esta sesión" — enterarse de eso recién
  // cuando el candado te frena es enterarse tarde.
  say('Vale para ESTE trabajo y para ESTA sesión: en otra hay que volver a declararla.');
  say('No la uses para saltear la búsqueda en ClickUp — eso es justo lo que produce duplicados.');
  return 0;
}

// ---------------------------------------------------------------------------------------------
// identity
// ---------------------------------------------------------------------------------------------

function cmdIdentity(args) {
  const sub = args._[0] ?? 'show';
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible — corré `' + CLI_SHOW + ' doctor`');
    return 1;
  }

  if (sub === 'show') {
    const i = config.identity;
    say(
      [
        `clickup_user_id  ${i.clickup_user_id ?? '— SIN RESOLVER'}`,
        `clickup_email    ${i.clickup_email ?? '—'}`,
        `clickup_username ${i.clickup_username ?? '—'}`,
        `confirmado       ${i.confirmed ? 'sí' : 'NO'}`,
        `resuelto vía     ${i.resolved_via ?? '—'} ${i.resolved_at ?? ''}`,
        `emails de git    ${(i.git_emails ?? []).join(', ') || '—'}`,
        i.pending_query ? `dato del install ${i.pending_query}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    return identityReady(config) ? 0 : 1;
  }

  if (sub === 'set') {
    const id = args.id;
    if (!id) {
      err(
        'Falta --id (el id NUMÉRICO del miembro de ClickUp).\n' +
          'Sacalo con clickup_get_workspace_members o clickup_find_member_by_name, CONFIRMALO con\n' +
          'el usuario, y recién entonces guardalo. Nunca uses "me": resuelve al dueño del token.',
      );
      return 1;
    }
    if (!/^\d+$/.test(String(id).trim())) {
      err(
        `--id tiene que ser numérico, llegó "${id}". Si eso es un email o un nombre, resolvelo ` +
          'primero contra el workspace: guardar un id inválido produce asignaciones que fallan en ' +
          'silencio.',
      );
      return 1;
    }
    // `resolved_at` responde DESDE CUÁNDO esta identidad es la buena. Re-confirmar el mismo id
    // no es una resolución nueva, así que volver a sellarlo borraría ese dato sin ganar nada.
    const idNuevo = String(id).trim() !== String(config.identity.clickup_user_id ?? '');
    config.identity.clickup_user_id = String(id).trim();
    if (args.email) config.identity.clickup_email = String(args.email).trim();
    if (args.name) config.identity.clickup_username = String(args.name).trim();
    config.identity.confirmed = truthy(args.confirmed, true);
    config.identity.resolved_via = args.via ? String(args.via) : 'mcp';
    if (idNuevo || !config.identity.resolved_at) {
      config.identity.resolved_at = new Date().toISOString();
    }
    delete config.identity.pending_query;

    const email = gitEmail(canonicalProjectKey(args.cwd || process.cwd()));
    if (email) rememberGitEmail(config, email);

    saveConfig(config);
    say(
      `Identidad guardada: ${config.identity.clickup_user_id}` +
        `${config.identity.clickup_username ? ` (${config.identity.clickup_username})` : ''}` +
        `${config.identity.confirmed ? ' — confirmada' : ' — SIN CONFIRMAR'}`,
    );
    if (!config.identity.confirmed) {
      say('Sin confirmar significa: no asignes con esto sin preguntarle al usuario primero.');
    }
    return 0;
  }

  err(`Subcomando desconocido: identity ${sub}. Usá "show" o "set".`);
  return 1;
}

function cmdTeam(args) {
  const sub = args._[0] ?? 'list';
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible');
    return 1;
  }

  if (sub === 'list') {
    const entries = Object.entries(config.team ?? {});
    if (!entries.length) {
      say('Sin compañeros mapeados. Solo hace falta si asignás tareas a otra gente.');
      return 0;
    }
    for (const [email, v] of entries) {
      say(
        `${email.padEnd(34)} ${String(v.clickup_id ?? '—').padEnd(12)} ${v.name ?? '—'}` +
          `${v.confirmed ? '' : '   ⚠ SIN CONFIRMAR'}`,
      );
    }
    return 0;
  }

  if (sub === 'add') {
    const gitE = args['git-email'];
    const id = args['clickup-id'] || args.id;
    if (!gitE || !id) {
      err('Uso: clickup-flow team add --git-email <email> --clickup-id <id> --name "<nombre>" [--confirmed]');
      return 1;
    }
    if (!/^\d+$/.test(String(id).trim())) {
      err(`--clickup-id tiene que ser numérico, llegó "${id}".`);
      return 1;
    }
    config.team = config.team ?? {};
    config.team[String(gitE).trim().toLowerCase()] = {
      clickup_id: String(id).trim(),
      name: args.name ? String(args.name) : null,
      clickup_email: args['clickup-email'] ? String(args['clickup-email']) : null,
      confirmed: truthy(args.confirmed, false),
      note: args.note ? String(args.note) : null,
      added_at: new Date().toISOString(),
    };
    saveConfig(config);
    const conf = truthy(args.confirmed, false);
    say(`Mapeo guardado para ${gitE} → ${id}${conf ? ' (confirmado)' : ''}`);
    if (!conf) {
      say(
        '⚠ Quedó SIN CONFIRMAR. `confirmado: false` no es "casi sí": significa que el mapeo lo ' +
          'dedujo un agente y nadie lo validó. No le asignes nada sin preguntar — una asignación ' +
          'al colega equivocado no falla, no avisa, y se descubre semanas después.',
      );
    }
    return 0;
  }

  err(`Subcomando desconocido: team ${sub}. Usá list | add.`);
  return 1;
}

// ---------------------------------------------------------------------------------------------
// project
// ---------------------------------------------------------------------------------------------

/** Subcomandos de `project` que registran una DECISIÓN sobre el repo, no sobre la carpeta. */
const PROJECT_DECISION_SUBCOMMANDS = new Set(['set', 'exclude', 'adopt']);
/** Subcomandos que tocan la pregunta PENDIENTE: van donde el guard la busca. */
const PROJECT_PENDING_SUBCOMMANDS = new Set(['snooze', 'skip']);

function cmdProject(args) {
  const sub = args._[0] ?? 'show';
  const carpeta = canonicalProjectKey(args.cwd || process.cwd());
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible');
    return 1;
  }
  // Desde un worktree enlazado, la decisión se registra en el checkout principal: ver
  // `decisionKeyFor`. El resto de los subcomandos trabaja sobre la carpeta tal cual.
  let cwd = carpeta;
  if (PROJECT_DECISION_SUBCOMMANDS.has(sub)) cwd = decisionKeyFor(carpeta);
  if (PROJECT_PENDING_SUBCOMMANDS.has(sub)) cwd = pendingKeyFor(resolveProject(config, carpeta), carpeta);
  if (cwd !== carpeta && mainCheckoutOf(carpeta) === cwd) {
    say(`(${carpeta} es un worktree de ${cwd}: se registra en el repo, y sus worktrees lo heredan.)`);
  }

  if (sub === 'list') {
    const entries = Object.entries(config.projects ?? {});
    if (!entries.length) {
      say('Ningún proyecto registrado todavía.');
      return 0;
    }
    for (const [key, p] of entries) {
      const where =
        p.mode === MODES.EXCLUDED
          ? `excluido${p.excluded_reason ? ` — ${p.excluded_reason}` : ''}`
          : p.mode === MODES.UMBRELLA
            ? `paraguas ${p.umbrella_task_id ?? '—'} en ${formatListPath(p)}`
            : formatListPath(p);
      say(`${String(p.mode).padEnd(9)} ${key}\n          ${where}`);
    }
    return 0;
  }

  if (sub === 'show') {
    const { entry, matchedBy, matchedKey } = resolveProject(config, cwd);
    if (!entry) {
      say(`Sin configurar: ${cwd}`);
      return 1;
    }
    say(`# ${matchedKey}${matchedBy !== 'path' ? ` (resuelto por ${matchedBy})` : ''}`);
    say(JSON.stringify(entry, null, 2));
    return 0;
  }

  if (sub === 'snooze') {
    const dias = Number(args.days) > 0 ? Number(args.days) : (config.defaults?.snooze_days ?? 7);
    const previa = config.projects?.[cwd] ?? {};
    markPending(config, cwd, {
      snoozed_until: new Date(Date.now() + dias * 86_400_000).toISOString(),
      ask_count: previa.ask_count ?? 0,
    });
    saveConfig(config);
    say(`Pospuesto ${dias} día(s): ${cwd}`);
    say('El candado queda abierto y no se vuelve a preguntar en ese plazo.');
    return 0;
  }

  if (sub === 'skip') {
    // "Ahora no", dicho por una persona. No registra ninguna decisión: libera el resto de la
    // solicitud en curso y en la próxima se vuelve a preguntar. Lo arma acá y lo engancha el
    // guard en la próxima escritura de esta sesión (este comando no conoce el id de la
    // solicitud: corre en el Bash del agente).
    const resuelto = resolveProject(config, carpeta);
    if (resuelto.status === 'active' || resuelto.status === 'excluded') {
      say(`Este proyecto ya está decidido (${resuelto.status}): no hay pregunta que posponer.`);
      return 0;
    }
    markPending(config, cwd, {
      skip_armed: { session: sessionIdFrom(), at: new Date().toISOString() },
    });
    saveConfig(config);
    say(`"Ahora no" registrado para el resto de esta solicitud: ${cwd}`);
    say('No queda ninguna decisión guardada: en la próxima solicitud se vuelve a preguntar.');
    return 0;
  }

  if (sub === 'adopt') {
    // Adoptar es copiar el DESTINO de un proyecto ya configurado, no inventarlo. Es la salida
    // rápida del descubrimiento por organización: cuando el repo nuevo pertenece al mismo `org`
    // que otro ya resuelto, el destino correcto casi siempre es el mismo, y preguntarlo campo por
    // campo otra vez es la fricción que hacía que nadie configurara el segundo proyecto.
    let plantillaKey = args.like ? canonicalProjectKey(String(args.like)) : null;

    if (!plantillaKey) {
      const sug = suggestFromOrg(config, cwd);
      if (sug.length === 1) {
        plantillaKey = sug[0].key;
      } else if (sug.length > 1) {
        err('Hay varios proyectos de la misma organización. Elegí uno con --like:');
        for (const { key, entry } of sug) err(`  --like "${key}"   → ${formatListPath(entry)}`);
        return 1;
      } else {
        err('Falta --like <ruta de un proyecto ya configurado>. `project list` muestra cuáles hay.');
        return 1;
      }
    }

    // Desde un worktree la clave es la del checkout principal: si ese es la plantilla, el repo ya
    // tiene destino y "adoptarlo" solo lo marcaría como copia de sí mismo.
    if (plantillaKey === cwd) {
      say(`${cwd} ya es el proyecto plantilla: no hay nada que adoptar.`);
      return 0;
    }

    const plantilla = config.projects?.[plantillaKey];
    if (!plantilla) {
      err(`No hay ningún proyecto registrado en ${plantillaKey}. \`project list\` muestra los que hay.`);
      return 1;
    }
    if (!isActive(plantilla)) {
      err(`\`${plantillaKey}\` está en estado \`${plantilla.mode}\`: no tiene un destino que copiar.`);
      return 1;
    }

    // Se copia SOLO el destino y las convenciones del tablero. Rol y contraparte NO: son
    // propiedades de este proyecto en la cadena de entrega, no del lugar donde viven las tareas,
    // y heredarlas silenciosamente crearía handoffs hacia contrapartes que no le corresponden.
    const heredables = [
      'mode',
      'workspace_id',
      'space_id',
      'space_name',
      'folder_id',
      'folder_name',
      'list_id',
      'list_name',
      'statuses',
      'umbrella_task_id',
    ];
    const patch = {};
    for (const k of heredables) if (plantilla[k] !== undefined) patch[k] = plantilla[k];
    // Los overrides también: idioma, público, campo de fecha de fin. Antes no se copiaban y cada
    // proyecto adoptado escribía en ClickUp con el idioma global (inglés) aunque la plantilla
    // dijera español: medido el 17 dic 2026 en diez workspaces de Orca adoptados así. Los que
    // este proyecto ya tuviera mandan sobre los heredados.
    const overridesPropios = config.projects?.[cwd]?.overrides ?? {};
    const overridesHeredados = plantilla.overrides ?? {};
    if (Object.keys(overridesHeredados).length || Object.keys(overridesPropios).length) {
      patch.overrides = { ...overridesHeredados, ...overridesPropios };
    }
    patch.adopted_from = plantillaKey;
    patch.snoozed_until = null;

    const entry = upsertProject(config, cwd, patch);
    saveConfig(config);
    say(`Proyecto adoptado desde ${plantillaKey}: ${entry.path}`);
    say(`Modo ${entry.mode} · ${formatListPath(entry)}`);
    const efectivos = effectiveDefaults(config, entry);
    say(`Idioma ${efectivos.language ?? 'en'} · público ${efectivos.audience ?? 'both'}`);
    const estiloSinDecidirAdopt = avisoEstiloSinDecidir(entry, efectivos);
    if (estiloSinDecidirAdopt) {
      say('');
      say(`⚠ ${estiloSinDecidirAdopt}`);
    }
    if (entry.mode === MODES.UMBRELLA && entry.umbrella_task_id === plantilla.umbrella_task_id) {
      say('');
      say(
        `OJO: heredó la tarea paraguas \`${entry.umbrella_task_id}\` del proyecto plantilla. Si este ` +
          'proyecto necesita la suya, cambiala con `project set --umbrella-task-id <id>`.',
      );
    }
    return 0;
  }

  if (sub === 'exclude') {
    // `excluded_at` responde DESDE CUÁNDO está excluido. Volver a excluir algo ya excluido no es
    // una exclusión nueva: re-sellarlo perdería la fecha original sin aportar nada.
    const yaExcluido = config.projects?.[cwd]?.mode === MODES.EXCLUDED;
    const desde = yaExcluido ? config.projects[cwd].excluded_at : null;
    const entry = upsertProject(config, cwd, {
      mode: MODES.EXCLUDED,
      excluded_reason: args.reason ? String(args.reason) : 'el usuario eligió no usar ClickUp acá',
      excluded_at: desde || new Date().toISOString(),
    });
    saveConfig(config);
    dropState(cwd);
    say(`Proyecto EXCLUIDO de ClickUp: ${entry.path}`);
    say('No se vuelve a preguntar, y el candado de escritura queda abierto en esta carpeta.');
    return 0;
  }

  if (sub === 'add-remote') {
    // Un repo que vive en dos remotes (un fork, un mirror, un cambio de organización) es UN
    // proyecto. Sin el alias, el clon del otro remote pregunta de nuevo o guarda su estado aparte.
    const remote = args.remote && args.remote !== true ? normaliseRemote(args.remote) : '';
    if (!remote) {
      err('Falta --remote <url>: la URL del otro remote, como la muestra `git remote -v`.');
      return 1;
    }
    const { entry, matchedKey } = resolveProject(config, cwd);
    if (!entry || !matchedKey) {
      err(`Esta carpeta no está registrada: ${cwd}. Configurala primero con /clickup-setup.`);
      return 1;
    }
    const aliases = Array.isArray(entry.git_remote_aliases) ? entry.git_remote_aliases : [];
    if (remote === entry.git_remote || aliases.includes(remote)) {
      say(`Ya estaba: ${remote} → ${matchedKey}`);
      return 0;
    }
    entry.git_remote_aliases = [...aliases, remote];
    entry.updated_at = new Date().toISOString();
    saveConfig(config);
    say(`Alias agregado: ${remote} → ${matchedKey}`);
    say('Los clones y worktrees con ese remote usan este proyecto y su estado.');
    return 0;
  }

  if (sub === 'forget') {
    // Sin entrada propia, la de su repo: desde un worktree, `set`, `exclude` y `adopt` registran
    // la decisión en el checkout principal, y olvidarla tiene que encontrarla ahí.
    const propia = canonicalProjectKey(cwd);
    const key = config.projects?.[propia] ? propia : decisionKeyFor(cwd);
    if (key !== propia) say(`Esta carpeta es un worktree: se olvida la decisión de su repo (${key}).`);
    if (!config.projects?.[key]) {
      err(`No hay entrada exacta para ${key}. \`project list\` muestra las que hay.`);
      return 1;
    }
    delete config.projects[key];
    saveConfig(config);
    dropState(key);
    say(`Entrada borrada: ${key}. La próxima sesión va a volver a preguntar.`);
    return 0;
  }

  if (sub === 'set') {
    const mode = String(args.mode ?? '').trim();
    if (![MODES.TASKS, MODES.UMBRELLA].includes(mode)) {
      err(`--mode tiene que ser "${MODES.TASKS}" o "${MODES.UMBRELLA}" (para excluir: project exclude).`);
      return 1;
    }
    // Obligatorio solo si el proyecto no tiene ya una lista: en una reconfiguración parcial
    // (cambiar el rol, por ejemplo) no hay que repetir lo que ya está guardado.
    const listaPrevia = config.projects?.[cwd]?.list_id;
    if (!args['list-id'] && !listaPrevia) {
      err('Falta --list-id: es donde se crean las tareas. Sin eso el protocolo no puede operar.');
      return 1;
    }

    // `--handoff` quedó reemplazado por `--role`, que además tiene DIRECCIÓN. Ignorarlo en
    // silencio sería peor que fallar: quien lo pase cree que configuró algo que no configuró.
    if (args.handoff !== undefined) {
      err(
        '--handoff ya no existe: fue reemplazado por --role, que además dice la DIRECCIÓN de la\n' +
          'entrega.\n\n' +
          '  --role backend    entrega hacia adelante (con --counterpart, puede parkear)\n' +
          '  --role frontend   consume lo que el otro dejó listo; cierra la cadena\n' +
          '  --role fullstack  hace las dos puntas; sin entregas entre proyectos',
      );
      return 1;
    }
    if (mode === MODES.UMBRELLA && !args['umbrella-task-id'] && !config.projects?.[cwd]?.umbrella_task_id) {
      err(
        'El modo "umbrella" necesita --umbrella-task-id: la tarea principal de la que cuelgan las ' +
          'subtareas. Si no existe todavía, creala en ClickUp primero.',
      );
      return 1;
    }

    // El ROL decide la dirección de las entregas. Sin rol el protocolo no puede saber si al
    // cerrar hay que parkear para otro o cerrar del todo, ni cuál es la bandeja de entrada.
    const roleArg = args.role === undefined ? ROLES.FULLSTACK : String(args.role).trim();
    const role = roleArg;
    if (![ROLES.BACKEND, ROLES.FRONTEND, ROLES.FULLSTACK].includes(role)) {
      err(
        `--role: "${ROLES.BACKEND}" | "${ROLES.FRONTEND}" | "${ROLES.FULLSTACK}". Llegó "${roleArg}".\n\n` +
          `  ${ROLES.BACKEND}    entrega hacia adelante; su bandeja es el backlog\n` +
          `  ${ROLES.FRONTEND}   consume lo que el backend dejó listo; cierra la cadena\n` +
          `  ${ROLES.FULLSTACK}  hace las dos puntas; no hay entregas entre proyectos`,
      );
      return 1;
    }

    // La contraparte es lo que evita la tarea que espera a nadie: un backend sin frontend
    // registrado NO puede parkear en el estado de handoff (ver roleBehaviour en config.mjs).
    const limpiaContraparte =
      args.counterpart !== undefined &&
      ['none', ''].includes(String(args.counterpart).trim().toLowerCase());
    if (args.counterpart && !limpiaContraparte) {
      const cp = canonicalProjectKey(args.counterpart);
      if (cp === cwd) {
        err('--counterpart no puede ser este mismo proyecto.');
        return 1;
      }
      if (role === ROLES.FULLSTACK) {
        err(
          'Un proyecto `fullstack` no tiene contraparte: hace las dos puntas. Si entrega trabajo a ' +
            'otro repositorio, su rol es `backend` o `frontend`.',
        );
        return 1;
      }
      if (!config.projects?.[cp]) {
        say(
          `⚠ La contraparte \`${cp}\` no está registrada todavía. Se guarda igual, pero hasta que ` +
            'lo esté el protocolo no va a poder nombrarla ni verificar su rol.',
        );
      }
    }

    // Solo se incluyen los campos que el llamador PASÓ.
    //
    // La versión anterior armaba el patch completo, con `null` donde el flag faltaba, y
    // `upsertProject` hace `{...previo, ...patch}`: un flag omitido BORRABA el valor guardado.
    // Cambiar solo el rol de un proyecto le vaciaba el espacio, la carpeta y los nombres, en
    // silencio. Y `/clickup-setup` propone justamente cambios parciales sobre un proyecto que ya
    // funciona, así que era el camino más probable hacia la pérdida.
    const previo = config.projects?.[cwd] ?? {};
    const patch = { mode };

    const asigna = (campo, flag, transformar = String) => {
      if (args[flag] !== undefined) patch[campo] = transformar(args[flag]);
    };

    asigna('name', 'name');
    if (patch.name === undefined && previo.name === undefined) patch.name = path.basename(cwd);

    asigna('workspace_id', 'workspace-id');
    if (patch.workspace_id === undefined && previo.workspace_id === undefined) {
      patch.workspace_id = config.defaults.workspace_id;
    }
    // El default global se SIEMBRA con el primer workspace que llegue. Sin esto, el fallback de
    // arriba leía un `defaults.workspace_id` que NINGÚN código escribía nunca: nacía `null` en
    // `defaultConfig()` y moría `null`. Era un fallback que siempre devolvía nada. Sembrándolo,
    // el segundo proyecto lo hereda y deja de haber una pregunta que se repite sin motivo.
    if (patch.workspace_id && !config.defaults.workspace_id) {
      config.defaults.workspace_id = String(patch.workspace_id);
    }

    asigna('space_id', 'space-id');
    asigna('space_name', 'space-name');
    asigna('folder_id', 'folder-id');
    asigna('folder_name', 'folder-name');
    asigna('list_id', 'list-id');
    asigna('list_name', 'list-name');
    asigna('umbrella_task_id', 'umbrella-task-id');
    // `none` (o vacío) LIMPIA la contraparte. Con la semántica de preservar, omitir el flag la
    // conserva — así que sin una forma explícita de borrarla no habría manera de quitarla.
    if (args.counterpart !== undefined) {
      const v = String(args.counterpart).trim().toLowerCase();
      patch.counterpart = v === 'none' || v === '' ? null : canonicalProjectKey(args.counterpart);
    }
    asigna('naming', 'naming', (v) => (v === 'prefixed' ? 'prefixed' : 'descriptive'));

    // El rol siempre se escribe: su default (fullstack) es una decisión, no una ausencia — y de
    // él se deriva `handoff`, que no puede quedar inconsistente.
    patch.role = role;
    patch.handoff = role !== ROLES.FULLSTACK;
    // Un fullstack no tiene contraparte: si el rol cambió a fullstack, se limpia.
    if (role === ROLES.FULLSTACK) patch.counterpart = null;
    // Re-registering a previously excluded project has to clear the exclusion, or `context`
    // would keep reporting "excluded" from the leftover fields.
    patch.excluded_reason = null;
    // Y configurar ES contestar la pregunta pendiente: el aplazamiento deja de tener sentido.
    patch.snoozed_until = null;
    patch.excluded_at = null;

    // The real status names of this board. A name that does not exist on the list makes every
    // update fail, so when they are provided we record them and stop relying on the defaults.
    const statuses = { ...(config.projects?.[cwd]?.statuses || {}) };
    for (const role of Object.keys(STATUS_ROLES)) {
      const raw = args[`status-${role.replace(/_/g, '-')}`];
      if (raw === undefined) continue;
      const value = String(raw).trim();
      if (!value) {
        err(`--status-${role.replace(/_/g, '-')} no puede estar vacío.`);
        return 1;
      }
      statuses[role] = value;
    }
    if (Object.keys(statuses).length) patch.statuses = statuses;

    if (args['available-statuses']) {
      const list = String(args['available-statuses'])
        .split('|')
        .map((x) => x.trim())
        .filter(Boolean);
      if (list.length) {
        patch.available_statuses = list;
        // Catch the mistake at write time rather than at the first failed update: a mapped name
        // that is not in the board's own list is guaranteed to fail later.
        const unknown = Object.entries(statuses).filter(([, v]) => !list.includes(v));
        if (unknown.length) {
          err(
            `Estos estados no existen en la lista (${list.join(', ')}):\n` +
              unknown.map(([role, v]) => `  ${role} → "${v}"`).join('\n') +
              '\nCorregilos: un estado inexistente hace fallar cada clickup_update_task.',
          );
          return 1;
        }
      }
    }

    // Per-project overrides. Only the flags actually passed are recorded, so an omitted flag
    // keeps inheriting the global default instead of freezing today's value into the project.
    const overrides = { ...(config.projects?.[cwd]?.overrides || {}) };
    const flagFor = {
      use_dates: 'use-dates',
      use_priorities: 'use-priorities',
      auto_assign: 'auto-assign',
      end_date_field: 'end-date-field',
      search_window_days: 'search-window-days',
      track_time: 'track-time',
      language: 'language',
      audience: 'audience',
    };
    for (const key of OVERRIDABLE) {
      const raw = args[flagFor[key]];
      if (raw === undefined) continue;
      if (key === 'end_date_field') {
        const value = String(raw);
        if (!['description', 'due_date', 'custom_field'].includes(value)) {
          err('--end-date-field: description | due_date | custom_field');
          return 1;
        }
        overrides[key] = value;
      } else if (key === 'language') {
        if (!isLanguageCode(raw)) {
          err(`--language: un código de idioma como en, es o pt-BR. Llegó "${raw}".`);
          return 1;
        }
        overrides[key] = String(raw).trim();
      } else if (key === 'audience') {
        if (!AUDIENCES.includes(String(raw))) {
          err(`--audience: ${AUDIENCES.join(' | ')}. Llegó "${raw}".`);
          return 1;
        }
        overrides[key] = String(raw);
      } else if (key === 'search_window_days') {
        const n = Number(raw);
        // 0 es válido y significa "sin límite": buscar todo el historial de cerradas.
        if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
          err(
            `--search-window-days: un entero de días, o 0 para sin límite. Llegó "${raw}".`,
          );
          return 1;
        }
        overrides[key] = n;
      } else {
        overrides[key] = truthy(raw, true);
      }
    }
    if (Object.keys(overrides).length) patch.overrides = overrides;

    const entry = upsertProject(config, cwd, patch);
    saveConfig(config);
    say(`Proyecto configurado: ${entry.path}`);
    say(`  modo ${entry.mode} · ${formatListPath(entry)}${entry.umbrella_task_id ? ` · paraguas ${entry.umbrella_task_id}` : ''}`);
    const estiloSinDecidirSet = avisoEstiloSinDecidir(entry, effectiveDefaults(config, entry));
    if (estiloSinDecidirSet) {
      say('');
      say(`⚠ ${estiloSinDecidirSet}`);
    }
    if (!identityReady(config)) {
      say('');
      say('⚠ La identidad de ClickUp sigue sin resolver: resolvela antes de asignar nada.');
    }
    return 0;
  }

  err(`Subcomando desconocido: project ${sub}. Usá show | list | set | adopt | snooze | skip | exclude | forget | add-remote.`);
  return 1;
}

// ---------------------------------------------------------------------------------------------
// migrate — detecta la configuración vieja del protocolo dentro de un proyecto
// ---------------------------------------------------------------------------------------------

function cmdMigrate(args) {
  const cwd = canonicalProjectKey(args.cwd || process.cwd());
  const findings = scanProject(cwd);

  const bySeverity = (sev) => findings.filter((f) => f.severity === sev);
  const conflicts = bySeverity('conflict');
  const stale = bySeverity('stale');
  const imports = bySeverity('import');
  const keep = bySeverity('keep');

  // --- importar el mapeo de usuarios: la única escritura, y va a NUESTRA config --------------
  if (args['import-users']) {
    const entry = imports.find((f) => f.users);
    if (!entry) {
      err(
        'No encontré un .claude/clickup-usuarios.json con entradas para importar en este proyecto.',
      );
      return 1;
    }
    const { config, ok } = loadConfig();
    if (!ok) {
      err('config ilegible — corré doctor');
      return 1;
    }
    const { added, skipped, conflicts } = importUsers(config, entry.users);
    if (added.length) saveConfig(config);

    say(`Importadas ${added.length} entrada(s) al mapeo del equipo:`);
    for (const a of added) {
      const flags = [
        a.enriched ? 'completada' : null,
        a.confirmed ? null : '⚠ SIN CONFIRMAR',
        a.demoted ? 'pasó a sin confirmar' : null,
      ].filter(Boolean);
      say(`  ${a.gitEmail.padEnd(34)} → ${a.id}${flags.length ? `   ${flags.join(' · ')}` : ''}`);
    }
    for (const s of skipped) say(`  (salteada) ${s.gitEmail}: ${s.why}`);

    if (added.some((a) => a.demoted)) {
      say('');
      say(
        'Alguna entrada pasó a SIN CONFIRMAR: el archivo la tenía marcada como deducida y acá ' +
          'estaba como confirmada. `confirmed` es una bandera de seguridad, así que gana la ' +
          'versión más conservadora — vuelve a estar confirmada cuando el usuario lo valide.',
      );
    }

    if (conflicts.length) {
      say('');
      say(`⚠ ${conflicts.length} conflicto(s) de id que NO se resolvieron:`);
      for (const c of conflicts) {
        say(`  ${c.gitEmail}: la config dice ${c.existing}, el archivo dice ${c.incoming}`);
      }
      say('');
      say(
        'Uno de los dos está mal, y elegir por nuestra cuenta sería asignarle trabajo a la ' +
          'persona equivocada en silencio. Resolvelo con el usuario y después: ' +
          'clickup-flow team add --git-email <email> --clickup-id <el correcto> --confirmed',
      );
    }

    if (added.some((a) => !a.confirmed)) {
      say('');
      say(
        'Las marcadas SIN CONFIRMAR se importaron tal cual venían. Si el archivo original decía ' +
          'que el mapeo era una deducción sin validar, ascenderlo acá sería borrar la única ' +
          'advertencia que evita asignarle trabajo a la persona equivocada.',
      );
    }
    say('');
    say(`El archivo original NO se borró: ${entry.where}`);
    return 0;
  }

  // --- reporte (no borra nada) ---------------------------------------------------------------
  say(`# Migración — ${cwd}`);
  say('');

  if (!conflicts.length && !stale.length && !imports.length) {
    say('No encontré configuración vieja del protocolo en este proyecto.');
    for (const f of keep) say(`  · ${f.what} se queda como está. ${f.why}`);
    return 0;
  }

  if (conflicts.length) {
    say(`## ${conflicts.length} CONFLICTO(S) — esto hay que resolverlo`);
    say('');
    say(
      'Mientras esto siga acá hay DOS protocolos cargados, y no dicen lo mismo. Y peor: las ' +
        'skills y los comandos de proyecto GANAN sobre los globales, así que el que se aplica es ' +
        'el viejo — con "me" como assignee, que es exactamente el bug que la herramienta nueva ' +
        'elimina.',
    );
    say('');
    for (const f of conflicts) {
      say(`### ${f.what}`);
      say(f.where);
      say('');
      say(f.why);
      say('');
      if (f.manual) {
        say(`A MANO: ${f.fix}`);
      } else {
        say('```bash');
        say(f.fix);
        say('```');
      }
      say('');
    }
  }

  if (imports.length) {
    say('## Datos que conviene traer');
    say('');
    for (const f of imports) {
      say(`### ${f.what}`);
      say(f.where);
      say('');
      say(f.why);
      say('');
      say('```bash');
      say(f.fix);
      say('```');
      say('');
    }
  }

  if (stale.length) {
    say('## Restos, sin urgencia');
    say('');
    for (const f of stale) {
      say(`- ${f.what}`);
      say(`  ${f.why}`);
      if (f.fix) say(`  ${f.fix}`);
    }
    say('');
  }

  if (keep.length) {
    say('## Se queda como está');
    say('');
    for (const f of keep) say(`- ${f.what} — ${f.why}`);
    say('');
  }

  say('---');
  say('');
  say(
    'Nada de esto se borró automáticamente: son archivos de tu repositorio y la decisión es tuya. ' +
      'Después de limpiar, verificá con `context` que el protocolo que queda es el nuevo.',
  );

  return conflicts.length ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------
// config / doctor
// ---------------------------------------------------------------------------------------------

function cmdConfig(args) {
  const sub = args._[0] ?? 'show';
  if (sub === 'path') {
    say(configPath());
    return 0;
  }
  const { config, ok, error } = loadConfig();
  if (!ok) {
    err(`config ilegible: ${error}`);
    return 1;
  }
  if (sub === 'show') {
    say(JSON.stringify(config, null, 2));
    return 0;
  }
  if (sub === 'set') {
    const key = args.key ?? args._[1];
    const value = args.value ?? args._[2];
    if (!key) {
      err('Uso: clickup-flow config set --key <defaults.x> --value <valor>');
      return 1;
    }
    const parts = String(key).split('.');
    if (parts[0] !== 'defaults') {
      err('Solo se puede editar `defaults.*` por acá. Para lo demás, editá el JSON a mano.');
      return 1;
    }
    const field = parts[1];
    if (!(field in config.defaults)) {
      err(`No existe defaults.${field}. Campos: ${Object.keys(config.defaults).join(', ')}`);
      return 1;
    }
    const current = config.defaults[field];
    let next = value;
    if (typeof current === 'boolean') next = truthy(value, current);
    else if (typeof current === 'number') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        err(`defaults.${field} es numérico y no negativo, llegó "${value}".`);
        return 1;
      }
      if (field === 'search_window_days' && !Number.isInteger(n)) {
        err('defaults.search_window_days son días enteros (0 = sin límite).');
        return 1;
      }
      // El techo se valida ACÁ y no sólo al leer. `exemptionStatus` también acota, pero acotar en
      // silencio dejaría el archivo diciendo 9999 y la herramienta comportándose como 8: dos
      // fuentes de verdad que no coinciden, que es peor que el valor grande.
      if (field === 'exemption_hours' && (n <= 0 || n > MAX_EXEMPTION_HOURS)) {
        err(
          `defaults.exemption_hours va entre 0 y ${MAX_EXEMPTION_HOURS}h, y llegó ${n}. Por ` +
            'encima del techo la respuesta correcta no es una ventana más larga: es una tarea.',
        );
        return 1;
      }
      next = n;
    }
    if (field === 'end_date_field' && !['description', 'due_date', 'custom_field'].includes(next)) {
      err('end_date_field: description | due_date | custom_field');
      return 1;
    }
    if (field === 'language' && !isLanguageCode(next)) {
      err(`defaults.language: un código de idioma como en, es o pt-BR. Llegó "${next}".`);
      return 1;
    }
    if (field === 'audience' && !AUDIENCES.includes(next)) {
      err(`defaults.audience: ${AUDIENCES.join(' | ')}. Llegó "${next}".`);
      return 1;
    }
    config.defaults[field] = next;
    saveConfig(config);
    say(`defaults.${field} = ${JSON.stringify(next)}`);
    return 0;
  }
  err(`Subcomando desconocido: config ${sub}. Usá show | path | set.`);
  return 1;
}

function cmdDoctor(args = { _: [] }) {
  const lines = [];
  // Problems break the protocol; warnings are things worth knowing that still work. Mixing
  // them turns `doctor` into something people stop reading — a healthy install has to be able
  // to say "todo en orden" and mean it.
  let problems = 0;
  let warnings = 0;

  // ---- ESTE directorio, antes que nada ----
  //
  // `doctor` verificaba la instalación y nunca el efecto acá. En un repo donde el protocolo
  // estaba completamente inerte imprimía "Todo en orden", que es la respuesta más engañosa
  // posible a "¿por qué no se ejecuta?". Un diagnóstico que no puede reproducir el síntoma del
  // usuario no es un diagnóstico.
  //
  // Por eso esta sección va PRIMERO y responde la pregunta que trae quien corre el comando:
  // ¿el protocolo se aplica en la carpeta donde estoy parado, sí o no?
  {
    const cwd = canonicalProjectKey(args.cwd || process.cwd());
    const { config: c, ok: cOk } = loadConfig();
    lines.push('ESTE DIRECTORIO');
    lines.push(`  ruta          ${cwd}`);
    if (!cOk) {
      lines.push('  protocolo     NO se aplica — la configuración global es ilegible (ver abajo)');
    } else {
      const ctx = buildContext(c, cwd, sessionIdFrom());
      const comoSeResolvio =
        ctx.matchedBy && ctx.matchedBy !== 'path' ? ` (por ${ctx.matchedBy}: ${ctx.matchedKey})` : '';
      switch (ctx.status) {
        case 'active':
          lines.push(`  estado        REGISTRADO${comoSeResolvio}`);
          lines.push(`  destino       ${formatListPath(ctx.project)}`);
          lines.push('  protocolo     SÍ se aplica acá');
          lines.push(
            `  candado       ${ctx.defaults.block_writes_without_task ? 'ARMADO' : 'desactivado (defaults.block_writes_without_task=false)'}`,
          );
          if (ctx.claims.length) {
            for (const cl of ctx.claims) {
              lines.push(
                `  tarea         ${cl.task_id}${claimVerified(cl) ? ' — verificada por el harness' : ' — SIN VERIFICAR (ninguna mutación MCP registrada)'}`,
              );
              if (claimNameMismatch(cl)) {
                lines.push(`                el título guardado dice: "${cl.title}"`);
                lines.push(`                pero en ClickUp se llama: "${cl.clickup_name}"`);
                lines.push('                no es un error — pero verificá que sea la tarea que creés');
              }
              if (!claimVerified(cl)) problems++;
            }
            if (ctx.claims.length > 1) {
              lines.push(`                ${ctx.claims.length} a la vez — al cerrar, release --task-id <id>`);
            }
          } else if (ctx.exemption.active) {
            lines.push(
              `  tarea         ninguna; exención de esta sesión (${restante(ctx.exemption)}): ${ctx.exemption.reason}`,
            );
          } else if (ctx.exemption.foreign && !ctx.exemption.expired) {
            lines.push(`  tarea         ninguna; hay exención DE OTRA SESIÓN: ${ctx.exemption.reason}`);
          } else {
            lines.push('  tarea         ninguna reclamada');
          }
          if (ctx.defaults.track_time) {
            const salud = timerHealth();
            lines.push(
              `  tiempo        SÍ se registra — atribución ${
                ctx.timeTracking.ok
                  ? `verificada (${ctx.timeTracking.tokenUserId})`
                  : `SIN RESOLVER (${ctx.timeTracking.reason})`
              }`,
            );
            if (!ctx.timeTracking.ok) {
              // No es un problema de la instalación sino una verificación pendiente: el
              // cronómetro simplemente no se ofrece. Warning, no problem.
              lines.push('                el cronómetro no se usa hasta `' + CLI_SHOW + ' timer verify`');
              warnings++;
            }
            if (!salud.everSeen) {
              lines.push('                hook de tiempo: nunca corrió (no se exige nada todavía)');
            }
            if (ctx.timer.running) {
              lines.push(
                `  ⏱ CORRIENDO   cronómetro sobre ${ctx.timer.taskId ?? 's/id'} hace ${ctx.timer.hours.toFixed(1)}h`,
              );
            }
          }
          for (const d of ctx.syncFailed) {
            lines.push(`  ⚠ BLOQUEADO   sincronización pendiente de ${d.task_id ?? 's/id'}`);
            lines.push(`                desde ${d.at} — ${d.reason}`);
            lines.push(`                se destraba cerrando la tarea por MCP, o con \`release --force\``);
            problems++;
          }
          break;
        case 'excluded':
          lines.push(`  estado        EXCLUIDO a propósito${comoSeResolvio}`);
          lines.push(`  protocolo     NO se aplica acá — el usuario dijo que no${ctx.project?.excluded_reason ? `: ${ctx.project.excluded_reason}` : ''}`);
          lines.push('  candado       abierto');
          break;
        case 'pending':
          lines.push(`  estado        PENDIENTE de decisión${comoSeResolvio}`);
          lines.push('  protocolo     NO se aplica todavía — nadie contestó si acá se generan tareas');
          lines.push('  candado       abierto');
          if (ctx.snoozed) lines.push(`  pospuesto     hasta ${ctx.project.snoozed_until}`);
          lines.push('  → contestá:   `/clickup-setup` (sí) · `project exclude` (no) · `project snooze` (después)');
          warnings++;
          break;
        default:
          lines.push('  estado        SIN REGISTRAR');
          lines.push('  protocolo     NO se aplica acá — esta carpeta no está en el registro global');
          lines.push('  candado       abierto');
          lines.push('  → si el trabajo de acá debería ir al tablero, corré `/clickup-setup`');
          lines.push('    (si no, la herramienta va a preguntar sola en la primera escritura)');
          warnings++;
          break;
      }
    }
    lines.push('');
    lines.push('INSTALACIÓN');
  }

  lines.push(`node            ${process.version}`);
  {
    const { config: c } = loadConfig();
    lines.push(
      `version         ${c.installed_version ?? 'sin registrar (instalación previa a este campo)'}`,
    );
  }
  lines.push(`install dir     ${toolHome()}${fs.existsSync(toolHome()) ? '' : '  ← NO EXISTE'}`);
  if (!fs.existsSync(toolHome())) problems++;

  const { config, ok, error, existed, normalised } = loadConfig();
  if (!existed) {
    lines.push(`config          ${configPath()}  ← NO EXISTE (¿corriste el instalador?)`);
    problems++;
  } else if (!ok) {
    lines.push(`config          ILEGIBLE — ${error}`);
    lines.push('                Con la config ilegible, TODOS los hooks se desactivan (fail open).');
    problems++;
  } else {
    lines.push(`config          ${configPath()}  ok`);
    lines.push(
      `identidad       ${identityReady(config) ? `${config.identity.clickup_user_id} ok` : 'SIN RESOLVER ← no vas a poder asignar'}`,
    );
    if (!identityReady(config)) problems++;

    // Punto 8 de la crítica: dos campos que se contradicen, y el sistema no lo notaba.
    //
    // `pending_query` es el dato que el instalador dejó para que la primera sesión resolviera la
    // identidad por MCP. Una vez confirmada no significa nada — pero seguía ahí, y `doctor`
    // imprimía "identidad ok" igual. `loadConfig` ahora lo corrige al leer y REPORTA lo que
    // corrigió: arreglarlo en silencio lo dejaría invisible, que es la mitad de la queja.
    for (const arreglo of normalised ?? []) {
      // "corregido al leer" y no "contradicción": por este mismo canal viajan las migraciones de
      // versión, que no son contradicciones. Se sigue diciendo que la corrección es en memoria y
      // que baja a disco cuando algo guarde, que es lo que el usuario necesita saber.
      lines.push(`                · corregido al leer: ${arreglo}`);
      lines.push('                  (en memoria; el archivo se actualiza en la próxima escritura)');
      warnings++;
    }

    // ACÁ ESTABA EL PEOR DEFECTO DE ESTE `doctor`: avisaba que una protección estaba rota, y
    // estaba sana.
    //
    // Decía «VACÍO — la detección de colisiones entre personas NO puede funcionar», y es falso.
    // Las colisiones se detectan comparando el email que va escrito DENTRO del comentario
    // `INICIO` contra el tuyo (paso 2 del protocolo). Ese mapa no participa, y no podría: todos
    // los comentarios se publican con la cuenta del token, así que el campo "autor" de ClickUp no
    // distingue a nadie — por eso el email va en el cuerpo del comentario y no se deduce de otro
    // lado.
    //
    // Un `doctor` que reporta rota una protección sana deja dos salidas y las dos son malas: o le
    // hacés caso y cargás datos que no consume nadie, o aprendés a ignorar sus warnings. Lo
    // segundo es lo que termina pasando, y ahí se lleva puestos también los avisos que sí valen.
    //
    // Hoy `config.team` es un mapa de SOLO ESCRITURA: `team add` lo llena, `team list` lo muestra
    // y nada más lo consume. Se reporta como lo que es, sin warning. Cuando se cablee —traducir
    // el email de un `INICIO` ajeno a un nombre de persona al reportar la colisión— este bloque
    // vuelve a tener algo que exigir.
    const equipo = Object.keys(config.team ?? {}).length;
    if (equipo === 0) {
      lines.push('equipo          vacío — hoy no lo consume nada, así que no falta para nada');
      lines.push('                (las colisiones se detectan por el email del comentario `START`)');
    } else {
      const sinConfirmar = Object.values(config.team).filter((m) => !m?.confirmed).length;
      lines.push(
        `equipo          ${equipo} persona(s)${sinConfirmar ? `, ${sinConfirmar} sin confirmar` : ''}` +
          ' — guardado, todavía sin consumir',
      );
    }
    const projects = Object.entries(config.projects ?? {});
    const activos = projects.filter(([, p]) => isActive(p)).length;
    const excluidos = projects.filter(([, p]) => p.mode === MODES.EXCLUDED).length;
    const pendientes = projects.filter(([, p]) => p.mode === MODES.PENDING).length;
    lines.push(
      `proyectos       ${projects.length} · ${activos} activo(s), ${excluidos} excluido(s), ${pendientes} pendiente(s)`,
    );
    // A misconfigured umbrella project silently degrades into "creates loose tasks".
    for (const [key, p] of projects) {
      // `isActive` en vez de `mode !== EXCLUDED`: un proyecto PENDIENTE todavía no tiene destino
      // y no tenerlo es su estado correcto, no un problema que reportar.
      if (p.mode === MODES.PENDING) continue;
      if (p.mode === MODES.UMBRELLA && !p.umbrella_task_id) {
        lines.push(`                ⚠ ${key}: modo umbrella SIN umbrella_task_id`);
        problems++;
      }
      if (isActive(p) && !p.list_id) {
        lines.push(`                ⚠ ${key}: sin list_id`);
        problems++;
      }
      // Un AVISO, no un problema: con un solo workspace el MCP lo resuelve solo, así que hoy
      // funciona igual. Pero es el dato que falta el día que la cuenta suma un segundo workspace
      // y las herramientas que lo piden explícito dejan de poder adivinar. Se ve, no bloquea.
      if (isActive(p) && !p.workspace_id && !config.defaults.workspace_id) {
        lines.push(`                · ${key}: sin workspace_id (ni default global)`);
        warnings++;
      }
      // Una contraparte que no puede RECIBIR solo es un PROBLEMA para quien iba a entregarle.
      //
      // Para un `backend` es pérdida de trabajo: parkearía tareas creyendo que entregó y nadie
      // las levantaría. Para un `frontend` es apenas informativo — nunca parkea, así que una
      // contraparte rota no le cambia el comportamiento. Reportar las dos igual sería `doctor`
      // gritando lobo, que es exactamente cómo se deja de leer.
      if (isActive(p) && p.counterpart) {
        const rb = roleBehaviour(p, config);
        if (rb.counterpartProblem && rb.role === ROLES.BACKEND) {
          lines.push(`                ⚠ ${key}:`);
          lines.push(`                  su contraparte \`${p.counterpart}\` ${rb.counterpartProblem}`);
          lines.push(
            '                  → mientras siga así CIERRA en vez de parkear (degradado a propósito)',
          );
          problems++;
        } else if (rb.counterpartProblem) {
          lines.push(
            `                · ${key}: su contraparte \`${p.counterpart}\` ${rb.counterpartProblem}`,
          );
          lines.push(
            `                  (informativo: un \`${rb.role}\` no parkea, así que no le cambia nada)`,
          );
          warnings++;
        } else if (config.projects?.[p.counterpart]?.counterpart !== key) {
          // Relación de un solo lado: puede ser deliberada, pero conviene saberlo.
          lines.push(
            `                · ${key}: su contraparte \`${p.counterpart}\` no lo declara de vuelta`,
          );
          warnings++;
        }
      }

      if (isActive(p) && !p.statuses) {
        // A warning, not a problem: the fallback names are right for many boards, so this works
        // as-is. But when a space renames its statuses, this is the line that explains why every
        // update suddenly fails — so it stays visible.
        lines.push(
          `                · ${key}: estados sin confirmar contra el tablero (usa los defaults)`,
        );
        warnings++;
      }
    }
  }

  const { settings, error: sErr } = readSettings();
  if (sErr) {
    lines.push(`settings.json   ILEGIBLE — ${sErr}`);
    problems++;
  } else {
    const installed = inspectInstalled(settings);
    lines.push(`hooks           ${installed.length}/${HOOK_COUNT} registrados en settings.json`);
    for (const h of installed) {
      const m = h.matcher ? ` [${h.matcher.length > 46 ? `${h.matcher.slice(0, 46)}…` : h.matcher}]` : '';
      lines.push(`                ${h.event}${m}`);
    }
    if (installed.length !== HOOK_COUNT) {
      problems++;
      // Punto 9 de la crítica: escribimos en un archivo que el usuario y otras herramientas
      // también editan, y no había reconciliación ante edición concurrente. No la hay todavía,
      // pero al menos la DERIVA se detecta y se nombra en vez de pasar por instalación rota.
      lines.push('                ← faltan hooks. Los pudo haber sacado una edición manual de');
      lines.push('                  settings.json, otra herramienta, o una versión vieja del');
      lines.push('                  instalador. Reinstalá para reconciliar: npm run install-tool');
    }
  }

  // La línea que hace diagnosticable el peor modo de fallo de esta herramienta.
  //
  // Si el matcher del PostToolUse no coincide con los nombres de las herramientas del conector,
  // TODO lo que dependa de la evidencia queda inerte — y sin esta línea, indistinguible de "el
  // modelo no cerró sus tareas". Es la misma clase de bug que el punto 5 de la crítica: un
  // diagnóstico que no puede reproducir el síntoma no es un diagnóstico.
  {
    const ev = evidenceHealth();
    if (ev.everSeen) {
      lines.push(`evidencia MCP   ${ev.count} mutación(es) registradas · última ${ev.lastSeenAt}`);
    } else {
      lines.push('evidencia MCP   NUNCA registró nada ← la obligación de cerrar está DESARMADA');
      lines.push('                El hook PostToolUse no corrió ni una vez. Si ya usaste ClickUp');
      lines.push('                por MCP en un proyecto registrado, el matcher no coincide con');
      lines.push('                los nombres de las herramientas de tu conector.');
      lines.push('                Se falla ABIERTO a propósito: nada se bloquea por esto.');
      warnings++;
    }
  }

  const states = listStateFiles();
  lines.push(`state           ${states.length} archivo(s) en ${statePath()}`);

  // Reclamos olvidados y evidencia detenida, en TODOS los proyectos. Antes `doctor` respondía
  // "Todo en orden" con 39 reclamos de hasta tres meses y la evidencia parada hacía una semana.
  {
    const ahora = Date.now();
    const ultimaEvidencia = Date.parse(evidenceHealth().lastSeenAt ?? '');
    const reclamosViejos = [];
    let hayTrabajoDespuesDeLaEvidencia = false;
    for (const archivo of states) {
      let estado;
      try {
        estado = JSON.parse(fs.readFileSync(archivo, 'utf8'));
      } catch {
        continue; // un estado ilegible ya lo reporta quien lo lee; acá no se adivina
      }
      for (const reclamo of activeClaims(estado)) {
        const ultimaSenal = Date.parse(claimActivityAt(estado, reclamo) ?? '');
        const horasSinSenales = Number.isFinite(ultimaSenal)
          ? (ahora - ultimaSenal) / 3_600_000
          : Infinity;
        if (horasSinSenales >= DOCTOR_STALE_CLAIM_HOURS) {
          reclamosViejos.push({
            proyecto: estado.project ?? path.basename(archivo, '.json'),
            taskId: reclamo.task_id,
            horasSinSenales,
          });
        }
        const reclamadoDespues =
          Number.isFinite(ultimaSenal) &&
          Number.isFinite(ultimaEvidencia) &&
          ultimaSenal > ultimaEvidencia;
        if (reclamo.unsynced_work === true || reclamadoDespues) hayTrabajoDespuesDeLaEvidencia = true;
      }
    }

    if (reclamosViejos.length) {
      lines.push(
        `reclamos viejos ${reclamosViejos.length} sin señales hace más de ${DOCTOR_STALE_CLAIM_HOURS}h ← ` +
          'no cubren a nadie y piden retomarlos o soltarlos',
      );
      for (const viejo of reclamosViejos.slice(0, DOCTOR_MAX_CLAIMS_LISTED)) {
        const edad = Number.isFinite(viejo.horasSinSenales)
          ? `${Math.floor(viejo.horasSinSenales / 24)} día(s)`
          : 'sin fecha legible';
        lines.push(`                ${viejo.taskId} en ${viejo.proyecto} (${edad})`);
      }
      if (reclamosViejos.length > DOCTOR_MAX_CLAIMS_LISTED) {
        lines.push(`                … y ${reclamosViejos.length - DOCTOR_MAX_CLAIMS_LISTED} más`);
      }
      lines.push(`                → en cada proyecto: \`${CLI_SHOW} release --task-id <id> --force\``);
      lines.push(`                → o todos de una vez: \`${CLI_SHOW} gc --dry-run\` y después \`gc\``);
      problems++;
    }

    const diasSinEvidencia = Number.isFinite(ultimaEvidencia)
      ? (ahora - ultimaEvidencia) / 86_400_000
      : null;
    if (
      diasSinEvidencia !== null &&
      diasSinEvidencia >= DOCTOR_EVIDENCE_STALE_DAYS &&
      hayTrabajoDespuesDeLaEvidencia
    ) {
      lines.push(
        `evidencia MCP   DETENIDA hace ${Math.floor(diasSinEvidencia)} día(s), pero después se reclamó o escribió código`,
      );
      lines.push('                o se trabajó sin registrar en ClickUp, o el matcher del PostToolUse dejó');
      lines.push('                de coincidir con el nombre de las herramientas de tu conector');
      problems++;
    }
  }

  say(lines.join('\n'));
  say('');
  if (problems === 0 && warnings === 0) {
    say('Todo en orden.');
  } else if (problems === 0) {
    say(`Todo en orden. ${warnings} aviso(s) sin gravedad, marcados con ·`);
  } else {
    say(
      `${problems} problema(s) que conviene revisar` +
        `${warnings ? `, y ${warnings} aviso(s) sin gravedad` : ''}.`,
    );
  }
  return problems === 0 ? 0 : 1;
}

// ---------------------------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------------------------

function say(msg) {
  process.stdout.write(`${msg}\n`);
}
function err(msg) {
  process.stderr.write(`${msg}\n`);
}

/**
 * `gc`: soltar reclamos abandonados, mover los mal guardados y borrar altas pendientes huérfanas.
 * Con `--dry-run` solo muestra el plan. Ver `src/lib/gc.mjs`.
 */
function cmdGc(args) {
  const { config, ok } = loadConfig();
  if (!ok) {
    err('config ilegible');
    return 1;
  }
  // `--days` sin valor llega como `true`, y `Number(true)` es 1: sin este chequeo, un valor
  // perdido en un script soltaría todo reclamo quieto desde ayer.
  const diasPedidos = args.days === undefined ? DEFAULT_GC_DAYS : args.days === true ? NaN : Number(args.days);
  if (!Number.isFinite(diasPedidos) || diasPedidos < MIN_GC_DAYS) {
    err(`--days tiene que ser un número de al menos ${MIN_GC_DAYS} (por defecto ${DEFAULT_GC_DAYS}).`);
    return 1;
  }
  const keep =
    args.keep && args.keep !== true
      ? String(args.keep)
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
      : [];
  const soloMostrar = truthy(args['dry-run']);

  const plan = planGc(config, { days: diasPedidos, keep });
  const describir = (a) => {
    const borraEntrada = a.action === GC_ACTIONS.forgetPending || a.action === GC_ACTIONS.forgetWorktreeCopy;
    if (borraEntrada) return `${a.action}  ${a.projectKey} — ${a.reason}`;
    const destino = a.action === GC_ACTIONS.move ? ` → ${a.detail}` : a.detail ? ` (${a.detail})` : '';
    return `${a.action}  ${a.taskId} en ${a.stateKey} — ${a.reason}${destino}`;
  };

  if (!plan.length) {
    say('Nada que limpiar.');
    return 0;
  }
  if (soloMostrar) {
    say(`Plan (no se cambió nada; corré sin --dry-run para aplicarlo):`);
    for (const a of plan) say(`  ${describir(a)}`);
    return 0;
  }

  const hechas = applyGc(config, plan);
  const borroEntradas = hechas.some(
    (a) => (a.action === GC_ACTIONS.forgetPending || a.action === GC_ACTIONS.forgetWorktreeCopy) && a.done,
  );
  if (borroEntradas) saveConfig(config);
  for (const a of hechas) {
    const marca = a.action === GC_ACTIONS.keep ? '=' : a.done ? '✓' : '✗ no se pudo (el destino ya tenía esa tarea)';
    say(`  ${marca} ${describir(a)}`);
  }
  say(`Registro: ${path.join(statePath(), GC_LOG_FILE)}`);
  say('Esto solo limpia el estado local: las tareas en ClickUp quedan como estaban.');
  return 0;
}

const USAGE = `' + CLI_SHOW + ' — protocolo de tareas de ClickUp para Claude Code

Uso: clickup-flow <comando> [opciones]

Trabajo diario
  context                     Imprime el protocolo resuelto para este proyecto
  status                      Resumen corto del estado
  claim --task-id <id> --title "<t>" [--role backend|frontend]
  release --task-id <id>      Suelta ESA tarea (al cerrar o al retirarse).
                              El id es obligatorio si hay más de una activa.
  release --all               Suelta todas las de este proyecto
  gc [--days N] [--keep id,id] [--dry-run]
      Suelta reclamos de carpetas borradas o sin actividad hace N días (${DEFAULT_GC_DAYS} por defecto),
      mueve los guardados bajo un worktree a su proyecto y borra altas pendientes huérfanas.
  exempt --reason "<motivo>" [--hours N] | exempt --clear
      Cubre ESE motivo y ESTA sesión. Otra sesión la vuelve a declarar o reclama tarea.
      Sin --hours dura ${duracionHoras(DEFAULT_EXEMPTION_HOURS)}; el techo de --hours es ${MAX_EXEMPTION_HOURS}h.
  timer status | verify --user-id <id> | clear
      status    ¿hay un reloj corriendo, y las horas van a tu nombre?
      verify    registra a quién resuelve "me" en este conector — sin esto el reloj NO arranca
      clear     olvida el reloj local (NO lo para en ClickUp)

Configuración
  project show | list | set | adopt | snooze | skip | exclude | forget | add-remote
      add-remote --remote <url>   otro remote del mismo repo (fork, mirror) usa este proyecto
      adopt --like <ruta>         copia el destino, idioma y público de otro proyecto configurado
      snooze [--days N]           pospone la pregunta de alta en esta carpeta
      skip                        "ahora no": libera el resto de esta solicitud, sin decidir nada
      (set, exclude y adopt desde un worktree se registran en su repo principal)
      set acepta, además de las coordenadas, overrides por proyecto:
      --use-dates --use-priorities --auto-assign --end-date-field --search-window-days
      --track-time                cronómetro de ClickUp en este proyecto
      y los nombres REALES de los estados del tablero:
      --role backend|frontend|fullstack   --counterpart <ruta del otro proyecto>|none
      --status-todo --status-in-progress --status-on-hold --status-handoff --status-done
      --available-statuses "a|b|c"   (valida que los de arriba existan)
  identity show | set --id <numérico> [--email] [--name] [--confirmed]
  team list | add --git-email <e> --clickup-id <id> [--name] [--confirmed]
  config show | path | set --key defaults.<campo> --value <v>
  migrate [--import-users]    Detecta configuración vieja del protocolo en este proyecto
  doctor                      Verifica la instalación

Hooks (los invoca el harness, no vos)
  session-start | guard | timer-guard | sync-hook | name-hook | timer-hook | stop-hook
  prompt-hook                 obsoleto: ya no se instala, sale sin hacer nada
`;

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const args = parseArgs(argv.slice(1));

  switch (command) {
    case 'session-start':
      return cmdSessionStart();
    case 'prompt-hook':
      return cmdPromptHook();
    case 'guard':
      return cmdGuard();
    case 'sync-hook':
      return cmdSyncHook();
    case 'name-hook':
      return cmdNameHook();
    case 'timer-guard':
      return cmdTimerGuard();
    case 'timer-hook':
      return cmdTimerHook();
    case 'stop-hook':
      return cmdStopHook();
    case 'context':
      return cmdContext(args);
    case 'status':
      return cmdStatus(args);
    case 'claim':
      return cmdClaim(args);
    case 'release':
      return cmdRelease(args);
    case 'gc':
      return cmdGc(args);
    case 'exempt':
      return cmdExempt(args);
    case 'timer':
      return cmdTimer(args);
    case 'identity':
      return cmdIdentity(args);
    case 'team':
      return cmdTeam(args);
    case 'project':
      return cmdProject(args);
    case 'config':
      return cmdConfig(args);
    case 'migrate':
      return cmdMigrate(args);
    case 'doctor':
      return cmdDoctor(args);
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      say(USAGE);
      return 0;
    default:
      err(`Comando desconocido: ${command}\n`);
      err(USAGE);
      return 1;
  }
}

// The catch-all is what makes the golden rule true. A hook that throws would surface as a broken
// turn in an unrelated repository, so hooks always resolve to a silent 0 and only real commands
// are allowed to report a failure.
const HOOKS = new Set([
  'session-start',
  'prompt-hook',
  'guard',
  'sync-hook',
  'name-hook',
  'stop-hook',
]);
main()
  .then((code) => process.exit(typeof code === 'number' ? code : 0))
  .catch((error) => {
    const cmd = process.argv[2];
    const message = error instanceof Error ? error.message : String(error);

    if (HOOKS.has(cmd)) {
      // Sale con 0 para no romper el turno — pero DICIÉNDOLO.
      //
      // Antes salía con 0 en absoluto silencio, y eso creaba un modo de fallo indetectable: un
      // bug interno en `guard` lo dejaba sin bloquear nada, indistinguible de un proyecto sin
      // configurar. El candado dejaba de proteger y nadie se enteraba. Lo descubrió un test de
      // mutación: al romper el guard a propósito, el suite seguía en verde.
      //
      // stderr de un hook lo muestra Claude Code sin cancelar la llamada, así que esto es
      // visible sin ser destructivo. Una línea, sin stack: el stack va a `doctor`.
      err(
        `[clickup-flow] El hook \`${cmd}\` falló internamente: ${message}. ` +
          'El protocolo de tareas NO se aplicó en esta llamada — si esto se repite, corré ' +
          '`' + CLI_SHOW + ' doctor`.',
      );
      process.exit(0);
    }

    // Un comando sí puede reportar la falla, pero no con un stack en la cara. El fallo típico
    // acá no es un bug: es el disco, los permisos o un archivo en uso, y el usuario necesita
    // saber QUÉ hacer, no en qué línea de qué módulo se cortó.
    const codigo = error && typeof error === 'object' && 'code' in error ? String(error.code) : null;
    err(`clickup-flow: ${message}`);
    if (codigo === 'EACCES' || codigo === 'EPERM') {
      err(
        'Es un problema de permisos sobre el directorio de configuración de Claude Code. ' +
          'Revisá quién es el dueño de esa carpeta (¿se instaló con sudo?).',
      );
    } else if (codigo === 'EBUSY' || codigo === 'ENOTEMPTY') {
      err('Un archivo está en uso (antivirus, OneDrive, o un editor abierto ahí). Cerralo y reintentá.');
    } else if (codigo === 'ENOSPC') {
      err('No queda espacio en disco.');
    } else if (codigo === 'EROFS') {
      err('El sistema de archivos está montado como sólo lectura.');
    }
    if (process.env.CLICKUP_FLOW_DEBUG && error instanceof Error && error.stack) {
      err(`\n${error.stack}`);
    } else {
      err('Detalle técnico: CLICKUP_FLOW_DEBUG=1 y volvé a correrlo.');
    }
    process.exit(1);
  });
