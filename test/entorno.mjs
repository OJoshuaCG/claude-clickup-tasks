#!/usr/bin/env node
//
// La herramienta funciona en cualquier entorno: pregunta en texto cuando nadie ve el diálogo de
// preguntas, y reclama sola la tarea que un orquestador le asigna por variable de entorno.
//
// POR QUÉ EXISTE ESTE SUITE. En Orca el diálogo de preguntas está bloqueado y los agentes corren
// sin una persona mirando esa ventana; la retro del 12 dic 2026 pidió un modo sin preguntas
// interactivas y una forma de pasarle la tarea al agente. Se resolvió con señales genéricas, no
// reconociendo a Orca por su nombre, para que valga igual en herdr o en cualquier otro.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');

const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-entorno-'));
process.env.CLAUDE_CONFIG_DIR = claudeHome;

// El import va DESPUÉS de fijar CLAUDE_CONFIG_DIR: `paths.mjs` la lee al resolver.
const S = await import('../src/lib/state.mjs');
const P = await import('../src/lib/paths.mjs');
const H = await import('../src/lib/host.mjs');

let pass = 0;
let fail = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ok   ${name}`);
  } catch (err) {
    fail++;
    failures.push({ name, err });
    console.log(`  FAIL ${name}\n         ${err.message}`);
  }
}
function assert(c, m) {
  if (!c) throw new Error(m || 'assertion failed');
}

/** Un proyecto de mentira con `.git`, como uno real. */
function carpetaDeProyecto(prefijo) {
  const dir = P.canonicalProjectKey(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefijo))));
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}
const PROJ = carpetaDeProyecto('cf-entorno-proj-');
const NUEVO = carpetaDeProyecto('cf-entorno-nuevo-');

fs.mkdirSync(path.join(claudeHome, 'clickup-flow'), { recursive: true });
fs.writeFileSync(
  path.join(claudeHome, 'clickup-flow', 'config.json'),
  `${JSON.stringify(
    {
      version: 1,
      identity: { clickup_user_id: '5000000001', confirmed: true, git_emails: [] },
      defaults: { block_writes_without_task: true, ask_new_projects: true, exemption_hours: 0.5 },
      projects: {
        [PROJ]: {
          mode: 'tasks',
          path: PROJ,
          name: 'entorno',
          workspace_id: '1000000001',
          space_id: '2000000001',
          space_name: 'Acme',
          list_id: '4000000001',
          list_name: 'Backlog',
        },
      },
      team: {},
    },
    null,
    2,
  )}\n`,
);

// Las variables de entorno que este suite controla. Se borran de lo heredado para que el
// resultado no dependa de dónde se corran las pruebas (dentro de Orca, por ejemplo, vale 0).
const VARIABLES_CONTROLADAS = [
  'CLAUDE_CODE_SESSION_ID',
  H.HOST_ENV.unattended,
  H.HOST_ENV.claudeCodeAttended,
  H.HOST_ENV.assignedTask,
  H.HOST_ENV.orchestratorChat,
  ...H.HOST_ENV.orchestratorTerminals,
];

/** Corre el CLI desde `cwd` con exactamente las variables de `entorno`. */
function cli(args, { cwd = PROJ, stdin = null, entorno = {} } = {}) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, NO_COLOR: '1' };
  for (const nombre of VARIABLES_CONTROLADAS) delete env[nombre];
  Object.assign(env, entorno);
  const r = spawnSync('node', [CLI, ...args], { env, cwd, encoding: 'utf8', input: stdin ?? undefined });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

// El hook Stop pide seguir con un contexto para el agente (exit 0 + JSON en stdout), no con un
// bloqueo que el chat muestra como error. `null` = deja cerrar el turno. Ver `cmdStopHook`.
function contextoDeCierre(r) {
  try {
    return JSON.parse(r.out)?.hookSpecificOutput?.additionalContext ?? null;
  } catch {
    return null;
  }
}

function editar(cwd, entorno, session = 'sesion-a') {
  return cli(['guard'], {
    cwd,
    entorno: { CLAUDE_CODE_SESSION_ID: session, ...entorno },
    stdin: JSON.stringify({
      cwd,
      session_id: session,
      prompt_id: `solicitud-${Math.random()}`,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(cwd, 'src', 'app.js'), old_string: 'a', new_string: 'b' },
    }),
  });
}

const inicioDeSesion = (entorno) =>
  cli(['session-start'], { entorno, stdin: JSON.stringify({ cwd: PROJ, session_id: 'sesion-a' }) });

const limpiar = () => S.dropState(PROJ);

/** El hook de evidencia ya corrió una vez: sin esto el cierre de turno falla ABIERTO a propósito. */
function evidenciaSana() {
  fs.mkdirSync(P.statePath(), { recursive: true });
  const ahora = new Date().toISOString();
  fs.writeFileSync(
    path.join(P.statePath(), '_mcp-evidence.json'),
    JSON.stringify({ count: 1, first_seen_at: ahora, last_seen_at: ahora }),
  );
}

console.log('\nCÓMO PREGUNTAR, SEGÚN EL ENTORNO\n');

check('sin ninguna señal se usa el diálogo, como siempre', () => {
  assert(H.questionChannel({}) === 'dialogo', 'cambió el comportamiento por defecto');
});

check('Claude Code sin nadie mirando el diálogo (ATTENDED=0) pregunta en texto', () => {
  assert(H.questionChannel({ CLAUDE_CODE_SESSION_ATTENDED: '0' }) === 'texto', 'no leyó la señal');
  assert(H.questionChannel({ CLAUDE_CODE_SESSION_ATTENDED: '1' }) === 'dialogo', 'leyó al revés');
});

check('la variable propia gana sobre la del entorno, en los dos sentidos', () => {
  assert(
    H.questionChannel({ CLICKUP_FLOW_UNATTENDED: '1', CLAUDE_CODE_SESSION_ATTENDED: '1' }) === 'texto',
    'no forzó el modo texto',
  );
  assert(
    H.questionChannel({ CLICKUP_FLOW_UNATTENDED: '0', CLAUDE_CODE_SESSION_ATTENDED: '0' }) === 'dialogo',
    'no forzó el diálogo',
  );
});

// Decisión del usuario, 17 dic 2026: en el chat nativo de Orca la persona habla directo con el
// agente y el diálogo sí se ve. En las terminales de workspace trabajan los bots, cuyas preguntas
// contesta Joel, que solo lee texto.
const CHAT_NATIVO = { CLAUDE_CODE_SESSION_ATTENDED: '0', ORCA_CHAT_SCRATCH_DIR: '/tmp/chat-scratch/abc' };

check('el chat nativo de Orca pregunta con diálogo aunque Claude Code diga ATTENDED=0', () => {
  assert(H.questionChannel(CHAT_NATIVO) === 'dialogo', 'mandó a texto en el chat donde la persona lee');
});

check('una terminal de workspace sigue en texto aunque tenga carpeta de chat', () => {
  for (const handle of ['ORCA_TERMINAL_HANDLE', 'ORCA_PANE_KEY', 'ORCA_AGENT_PANE']) {
    assert(H.questionChannel({ ...CHAT_NATIVO, [handle]: 'pane-1' }) === 'texto', `${handle} no la marcó como terminal`);
  }
});

check('una carpeta de chat vacía no cuenta como chat nativo', () => {
  assert(H.questionChannel({ ...CHAT_NATIVO, ORCA_CHAT_SCRATCH_DIR: '  ' }) === 'texto', 'tomó una variable vacía');
});

check('la variable propia gana también sobre el chat nativo', () => {
  assert(H.questionChannel({ ...CHAT_NATIVO, CLICKUP_FLOW_UNATTENDED: '1' }) === 'texto', 'no forzó el texto');
});

check('un valor ilegible no cambia nada', () => {
  assert(H.questionChannel({ CLICKUP_FLOW_UNATTENDED: 'quizas' }) === 'dialogo', 'tomó basura como señal');
});

check('en un proyecto sin decidir, sin diálogo, el candado pide preguntar en texto', () => {
  const r = editar(NUEVO, { CLAUDE_CODE_SESSION_ATTENDED: '0' });
  assert(r.code === 2, `no preguntó (exit ${r.code})`);
  assert(/EN TEXTO/.test(r.err), 'no dijo que pregunte en texto');
  assert(!/AskUserQuestion/.test(r.err), 'siguió mandando a un diálogo que nadie ve');
});

check('en un proyecto sin decidir, con diálogo, el mensaje sigue siendo el de siempre', () => {
  const r = editar(NUEVO, {});
  assert(r.code === 2 && /AskUserQuestion/.test(r.err), 'cambió el mensaje para quien sí tiene diálogo');
});

check('el aviso de inicio dice que se pregunte en texto cuando no hay diálogo', () => {
  limpiar();
  assert(/EN TEXTO/.test(inicioDeSesion({ CLICKUP_FLOW_UNATTENDED: '1' }).out), 'no lo avisó');
  assert(!/EN TEXTO/.test(inicioDeSesion({}).out), 'lo avisó también con diálogo');
});

console.log('\nLA TAREA QUE ASIGNA EL ORQUESTADOR\n');

check('solo se acepta un id que parece de ClickUp', () => {
  assert(H.assignedTaskId({ CLICKUP_TASK_ID: ' 86e1jngr5 ' }) === '86e1jngr5', 'no aceptó un id normal');
  assert(H.assignedTaskId({ CLICKUP_TASK_ID: 'DEV-1234' }) === 'DEV-1234', 'no aceptó un custom id');
  assert(H.assignedTaskId({ CLICKUP_TASK_ID: 'x' }) === null, 'aceptó un id demasiado corto');
  assert(H.assignedTaskId({ CLICKUP_TASK_ID: 'a b; rm -rf' }) === null, 'aceptó basura');
  assert(H.assignedTaskId({}) === null, 'inventó una tarea');
});

check('un valor de relleno de una plantilla no se toma por una tarea', () => {
  for (const relleno of ['null', 'NULL', 'undefined', 'none', 'true', 'false', 'TODO', 'changeme']) {
    assert(H.assignedTaskId({ CLICKUP_TASK_ID: relleno }) === null, `aceptó "${relleno}" como tarea`);
  }
});

check('con CLICKUP_TASK_ID=undefined el candado sigue pidiendo tarea', () => {
  limpiar();
  const r = editar(PROJ, { CLICKUP_TASK_ID: 'undefined' });
  assert(r.code === 2, `abrió el candado con un reclamo falso (exit ${r.code})`);
  assert(!S.findClaim(S.readState(PROJ), 'undefined'), 'reclamó la tarea "undefined"');
});

check('con CLICKUP_TASK_ID, la primera escritura reclama esa tarea y deja escribir', () => {
  limpiar();
  const r = editar(PROJ, { CLICKUP_TASK_ID: 'TAREA-ENV1' });
  assert(r.code === 0, `bloqueó: ${r.err.split('\n')[0]}`);
  const reclamo = S.findClaim(S.readState(PROJ), 'TAREA-ENV1');
  assert(reclamo, 'no quedó reclamada');
  assert(reclamo.session === 'sesion-a', 'el reclamo no quedó a nombre de esta sesión');
  assert(reclamo.unsynced_work === true, 'no quedó marcada la deuda de registrar el avance');
});

check('la tarea asignada sigue exigiendo el registro al cerrar el turno', () => {
  limpiar();
  evidenciaSana();
  editar(PROJ, { CLICKUP_TASK_ID: 'TAREA-ENV2' });
  const r = cli(['stop-hook'], {
    entorno: { CLAUDE_CODE_SESSION_ID: 'sesion-a' },
    stdin: JSON.stringify({ cwd: PROJ, session_id: 'sesion-a' }),
  });
  assert(r.code === 0 && /TAREA-ENV2/.test(contextoDeCierre(r) ?? ''), 'dejó cerrar el turno sin registrar nada en ClickUp');
});

check('no le quita la tarea a otra sesión que la tiene viva', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-ENV3', '--title', 'de otra sesión'], {
    entorno: { CLAUDE_CODE_SESSION_ID: 'sesion-otra' },
  });
  const r = editar(PROJ, { CLICKUP_TASK_ID: 'TAREA-ENV3' });
  assert(r.code === 2, 'dejó escribir usando el reclamo de otra sesión');
  assert(S.findClaim(S.readState(PROJ), 'TAREA-ENV3').session === 'sesion-otra', 'le cambió el dueño');
});

check('el aviso de inicio anuncia la tarea asignada', () => {
  limpiar();
  const out = inicioDeSesion({ CLICKUP_TASK_ID: 'TAREA-ENV4' }).out;
  assert(/TAREA ASIGNADA POR EL ENTORNO/.test(out) && /TAREA-ENV4/.test(out), 'no la anunció');
});

console.log(`\n${pass} ok, ${fail} fail`);
console.log(`sandbox: ${claudeHome}`);
if (fail) process.exit(1);
