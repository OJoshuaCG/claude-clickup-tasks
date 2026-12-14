// Lo que la herramienta necesita saber del entorno donde corre el agente, sin atarse a ninguno.
//
// clickup-flow funciona igual dentro de Claude Code solo, de Orca, de herdr o de cualquier otro
// orquestador. Por eso aquí no se reconoce a cada programa por su nombre: se leen señales
// genéricas que cualquiera de ellos puede dar, y una variable propia que siempre gana.

/** El id de una tarea de ClickUp que vale la pena intentar: ids normales y custom (`ABC-123`). */
export const PLAUSIBLE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{3,39}$/;

/** Valores de una variable de entorno que se leen como "sí" o como "no". */
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'si', 'sí', 'on']);
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);

/**
 * Las variables de entorno que esta herramienta lee. Están juntas para que la documentación y el
 * código no se separen.
 *
 *   CLICKUP_FLOW_UNATTENDED      la propia: 1 = no hay diálogo de preguntas, 0 = sí lo hay.
 *   CLAUDE_CODE_SESSION_ATTENDED la que pone Claude Code: 0 cuando nadie ve su diálogo de
 *                                preguntas (por ejemplo, una sesión lanzada por Orca).
 *   CLICKUP_TASK_ID              la tarea que un orquestador le asigna a este agente.
 */
export const HOST_ENV = Object.freeze({
  unattended: 'CLICKUP_FLOW_UNATTENDED',
  claudeCodeAttended: 'CLAUDE_CODE_SESSION_ATTENDED',
  assignedTask: 'CLICKUP_TASK_ID',
});

function readFlag(env, name) {
  const value = String(env?.[name] ?? '').trim().toLowerCase();
  if (TRUE_VALUES.has(value)) return true;
  if (FALSE_VALUES.has(value)) return false;
  return null;
}

/**
 * ¿Hay un diálogo de preguntas que alguien vea, o hay que preguntar en texto?
 *
 * Devuelve 'texto' o 'dialogo'. La variable propia manda; si no está, se usa la señal del
 * entorno; sin ninguna señal, 'dialogo', que es como funcionaba la herramienta hasta ahora.
 *
 * POR QUÉ IMPORTA. En Orca el diálogo de preguntas está bloqueado y la persona lee el chat: una
 * pregunta hecha con el diálogo no la ve nadie, el agente espera, y el proyecto queda sin decidir.
 */
export function questionChannel(env = process.env) {
  const unattended = readFlag(env, HOST_ENV.unattended);
  if (unattended !== null) return unattended ? 'texto' : 'dialogo';
  const attended = readFlag(env, HOST_ENV.claudeCodeAttended);
  if (attended === false) return 'texto';
  return 'dialogo';
}

/**
 * La tarea que el orquestador le asignó a este agente (`CLICKUP_TASK_ID`), o `null`.
 *
 * Un valor que no parece un id de ClickUp se ignora en lugar de reclamarse: reclamar basura
 * dejaría el candado abierto con un reclamo que no corresponde a nada.
 */
export function assignedTaskId(env = process.env) {
  const value = String(env?.[HOST_ENV.assignedTask] ?? '').trim();
  if (!PLAUSIBLE_TASK_ID.test(value)) return null;
  // Una plantilla de orquestador sin tarea suele exportar `null` o `undefined` como texto. Tienen
  // forma de id, pero reclamarlas abriría el candado con un reclamo que no apunta a nada.
  if (PLACEHOLDER_TASK_IDS.has(value.toLowerCase())) return null;
  return value;
}

const PLACEHOLDER_TASK_IDS = new Set([
  'null',
  'undefined',
  'none',
  'true',
  'false',
  'todo',
  'tbd',
  'changeme',
  'task',
  'taskid',
  'task_id',
  'clickup_task_id',
]);

/**
 * La regla para preguntar cuando no hay diálogo de preguntas (`questionChannel() === 'texto'`).
 * Una sola frase para que todos los mensajes de la herramienta digan lo mismo.
 */
export const ASK_IN_TEXT =
  'Preguntale al usuario EN TEXTO: terminá tu mensaje con la pregunta y esperá su respuesta. ' +
  'No uses un diálogo de preguntas: en este entorno nadie lo ve.';
