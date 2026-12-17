#!/usr/bin/env node
//
// `gc` suelta los reclamos que nadie va a soltar, mueve los mal guardados y borra altas pendientes
// huérfanas; `project add-remote` hace que otro remote del mismo repo use el mismo proyecto.
//
// POR QUÉ EXISTE ESTE SUITE. La retro del 12 dic 2026 encontró reclamos de worktrees que Orca ya
// había borrado, y reclamos guardados bajo la carpeta del worktree, donde el candado no los lee.
// Ningún agente los iba a soltar: el que los hizo ya no existe.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');

const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-gc-'));
process.env.CLAUDE_CONFIG_DIR = claudeHome;

// El import va DESPUÉS de fijar CLAUDE_CONFIG_DIR: `paths.mjs` la lee al resolver.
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

const MS_POR_DIA = 86_400_000;
const haceDias = (dias) => new Date(Date.now() - dias * MS_POR_DIA).toISOString();

/** git sin depender de la configuración global de la máquina (nombre, email, hooks). */
function git(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'user.email=pruebas@example.com', '-c', 'user.name=Pruebas', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

// Mismo arreglo que deja Orca: un checkout principal registrado y un worktree enlazado sin
// registrar. Las rutas pasan por realpath porque /tmp puede ser un symlink.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-gc-repo-')));
const PRINCIPAL = P.canonicalProjectKey(path.join(base, 'servicio'));
const WORKTREE = P.canonicalProjectKey(path.join(base, 'pez-globo'));
const CLON_DEL_FORK = P.canonicalProjectKey(path.join(base, 'fork'));
fs.mkdirSync(PRINCIPAL);
git(PRINCIPAL, ['init', '-q']);
git(PRINCIPAL, ['remote', 'add', 'origin', 'git@github.com:acme/servicio.git']);
git(PRINCIPAL, ['commit', '-q', '--allow-empty', '-m', 'inicio']);
git(PRINCIPAL, ['worktree', 'add', '-q', WORKTREE]);
fs.mkdirSync(CLON_DEL_FORK);
git(CLON_DEL_FORK, ['init', '-q']);
git(CLON_DEL_FORK, ['remote', 'add', 'origin', 'https://github.com/otra-org/servicio.git']);

const ENTRADA_REGISTRADA = {
  mode: 'tasks',
  path: PRINCIPAL,
  name: 'servicio',
  git_remote: 'github.com/acme/servicio',
  workspace_id: '1000000001',
  space_id: '2000000001',
  space_name: 'Acme',
  list_id: '4000000001',
  list_name: 'Backlog',
};

const archivoDeConfig = path.join(claudeHome, 'clickup-flow', 'config.json');
function escribirConfig(proyectosExtra = {}) {
  fs.mkdirSync(path.dirname(archivoDeConfig), { recursive: true });
  const config = {
    version: 1,
    identity: { clickup_user_id: '5000000001', confirmed: true, git_emails: [] },
    defaults: { block_writes_without_task: true, ask_new_projects: false, exemption_hours: 0.5 },
    projects: { [PRINCIPAL]: { ...ENTRADA_REGISTRADA }, ...proyectosExtra },
    team: {},
  };
  fs.writeFileSync(archivoDeConfig, `${JSON.stringify(config, null, 2)}\n`);
}
const leerConfig = () => JSON.parse(fs.readFileSync(archivoDeConfig, 'utf8'));

function cli(args, { cwd = PRINCIPAL, stdin = null, session = null } = {}) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, NO_COLOR: '1' };
  if (session) env.CLAUDE_CODE_SESSION_ID = session;
  else delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync('node', [CLI, ...args], { env, cwd, encoding: 'utf8', input: stdin ?? undefined });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Un reclamo guardado bajo una carpeta que después se borra, como un workspace de Orca cerrado. */
function reclamoDeCarpetaBorrada(taskId) {
  const carpeta = fs.realpathSync(fs.mkdtempSync(path.join(base, 'workspace-cerrado-')));
  const clave = P.canonicalProjectKey(carpeta);
  S.addClaim(clave, { taskId, title: 'de un workspace cerrado', session: 'sesion-vieja' });
  fs.rmSync(carpeta, { recursive: true });
  return clave;
}

const archivoDeLog = path.join(claudeHome, 'clickup-flow', 'state', '_gc-log.jsonl');
function limpiarTodo() {
  fs.rmSync(path.join(claudeHome, 'clickup-flow', 'state'), { recursive: true, force: true });
  escribirConfig();
}

console.log('\nRECLAMOS QUE NADIE VA A SOLTAR\n');

check('--dry-run muestra el reclamo de una carpeta borrada y no cambia nada', () => {
  limpiarTodo();
  const clave = reclamoDeCarpetaBorrada('GC-BORRADA');
  const r = cli(['gc', '--dry-run']);
  assert(r.code === 0, `exit ${r.code}: ${r.err}`);
  assert(/soltar\s+GC-BORRADA/.test(r.out) && /la carpeta ya no existe/.test(r.out), 'no lo listó con su motivo');
  assert(S.findClaim(S.readState(clave), 'GC-BORRADA'), 'el dry-run soltó el reclamo');
  assert(!fs.existsSync(archivoDeLog), 'el dry-run escribió el registro');
});

check('sin --dry-run lo suelta y deja una línea en el registro', () => {
  limpiarTodo();
  const clave = reclamoDeCarpetaBorrada('GC-BORRADA');
  const r = cli(['gc']);
  assert(r.code === 0, `exit ${r.code}: ${r.err}`);
  assert(!S.findClaim(S.readState(clave), 'GC-BORRADA'), 'el reclamo sigue ahí');
  const lineas = fs.readFileSync(archivoDeLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert(lineas.length === 1, `esperaba 1 línea de registro, hay ${lineas.length}`);
  assert(lineas[0].taskId === 'GC-BORRADA' && lineas[0].done === true, 'el registro no dice qué soltó');
});

check('correrlo dos veces no hace nada la segunda', () => {
  limpiarTodo();
  reclamoDeCarpetaBorrada('GC-BORRADA');
  cli(['gc']);
  const r = cli(['gc']);
  assert(r.code === 0 && /Nada que limpiar/.test(r.out), `la segunda pasada hizo algo: ${r.out}`);
});

check('--keep protege una tarea aunque su carpeta ya no exista', () => {
  limpiarTodo();
  const clave = reclamoDeCarpetaBorrada('GC-PROTEGIDA');
  reclamoDeCarpetaBorrada('GC-OTRA');
  cli(['gc', '--keep', 'GC-PROTEGIDA, OTRA-QUE-NO-ESTA']);
  assert(S.findClaim(S.readState(clave), 'GC-PROTEGIDA'), 'soltó una tarea protegida');
});

check('suelta el reclamo sin actividad desde hace más de --days, no el reciente', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-VIEJA', session: 'sesion-a', claimedAt: haceDias(5) });
  S.addClaim(PRINCIPAL, { taskId: 'GC-RECIENTE', session: 'sesion-a', claimedAt: haceDias(1) });
  cli(['gc', '--days', '3']);
  const estado = S.readState(PRINCIPAL);
  assert(!S.findClaim(estado, 'GC-VIEJA'), 'no soltó el reclamo de hace 5 días');
  assert(S.findClaim(estado, 'GC-RECIENTE'), 'soltó un reclamo de ayer');
});

check('una mutación reciente en ClickUp cuenta como actividad', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-VIGENTE', session: 'sesion-a', claimedAt: haceDias(10) });
  S.recordMcpWrite(PRINCIPAL, { tool: 'clickup_create_task_comment', taskId: 'GC-VIGENTE', at: haceDias(1) });
  cli(['gc', '--days', '3']);
  assert(S.findClaim(S.readState(PRINCIPAL), 'GC-VIGENTE'), 'soltó una tarea comentada ayer');
});

check('--days rechaza cero, negativos, texto y menos de un día', () => {
  limpiarTodo();
  for (const valor of ['0', '-2', 'tres', '0.01']) {
    const r = cli(['gc', '--days', valor]);
    assert(r.code === 1 && /--days/.test(r.err), `aceptó --days ${valor} (exit ${r.code})`);
  }
});

check('--days sin valor falla en vez de cortar a un día en silencio', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-DOS-DIAS', session: 'sesion-a', claimedAt: haceDias(2) });
  const r = cli(['gc', '--days']);
  assert(r.code === 1 && /--days/.test(r.err), `aceptó --days sin valor (exit ${r.code})`);
  assert(S.findClaim(S.readState(PRINCIPAL), 'GC-DOS-DIAS'), 'soltó un reclamo con un --days vacío');
});

check('un reclamo sin fecha legible no se da por inactivo: se conserva y se informa', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-SIN-FECHA', session: 'sesion-a', claimedAt: 'no-es-fecha' });
  const r = cli(['gc', '--days', '30']);
  assert(S.findClaim(S.readState(PRINCIPAL), 'GC-SIN-FECHA'), 'soltó un reclamo sin fecha como inactivo');
  assert(/GC-SIN-FECHA/.test(r.out) && /fecha/.test(r.out), 'no avisó del reclamo sin fecha');
});

check('al soltar un reclamo abandonado también se va su deuda de sincronización', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-DEUDA', session: 'sesion-a', claimedAt: haceDias(5) });
  S.setSyncFailed(PRINCIPAL, { taskId: 'GC-DEUDA', reason: 'se cerró sin registrar' });
  S.setSyncFailed(PRINCIPAL, { taskId: 'OTRA-DEUDA', reason: 'de otra tarea' });
  cli(['gc', '--days', '3']);
  const deudas = S.readState(PRINCIPAL).sync_failed.map((d) => d.task_id);
  assert(!deudas.includes('GC-DEUDA'), 'quedó la deuda de una tarea que ya nadie tiene');
  assert(deudas.includes('OTRA-DEUDA'), 'borró la deuda de otra tarea');
});

check('al soltarlo se borra su cronómetro parado, no el de otra tarea', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-RELOJ', session: 'sesion-a', claimedAt: haceDias(5) });
  S.recordTimerEvent(PRINCIPAL, { tool: 'clickup_start_time_tracking', taskId: 'GC-RELOJ', at: haceDias(5), running: true });
  S.recordTimerEvent(PRINCIPAL, { tool: 'clickup_stop_time_tracking', taskId: 'GC-RELOJ', at: haceDias(5), running: false });
  cli(['gc', '--days', '3']);
  assert(!S.readState(PRINCIPAL).timer, 'quedó el registro del cronómetro de una tarea soltada');
});

console.log('\nRECLAMOS GUARDADOS BAJO EL WORKTREE\n');

check('mueve el reclamo al proyecto registrado sin perder su verificación', () => {
  limpiarTodo();
  S.recordMcpWrite(WORKTREE, { tool: 'clickup_update_task', taskId: 'GC-WT' });
  S.addClaim(WORKTREE, { taskId: 'GC-WT', title: 'desde el worktree', session: 'sesion-wt' });
  const r = cli(['gc']);
  assert(r.code === 0, `exit ${r.code}: ${r.err}`);
  assert(!S.findClaim(S.readState(WORKTREE), 'GC-WT'), 'quedó también en el archivo del worktree');
  const movido = S.findClaim(S.readState(PRINCIPAL), 'GC-WT');
  assert(movido, 'no llegó al archivo del proyecto');
  assert(movido.session === 'sesion-wt', 'perdió la sesión dueña');
  assert(movido.worktree === WORKTREE, `no anotó la carpeta de origen: ${movido.worktree}`);
  assert(movido.verified_at, 'perdió la verificación: la sesión quedaría debiendo un registro hecho');
});

check('el reclamo movido conserva sus mutaciones: release lo suelta sin --force', () => {
  limpiarTodo();
  // Con el hook de evidencia funcionando, `release` exige ver mutaciones antes de soltar.
  S.markEvidenceSeen();
  S.addClaim(WORKTREE, { taskId: 'GC-EVID', title: 'con avance registrado', session: 'sesion-wt' });
  S.recordMcpWrite(WORKTREE, { tool: 'clickup_create_task_comment', taskId: 'GC-EVID' });
  cli(['gc']);
  const r = cli(['release', '--task-id', 'GC-EVID'], { cwd: WORKTREE, session: 'sesion-wt' });
  assert(r.code === 0, `release pidió --force tras el movimiento: ${r.err.split('\n')[0]}`);
  assert(!S.findClaim(S.readState(PRINCIPAL), 'GC-EVID'), 'el reclamo no se soltó');
});

check('después de moverlo, la sesión del worktree sigue pudiendo escribir', () => {
  limpiarTodo();
  S.addClaim(WORKTREE, { taskId: 'GC-WT', title: 'desde el worktree', session: 'sesion-wt' });
  cli(['gc']);
  const r = cli(['guard'], {
    cwd: WORKTREE,
    session: 'sesion-wt',
    stdin: JSON.stringify({
      cwd: WORKTREE,
      session_id: 'sesion-wt',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(WORKTREE, 'src', 'app.js'), old_string: 'a', new_string: 'b' },
    }),
  });
  assert(r.code === 0, `bloqueó al dueño del reclamo movido: ${r.err.split('\n')[0]}`);
});

check('si el proyecto ya tiene esa tarea, no la pisa y lo informa', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-DOBLE', session: 'sesion-principal' });
  S.addClaim(WORKTREE, { taskId: 'GC-DOBLE', session: 'sesion-wt' });
  const r = cli(['gc']);
  assert(/no se pudo/.test(r.out), 'no informó el conflicto');
  assert(S.findClaim(S.readState(PRINCIPAL), 'GC-DOBLE').session === 'sesion-principal', 'pisó el reclamo del proyecto');
  assert(S.findClaim(S.readState(WORKTREE), 'GC-DOBLE'), 'borró el reclamo que no pudo mover');
});

check('release en un worktree con un reclamo mal guardado sugiere gc', () => {
  limpiarTodo();
  S.addClaim(PRINCIPAL, { taskId: 'GC-OTRA-VIVA', session: 'sesion-principal' });
  S.addClaim(WORKTREE, { taskId: 'GC-VIEJO-WT', session: 'sesion-wt' });
  const r = cli(['release', '--task-id', 'GC-VIEJO-WT'], { cwd: WORKTREE, session: 'sesion-wt' });
  assert(r.code === 1 && /\bgc\b/.test(r.err), `no sugirió gc: ${r.err.slice(0, 200)}`);
});

check('timer clear desde un worktree borra el cronómetro que el hook guardó en el proyecto', () => {
  limpiarTodo();
  S.recordTimerEvent(PRINCIPAL, { tool: 'clickup_start_time_tracking', taskId: 'GC-T', running: true });
  const r = cli(['timer', 'clear'], { cwd: WORKTREE });
  assert(/borrado/.test(r.out), `no encontró el cronómetro: ${r.out.split('\n')[0]}`);
  assert(!S.readState(PRINCIPAL).timer, 'el cronómetro sigue anotado en el proyecto');
});

console.log('\nALTAS PENDIENTES HUÉRFANAS\n');

check('borra la alta pendiente de una carpeta que ya no existe, y nada más', () => {
  const desaparecida = path.join(base, 'ya-no-existe');
  const viva = P.canonicalProjectKey(CLON_DEL_FORK);
  const decididaSinCarpeta = path.join(base, 'excluida-borrada');
  limpiarTodo();
  escribirConfig({
    [desaparecida]: { mode: 'pending', path: desaparecida },
    [viva]: { mode: 'pending', path: viva },
    [decididaSinCarpeta]: { mode: 'excluded', path: decididaSinCarpeta },
  });
  cli(['gc']);
  const proyectos = leerConfig().projects;
  assert(!proyectos[desaparecida], 'no borró la alta pendiente sin carpeta');
  assert(proyectos[viva], 'borró una alta pendiente de un repo que existe');
  assert(proyectos[decididaSinCarpeta], 'borró una decisión del usuario');
  assert(proyectos[PRINCIPAL], 'borró el proyecto registrado');
});

// Medido el 17 dic 2026: workspaces de Orca quedaron pendientes (o con una copia del destino
// hecha con adopt) aunque su repo ya estaba configurado. Desde que un worktree hereda la decisión
// de su repo, esas entradas solo esconden la configuración buena (idioma, público).

check('borra el pendiente de un worktree cuyo repo ya está decidido; --dry-run solo lo muestra', () => {
  limpiarTodo();
  escribirConfig({ [WORKTREE]: { mode: 'pending', path: WORKTREE, git_remote: 'github.com/acme/servicio' } });
  const plan = cli(['gc', '--dry-run']);
  assert(/borrar-alta-pendiente/.test(plan.out) && plan.out.includes(WORKTREE), `no lo mostró: ${plan.out}`);
  assert(leerConfig().projects[WORKTREE], '--dry-run cambió el registro');
  cli(['gc']);
  assert(!leerConfig().projects[WORKTREE], 'no borró el pendiente');
  assert(leerConfig().projects[PRINCIPAL], 'borró el repo configurado');
});

check('borra la copia que dejó un adopt hecho desde un worktree de su propio repo', () => {
  limpiarTodo();
  escribirConfig({ [WORKTREE]: { ...ENTRADA_REGISTRADA, path: WORKTREE, adopted_from: PRINCIPAL } });
  const plan = cli(['gc', '--dry-run']);
  assert(/borrar-copia-de-worktree/.test(plan.out), `no la mostró: ${plan.out}`);
  cli(['gc']);
  assert(!leerConfig().projects[WORKTREE], 'no borró la copia');
});

check('borra la copia de un worktree aunque haya copiado de otro workspace (adopt en cadena)', () => {
  limpiarTodo();
  const workspaceAnterior = path.join(base, 'workspace-anterior');
  escribirConfig({ [WORKTREE]: { ...ENTRADA_REGISTRADA, path: WORKTREE, adopted_from: workspaceAnterior } });
  cli(['gc']);
  assert(!leerConfig().projects[WORKTREE], 'no borró la copia en cadena');
});

check('al borrar la copia, el reclamo guardado bajo el worktree se mueve al repo en la misma pasada', () => {
  limpiarTodo();
  escribirConfig({ [WORKTREE]: { ...ENTRADA_REGISTRADA, path: WORKTREE, adopted_from: PRINCIPAL } });
  S.addClaim(WORKTREE, { taskId: 'TAREA-COPIA', title: 'bajo la copia', session: 'sesion-a' });
  cli(['gc']);
  assert(S.findClaim(S.readState(PRINCIPAL), 'TAREA-COPIA'), 'el reclamo no llegó al repo');
  assert(!S.findClaim(S.readState(WORKTREE), 'TAREA-COPIA'), 'el reclamo siguió bajo el worktree');
});

check('no borra una copia que se personalizó después del adopt (rol o contraparte)', () => {
  limpiarTodo();
  escribirConfig({ [WORKTREE]: { ...ENTRADA_REGISTRADA, path: WORKTREE, adopted_from: PRINCIPAL, role: 'backend' } });
  cli(['gc']);
  assert(leerConfig().projects[WORKTREE], 'borró una entrada personalizada');
});

check('no borra la copia de una carpeta cuyo disco tampoco está (puede estar desmontado)', () => {
  limpiarTodo();
  const enDiscoAusente = path.join(base, 'disco-desmontado', 'workspace');
  escribirConfig({ [enDiscoAusente]: { ...ENTRADA_REGISTRADA, path: enDiscoAusente, adopted_from: PRINCIPAL } });
  cli(['gc']);
  assert(leerConfig().projects[enDiscoAusente], 'borró una entrada de un disco que no está');
});

check('sí borra la copia de un workspace cerrado cuya carpeta madre existe', () => {
  limpiarTodo();
  const cerrado = path.join(base, 'workspace-cerrado-de-orca');
  escribirConfig({ [cerrado]: { ...ENTRADA_REGISTRADA, path: cerrado, adopted_from: PRINCIPAL } });
  cli(['gc']);
  assert(!leerConfig().projects[cerrado], 'no borró la copia de un workspace cerrado');
});

check('no borra lo que el usuario decidió distinto: otra lista, u otro clon que adoptó', () => {
  limpiarTodo();
  escribirConfig({
    [WORKTREE]: { ...ENTRADA_REGISTRADA, path: WORKTREE, adopted_from: PRINCIPAL, list_id: '4000000002' },
    [CLON_DEL_FORK]: { ...ENTRADA_REGISTRADA, path: CLON_DEL_FORK, adopted_from: PRINCIPAL },
  });
  cli(['gc']);
  const proyectos = leerConfig().projects;
  assert(proyectos[WORKTREE], 'borró un worktree configurado con otra lista');
  assert(proyectos[CLON_DEL_FORK], 'borró otro clon que adoptó el destino');
});

console.log('\nALIAS DE REMOTES\n');

check('un clon con otro remote no es el proyecto hasta agregar el alias', () => {
  limpiarTodo();
  const antes = cli(['project', 'show'], { cwd: CLON_DEL_FORK });
  assert(antes.code === 1, 'el fork ya resolvía al proyecto sin alias');
  const r = cli(['project', 'add-remote', '--remote', 'https://github.com/otra-org/servicio.git']);
  assert(r.code === 0, `exit ${r.code}: ${r.err}`);
  const despues = cli(['project', 'show'], { cwd: CLON_DEL_FORK });
  assert(despues.code === 0 && despues.out.includes(PRINCIPAL), 'el fork no resolvió al proyecto');
});

check('agregar el mismo alias dos veces lo deja una sola vez', () => {
  cli(['project', 'add-remote', '--remote', 'git@github.com:otra-org/servicio.git']);
  const aliases = leerConfig().projects[PRINCIPAL].git_remote_aliases;
  assert(aliases.length === 1 && aliases[0] === 'github.com/otra-org/servicio', `quedó ${JSON.stringify(aliases)}`);
});

check('add-remote sin --remote o fuera de un proyecto falla con un mensaje claro', () => {
  const sinRemote = cli(['project', 'add-remote']);
  assert(sinRemote.code === 1 && /--remote/.test(sinRemote.err), 'aceptó un alias vacío');
  const afuera = cli(['project', 'add-remote', '--remote', 'github.com/x/y'], { cwd: base });
  assert(afuera.code === 1 && /no está registrada/.test(afuera.err), 'agregó un alias a nada');
});

console.log(`\n${pass} ok, ${fail} fail`);
console.log(`sandbox: ${claudeHome}`);
if (fail) process.exit(1);
