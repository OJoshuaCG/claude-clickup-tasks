#!/usr/bin/env node
//
// `doctor` avisa de reclamos olvidados y de evidencia detenida, y el registro de evidencia
// reconoce cualquier conector de ClickUp.
//
// POR QUÉ EXISTE ESTE SUITE. En la retro del 12 dic 2026, `doctor` respondía "Todo en orden" con
// 39 reclamos de hasta tres meses y con la evidencia parada desde hacía una semana, y los
// matchers solo reconocían el conector `mcp__claude_ai_ClickUp__`.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');

const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-diag-'));
process.env.CLAUDE_CONFIG_DIR = claudeHome;

// El import va DESPUÉS de fijar CLAUDE_CONFIG_DIR: `paths.mjs` la lee al resolver, y un import
// estático arriba del todo se llevaría el directorio real de la máquina.
const S = await import('../src/lib/state.mjs');
const SET = await import('../src/lib/settings.mjs');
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

const PROJ = P.canonicalProjectKey(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-diag-proj-')));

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

const limpiar = () => S.dropState(PROJ);
const ids = () => S.activeClaims(S.readState(PROJ)).map((c) => c.task_id).sort();

/** Reescribe la marca global de evidencia como si la última mutación fuera de hace `dias`. */
function evidenciaDeHace(dias) {
  const cuando = new Date(Date.now() - dias * 86_400_000).toISOString();
  fs.mkdirSync(P.statePath(), { recursive: true });
  fs.writeFileSync(
    path.join(P.statePath(), '_mcp-evidence.json'),
    JSON.stringify({ count: 1, first_seen_at: cuando, last_seen_at: cuando }),
  );
}

/** Envejece un reclamo: simula que la última señal de vida fue hace `horas`. */
function envejecer(taskId, horas) {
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

console.log('\nLOS MATCHERS RECONOCEN CUALQUIER CONECTOR DE CLICKUP\n');

const casa = (patron, herramienta) => new RegExp(patron).test(herramienta);

check('la evidencia de escritura casa con el conector de claude.ai y con otro de ClickUp', () => {
  const escritura = SET.mcpWriteMatcher();
  assert(casa(escritura, 'mcp__claude_ai_ClickUp__clickup_create_task'), 'perdió el conector de claude.ai');
  assert(casa(escritura, 'mcp__clickup__clickup_update_task'), 'no reconoce un servidor llamado clickup');
  assert(casa(escritura, 'mcp__mi_ClickUp_local__clickup_create_comment'), 'no reconoce otro nombre con ClickUp');
});

check('pero no casa con servidores ajenos ni con herramientas que no son de escritura', () => {
  const escritura = SET.mcpWriteMatcher();
  assert(!casa(escritura, 'mcp__jira__clickup_create_task'), 'aceptó un servidor sin ClickUp en el nombre');
  assert(!casa(escritura, 'mcp__clickup__clickup_get_task'), 'una LECTURA contaría como evidencia');
  assert(!casa(escritura, 'mcp__clickup__clickup_start_time_tracking'), 'el cronómetro contaría como evidencia');
  assert(!casa(escritura, 'mcp__clickup__clickup_create_task_extra'), 'el nombre de la herramienta dejó de estar anclado');
});

check('lectura y cronómetro también aceptan otro conector, cada uno en su carril', () => {
  assert(casa(SET.mcpReadMatcher(), 'mcp__clickup__clickup_get_task'), 'lectura: no reconoce otro conector');
  assert(casa(SET.mcpTimeChargeMatcher(), 'mcp__clickup__clickup_start_time_tracking'),
    'el candado del cronómetro se saltaría con otro conector');
  assert(!casa(SET.mcpTimeChargeMatcher(), 'mcp__clickup__clickup_stop_time_tracking'),
    'parar el reloj nunca se bloquea');
});

check('el sync-hook registra evidencia llegada por otro conector', () => {
  limpiar();
  evidenciaDeHace(0);
  cli(['claim', '--task-id', 'TAREA-1', '--title', 'Tarea A']);
  hook('sync-hook', {
    cwd: PROJ,
    tool_name: 'mcp__clickup__clickup_create_task_comment',
    tool_input: { task_id: 'TAREA-1', comment_text: 'PROGRESS' },
    tool_response: { id: 'comentario-1' },
  });
  assert(S.claimVerified(S.findClaim(S.readState(PROJ), 'TAREA-1')), 'no verificó la tarea');
});

console.log('\nDOCTOR AVISA DE RECLAMOS VIEJOS Y EVIDENCIA DETENIDA\n');

check('un reclamo sin señales hace más de 24 h aparece como problema', () => {
  limpiar();
  evidenciaDeHace(0);
  cli(['claim', '--task-id', 'VIEJO-1', '--title', 'olvidada']);
  envejecer('VIEJO-1', 30);
  const r = cli(['doctor']);
  assert(/reclamos viejos/.test(r.out) && /VIEJO-1/.test(r.out), 'no avisó del reclamo olvidado');
  assert(!/^Todo en orden/m.test(r.out), 'siguió diciendo "Todo en orden"');
});

check('un reclamo reciente no se marca como viejo', () => {
  limpiar();
  evidenciaDeHace(0);
  cli(['claim', '--task-id', 'NUEVO-1', '--title', 'reciente']);
  assert(!/reclamos viejos/.test(cli(['doctor']).out), 'marcó como viejo un reclamo de recién');
});

check('evidencia parada hace días con un reclamo posterior: DETENIDA', () => {
  limpiar();
  evidenciaDeHace(3);
  cli(['claim', '--task-id', 'NUEVO-1', '--title', 'reciente']);
  assert(/DETENIDA/.test(cli(['doctor']).out), 'no avisó que la evidencia dejó de moverse');
});

check('evidencia parada sin nada reclamado después: no es alarma', () => {
  limpiar();
  evidenciaDeHace(3);
  assert(!/DETENIDA/.test(cli(['doctor']).out), 'alarmó sin trabajo posterior a la evidencia');
});

console.log(`\n${pass} pasaron, ${fail} fallaron\n`);
if (fail) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.err.message}`);
  console.log(`\nsandbox: ${claudeHome}\n`);
  process.exit(1);
}
fs.rmSync(claudeHome, { recursive: true, force: true });
fs.rmSync(PROJ, { recursive: true, force: true });
console.log('diagnostico: sin hallazgos.\n');
