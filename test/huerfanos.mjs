#!/usr/bin/env node
//
// Un reclamo ajeno o viejo no cubre el trabajo de esta sesión.
//
// POR QUÉ EXISTE ESTE SUITE. El 11 dic 2026 se trabajó un día entero en 10 workspaces sin crear ni
// actualizar una sola tarea: 39 reclamos viejos de otras sesiones dejaban el candado abierto y el
// inicio de sesión los anunciaba como "TAREA EN CURSO". Acá se prueba lo que lo reemplaza: el
// candado solo se abre con un reclamo PROPIO y con señales de vida, el inicio de sesión llama
// huérfano a lo demás, y el hook `Stop` exige registro después de escribir código.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');

const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-huerf-'));
process.env.CLAUDE_CONFIG_DIR = claudeHome;

// El import va DESPUÉS de fijar CLAUDE_CONFIG_DIR: `paths.mjs` la lee al resolver, y un import
// estático arriba del todo se llevaría el directorio real de la máquina.
const S = await import('../src/lib/state.mjs');
const P = await import('../src/lib/paths.mjs');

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

const PROJ = P.canonicalProjectKey(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-huerf-proj-')));

// Ids ficticios con la convención del repo: el primer dígito codifica el nivel de la jerarquía.
fs.mkdirSync(path.join(claudeHome, 'clickup-flow'), { recursive: true });
fs.writeFileSync(
  path.join(claudeHome, 'clickup-flow', 'config.json'),
  `${JSON.stringify(
    {
      version: 1,
      identity: { clickup_user_id: '5000000001', confirmed: true, git_emails: [] },
      defaults: { block_writes_without_task: true, ask_new_projects: false, exemption_hours: 0.5 },
      projects: {
        [PROJ]: {
          mode: 'tasks',
          path: PROJ,
          name: 'multi',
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

/** Corre el CLI. `session` simula la sesión de Claude Code donde corre el Bash del agente. */
function cli(args, { stdin = null, session = null } = {}) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, NO_COLOR: '1' };
  if (session) env.CLAUDE_CODE_SESSION_ID = session;
  else delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync('node', [CLI, ...args], {
    env,
    cwd: PROJ,
    encoding: 'utf8',
    input: stdin ?? undefined,
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const hook = (nombre, payload) => cli([nombre], { stdin: JSON.stringify(payload) });

// El hook Stop pide seguir con un contexto para el agente (exit 0 + JSON en stdout), no con un
// bloqueo que el chat muestra como error. `null` = deja cerrar el turno. Ver `cmdStopHook`.
function contextoDeCierre(r) {
  try {
    return JSON.parse(r.out)?.hookSpecificOutput?.additionalContext ?? null;
  } catch {
    return null;
  }
}

const limpiar = () => S.dropState(PROJ);
const ids = () => S.activeClaims(S.readState(PROJ)).map((c) => c.task_id).sort();

/** Hace creer al harness que el `PostToolUse` de las mutaciones ya corrió alguna vez. */
function evidenciaSana() {
  fs.mkdirSync(P.statePath(), { recursive: true });
  fs.writeFileSync(
    path.join(P.statePath(), '_mcp-evidence.json'),
    JSON.stringify({ count: 1, first_seen_at: new Date().toISOString(), last_seen_at: new Date().toISOString() }),
  );
}


const guardWrite = (session) =>
  hook('guard', {
    cwd: PROJ,
    session_id: session,
    tool_name: 'Write',
    tool_input: { file_path: path.join(PROJ, 'src', 'x.js') },
  });

/** Envejece un reclamo: simula que la última señal de vida fue hace `horas`. */
function envejecer(taskId, horas) {
  // `writeState` no se exporta a propósito; el suite edita el archivo del único proyecto del sandbox.
  const archivo = fs
    .readdirSync(P.statePath())
    .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
    .map((f) => path.join(P.statePath(), f))[0];
  const estado = JSON.parse(fs.readFileSync(archivo, 'utf8'));
  const reclamo = estado.claims.find((c) => c.task_id === taskId);
  reclamo.claimed_at = new Date(Date.now() - horas * 3_600_000).toISOString();
  reclamo.resumed_at = null;
  fs.writeFileSync(archivo, JSON.stringify(estado));
}

console.log('\nEL CANDADO SOLO SE ABRE CON UN RECLAMO PROPIO Y VIVO\n');

check('un reclamo propio y reciente abre el candado', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  const g = guardWrite('sesion-a');
  assert(g.code === 0, `bloqueó a quien SÍ reclamó: ${g.err.slice(0, 200)}`);
});

check('el reclamo de OTRA sesión no abre el candado y se nombra como huérfano', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  const g = guardWrite('sesion-b');
  assert(g.code === 2, `dejó escribir amparado por el reclamo de otra sesión (exit ${g.code})`);
  assert(/A-1/.test(g.err), 'no nombró el reclamo ajeno');
  assert(/claim --task-id/.test(g.err) && /release/.test(g.err), 'no ofreció retomar o soltar');
});

check('un reclamo propio pero vencido tampoco abre el candado', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  envejecer('A-1', 5);
  const g = guardWrite('sesion-a');
  assert(g.code === 2, `un reclamo de 5h sin señales abrió el candado (exit ${g.code})`);
});

check('retomar un reclamo vencido ajeno vuelve a abrir el candado', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  envejecer('A-1', 5);
  const r = cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-b' });
  assert(r.code === 0, `no dejó retomar: ${r.err.slice(0, 200)}`);
  assert(guardWrite('sesion-b').code === 0, 'retomada, el candado siguió cerrado');
});

check('una exención de esta sesión sigue funcionando con huérfanos presentes', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  cli(['release', '--task-id', 'A-1', '--force'], { session: 'sesion-a' });
  cli(['exempt', '--reason', 'prueba de regresión'], { session: 'sesion-b' });
  assert(guardWrite('sesion-b').code === 0, 'la exención dejó de abrir el candado');
});

console.log('\nEL INICIO DE SESIÓN NO ANUNCIA RECLAMOS AJENOS COMO "EN CURSO"\n');

check('un reclamo ajeno se anuncia como huérfano, nunca como TAREA EN CURSO', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  const r = hook('session-start', { cwd: PROJ, session_id: 'sesion-b' });
  const texto = r.out + r.err;
  assert(!/TAREA EN CURSO/.test(texto), 'anunció un reclamo ajeno como "ya estás cubierto"');
  assert(/HUÉRFANOS/.test(texto) && /A-1/.test(texto), 'no avisó del huérfano');
});

check('el reclamo propio y vivo sí se anuncia como TAREA EN CURSO', () => {
  limpiar();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  const r = hook('session-start', { cwd: PROJ, session_id: 'sesion-a' });
  assert(/TAREA EN CURSO: A-1/.test(r.out + r.err), 'dejó de anunciar la tarea propia');
});

console.log('\nEL HOOK STOP NO PIDE UN AVANCE EN CADA TURNO\n');

// Decisión del usuario (17 dic 2026, tarea ClickUp 1dfm34yf4hd): comentar en ClickUp al terminar
// solo cuando hace falta. Una tarea que ya tiene registro y solo sumó código no obliga a dejar un
// avance en cada turno; el cierre de la tarea sigue pidiendo su comentario final.
check('reclamo ya registrado + código escrito sin mutación posterior: el turno SÍ termina', () => {
  limpiar();
  evidenciaSana();
  S.recordMcpWrite(PROJ, { tool: 'clickup_update_task', taskId: 'A-1' });
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  assert(guardWrite('sesion-a').code === 0, 'el guard bloqueó una escritura legítima');
  const r = hook('stop-hook', { cwd: PROJ, session_id: 'sesion-a' });
  assert(
    r.code === 0 && contextoDeCierre(r) === null,
    `pidió un avance en ClickUp con la tarea ya registrada: ${r.out.slice(0, 200)}`,
  );
});

check('pero una tarea reclamada sin NINGÚN registro en ClickUp sigue sin dejar terminar', () => {
  limpiar();
  evidenciaSana();
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  guardWrite('sesion-a');
  const r = hook('stop-hook', { cwd: PROJ, session_id: 'sesion-a' });
  const contexto = contextoDeCierre(r) ?? '';
  assert(r.code === 0 && /A-1/.test(contexto), 'dejó terminar con una tarea que ClickUp no conoce');
  assert(/Sin ningún registro en ClickUp/.test(contexto), 'no dijo que falta el registro');
});

check('una mutación MCP posterior al trabajo saldan el aviso', () => {
  limpiar();
  evidenciaSana();
  S.recordMcpWrite(PROJ, { tool: 'clickup_update_task', taskId: 'A-1' });
  cli(['claim', '--task-id', 'A-1', '--title', 'Tarea A'], { session: 'sesion-a' });
  guardWrite('sesion-a');
  S.recordMcpWrite(PROJ, { tool: 'clickup_create_task_comment', taskId: 'A-1' });
  const r = hook('stop-hook', { cwd: PROJ, session_id: 'sesion-a' });
  assert(r.code === 0 && contextoDeCierre(r) === null, `siguió exigiendo tras el comentario: ${r.out.slice(0, 200)}`);
});

console.log(`\n${pass} pasaron, ${fail} fallaron\n`);
if (fail) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.err.message}`);
  console.log(`\nsandbox: ${claudeHome}\n`);
  process.exit(1);
}
fs.rmSync(claudeHome, { recursive: true, force: true });
fs.rmSync(PROJ, { recursive: true, force: true });
console.log('huerfanos: sin hallazgos.\n');
