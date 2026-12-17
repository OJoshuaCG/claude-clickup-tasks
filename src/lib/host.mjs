// Lo que la herramienta necesita saber del entorno donde corre el agente, sin atarse a ninguno.
//
// clickup-flow funciona igual dentro de Claude Code solo, de Orca, de herdr o de cualquier otro
// orquestador. Por eso aquí, en general, no se reconoce a cada programa por su nombre: se leen
// señales genéricas que cualquiera de ellos puede dar, y una variable propia que siempre gana.
// La única excepción es el chat nativo de Orca (ver `isOrchestratorChat`): no hay una señal
// genérica que lo distinga de una terminal de workspace, y la diferencia decide cómo preguntar.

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
 *   ORCA_CHAT_SCRATCH_DIR        la pone Orca en su chat nativo, donde la persona lee el diálogo.
 *   ORCA_TERMINAL_HANDLE, ORCA_PANE_KEY, ORCA_AGENT_PANE
 *                                las pone Orca en una terminal de workspace (donde trabajan los
 *                                bots): con cualquiera de ellas no es el chat nativo.
 */
export const HOST_ENV = Object.freeze({
  unattended: 'CLICKUP_FLOW_UNATTENDED',
  claudeCodeAttended: 'CLAUDE_CODE_SESSION_ATTENDED',
  assignedTask: 'CLICKUP_TASK_ID',
  orchestratorChat: 'ORCA_CHAT_SCRATCH_DIR',
  orchestratorTerminals: Object.freeze(['ORCA_TERMINAL_HANDLE', 'ORCA_PANE_KEY', 'ORCA_AGENT_PANE']),
});

const hasValue = (env, name) => String(env?.[name] ?? '').trim() !== '';

/**
 * ¿Es el chat nativo de un orquestador, donde la persona habla directo con el agente?
 *
 * Claude Code marca esas sesiones con ATTENDED=0 porque las lanza otro programa, pero el chat de
 * Orca sí muestra el diálogo de preguntas. Una terminal de workspace, no: ahí trabajan los bots,
 * y sus preguntas las contesta Joel, que solo lee texto. Decisión del usuario, 17 dic 2026.
 */
export function isOrchestratorChat(env = process.env) {
  if (!hasValue(env, HOST_ENV.orchestratorChat)) return false;
  return !HOST_ENV.orchestratorTerminals.some((name) => hasValue(env, name));
}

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
 * POR QUÉ IMPORTA. En las terminales de workspace de Orca el diálogo está bloqueado y las
 * preguntas las contesta un bot que solo lee texto: una pregunta hecha con el diálogo no la ve
 * nadie, el agente espera, y el proyecto queda sin decidir. En el chat nativo, en cambio, la
 * persona sí ve el diálogo (ver `isOrchestratorChat`).
 */
export function questionChannel(env = process.env) {
  const unattended = readFlag(env, HOST_ENV.unattended);
  if (unattended !== null) return unattended ? 'texto' : 'dialogo';
  if (isOrchestratorChat(env)) return 'dialogo';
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
