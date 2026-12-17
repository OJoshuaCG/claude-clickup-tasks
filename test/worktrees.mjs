#!/usr/bin/env node
//
// Los reclamos hechos desde un worktree los ve el candado, y un worktree enlazado es dueño de su
// reclamo aunque la sesión cambie.
//
// POR QUÉ EXISTE ESTE SUITE. Orca y herdr abren cada agente en su propio `git worktree`. Ese
// worktree no está registrado: se reconoce como su proyecto por el remote. Los hooks leían el
// estado con la ruta del proyecto registrado, pero `claim`, `release` y `exempt` lo escribían con
// la ruta del worktree. Medido el 13 dic 2026: los reclamos de bunyip, hamlet y porbeagle estaban
// en archivos que ningún hook leía.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const CLI = path.join(REPO, 'src', 'cli.mjs');

const claudeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wt-'));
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

const REMOTE_DEL_PROYECTO = 'git@github.com:acme/servicio.git';

/** git sin depender de la configuración global de la máquina (nombre, email, hooks). */
function git(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'user.email=pruebas@example.com', '-c', 'user.name=Pruebas', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

// Un checkout principal registrado y un worktree enlazado que NO está registrado: el mismo
// arreglo que deja Orca. Las rutas pasan por realpath porque /tmp puede ser un symlink.
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wt-repo-')));
const PRINCIPAL = P.canonicalProjectKey(path.join(base, 'servicio'));
const WORKTREE = P.canonicalProjectKey(path.join(base, 'pez-globo'));
fs.mkdirSync(PRINCIPAL);
git(PRINCIPAL, ['init', '-q']);
git(PRINCIPAL, ['remote', 'add', 'origin', REMOTE_DEL_PROYECTO]);
git(PRINCIPAL, ['commit', '-q', '--allow-empty', '-m', 'inicio']);
git(PRINCIPAL, ['worktree', 'add', '-q', WORKTREE]);

fs.mkdirSync(path.join(claudeHome, 'clickup-flow'), { recursive: true });
fs.writeFileSync(
  path.join(claudeHome, 'clickup-flow', 'config.json'),
  `${JSON.stringify(
    {
      version: 1,
      identity: { clickup_user_id: '5000000001', confirmed: true, git_emails: [] },
      defaults: { block_writes_without_task: true, ask_new_projects: false, exemption_hours: 0.5 },
      projects: {
        [PRINCIPAL]: {
          mode: 'tasks',
          path: PRINCIPAL,
          name: 'servicio',
          git_remote: 'github.com/acme/servicio',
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

/** Corre el CLI desde `cwd`, en la sesión `session` (o sin ninguna). */
function cli(args, { cwd, stdin = null, session = null } = {}) {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: claudeHome, NO_COLOR: '1' };
  if (session) env.CLAUDE_CODE_SESSION_ID = session;
  else delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync('node', [CLI, ...args], { env, cwd, encoding: 'utf8', input: stdin ?? undefined });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** El guard ante una edición de un archivo dentro de `cwd`. */
function editar(cwd, session) {
  return cli(['guard'], {
    cwd,
    session,
    stdin: JSON.stringify({
      cwd,
      session_id: session,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(cwd, 'src', 'app.js'), old_string: 'a', new_string: 'b' },
    }),
  });
}

const limpiar = () => {
  S.dropState(PRINCIPAL);
  S.dropState(WORKTREE);
};

console.log('\nUN RECLAMO HECHO DESDE UN WORKTREE LO VE EL CANDADO\n');

check('claim desde el worktree abre el candado en ese mismo worktree', () => {
  limpiar();
  const r = cli(['claim', '--task-id', 'TAREA-WT1', '--title', 'desde el worktree'], {
    cwd: WORKTREE,
    session: 'sesion-a',
  });
  assert(r.code === 0, `claim falló: ${r.err}`);
  const g = editar(WORKTREE, 'sesion-a');
  assert(g.code === 0, `el candado no vio el reclamo: ${g.err.split('\n')[0]}`);
});

check('el reclamo queda en el estado del proyecto registrado, no en uno del worktree', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-WT2', '--title', 'x'], { cwd: WORKTREE, session: 'sesion-a' });
  assert(S.findClaim(S.readState(PRINCIPAL), 'TAREA-WT2'), 'no está en el estado del proyecto');
  assert(!fs.existsSync(P.projectStateFile(WORKTREE)), 'creó un archivo de estado aparte para el worktree');
});

check('release desde el worktree suelta el reclamo que ve el candado', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-WT3', '--title', 'x'], { cwd: WORKTREE, session: 'sesion-a' });
  const r = cli(['release', '--task-id', 'TAREA-WT3', '--force'], { cwd: WORKTREE, session: 'sesion-a' });
  assert(r.code === 0, `release falló: ${r.err}`);
  assert(!S.findClaim(S.readState(PRINCIPAL), 'TAREA-WT3'), 'el reclamo siguió vivo para el candado');
});

check('exempt desde el worktree abre el candado en ese worktree', () => {
  limpiar();
  const r = cli(['exempt', '--reason', 'ajuste del entorno local'], { cwd: WORKTREE, session: 'sesion-a' });
  assert(r.code === 0, `exempt falló: ${r.err}`);
  assert(editar(WORKTREE, 'sesion-a').code === 0, 'el candado no vio la exención');
});

console.log('\nUN WORKTREE ENLAZADO ES DUEÑO DE SU RECLAMO\n');

check('otra sesión en el MISMO worktree enlazado sigue cubierta por su reclamo vivo', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-WT4', '--title', 'x'], { cwd: WORKTREE, session: 'sesion-a' });
  const g = editar(WORKTREE, 'sesion-b');
  assert(g.code === 0, `bloqueó a la sesión que siguió en el mismo worktree: ${g.err.split('\n')[0]}`);
});

check('un reclamo hecho en el worktree NO cubre a otra sesión en el checkout principal', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-WT5', '--title', 'x'], { cwd: WORKTREE, session: 'sesion-a' });
  const g = editar(PRINCIPAL, 'sesion-b');
  assert(g.code === 2, 'otra sesión en otra carpeta quedó cubierta por un reclamo ajeno');
});

check('en el checkout principal, otra sesión NO hereda el reclamo (varias sesiones lo comparten)', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-WT6', '--title', 'x'], { cwd: PRINCIPAL, session: 'sesion-a' });
  assert(editar(PRINCIPAL, 'sesion-b').code === 2, 'otra sesión del checkout principal heredó el reclamo');
});

check('un reclamo sin sesión hecho en el worktree no cubre al checkout principal', () => {
  limpiar();
  cli(['claim', '--task-id', 'TAREA-WT7', '--title', 'x'], { cwd: WORKTREE, session: null });
  assert(editar(WORKTREE, null).code === 0, 'no cubrió a su propio worktree');
  assert(editar(PRINCIPAL, null).code === 2, 'cubrió a otra carpeta sin poder saber de quién era');
});

// ---------------------------------------------------------------------------------------------
// La decisión de registrar o no el proyecto es del REPO, no de cada workspace.
//
// Medido el 17 dic 2026, después de borrar el registro: un workspace de Orca quedó `pending`
// antes de que se configurara el repo, y cada workspace nuevo matcheaba por remote contra ese
// pendiente en vez de contra el repo ya configurado. Los adoptados, además, no copiaban el idioma.
// ---------------------------------------------------------------------------------------------

const C = await import('../src/lib/config.mjs');
const CONFIG_FILE = path.join(claudeHome, 'clickup-flow', 'config.json');
const CONFIG_ORIGINAL = fs.readFileSync(CONFIG_FILE, 'utf8');

// Otro clon del mismo repo (no un worktree): solo lo une el remote.
const OTRO_CLON = P.canonicalProjectKey(path.join(base, 'otro-clon'));
fs.mkdirSync(OTRO_CLON);
git(OTRO_CLON, ['init', '-q']);
git(OTRO_CLON, ['remote', 'add', 'origin', REMOTE_DEL_PROYECTO]);

const DESTINO = {
  workspace_id: '1000000001',
  space_id: '2000000001',
  space_name: 'Acme',
  list_id: '4000000001',
  list_name: 'Backlog',
};
const principalConfigurado = (extra = {}) => ({
  mode: 'tasks',
  path: PRINCIPAL,
  name: 'servicio',
  git_remote: 'github.com/acme/servicio',
  ...DESTINO,
  ...extra,
});
const registro = (projects, defaults = {}) => ({
  version: 1,
  identity: { clickup_user_id: '5000000001', confirmed: true, git_emails: [] },
  defaults: { block_writes_without_task: true, ask_new_projects: true, exemption_hours: 0.5, ...defaults },
  projects,
  team: {},
});
const escribirRegistro = (cfg) => fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(cfg, null, 2)}\n`);
const leerRegistro = () => JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));

console.log('\nUN WORKTREE HEREDA LA DECISIÓN DE SU REPO\n');

check('una entrada pendiente del worktree no tapa al repo ya configurado', () => {
  const r = C.resolveProject(
    registro({
      [WORKTREE]: { mode: 'pending', path: WORKTREE, git_remote: 'github.com/acme/servicio' },
      [PRINCIPAL]: principalConfigurado(),
    }),
    WORKTREE,
  );
  assert(r.status === 'active', `quedó ${r.status}`);
  assert(r.matchedKey === PRINCIPAL, `resolvió a ${r.matchedKey}`);
  assert(r.matchedBy === 'worktree', `resolvió por ${r.matchedBy}`);
});

check('si el repo se excluyó, sus worktrees también quedan excluidos (es el mismo repo)', () => {
  const r = C.resolveProject(
    registro({ [PRINCIPAL]: { mode: 'excluded', path: PRINCIPAL, git_remote: 'github.com/acme/servicio' } }),
    WORKTREE,
  );
  assert(r.status === 'excluded', `quedó ${r.status}`);
});

check('la exclusión NO se contagia a otro clon que solo comparte el remote', () => {
  const r = C.resolveProject(
    registro({ [PRINCIPAL]: { mode: 'excluded', path: PRINCIPAL, git_remote: 'github.com/acme/servicio' } }),
    OTRO_CLON,
  );
  assert(r.status === 'unknown', `quedó ${r.status}`);
});

check('por remote gana el proyecto decidido aunque un pendiente aparezca antes en el registro', () => {
  const r = C.resolveProject(
    registro({
      [path.join(base, 'workspace-viejo')]: { mode: 'pending', git_remote: 'github.com/acme/servicio' },
      [PRINCIPAL]: principalConfigurado(),
    }),
    OTRO_CLON,
  );
  assert(r.matchedKey === PRINCIPAL, `resolvió a ${r.matchedKey}`);
  assert(r.status === 'active', `quedó ${r.status}`);
});

check('por remote gana el checkout principal sobre la copia de un workspace que ya no existe', () => {
  const r = C.resolveProject(
    registro({
      [path.join(base, 'workspace-borrado')]: { mode: 'tasks', git_remote: 'github.com/acme/servicio', ...DESTINO },
      [PRINCIPAL]: principalConfigurado(),
    }),
    OTRO_CLON,
  );
  assert(r.matchedKey === PRINCIPAL, `resolvió a ${r.matchedKey}`);
});

check('la pregunta hecha desde un worktree queda registrada en el repo, no en el workspace', () => {
  escribirRegistro(registro({}));
  const g = cli(['guard'], {
    cwd: WORKTREE,
    stdin: JSON.stringify({
      cwd: WORKTREE,
      session_id: 'sesion-bot',
      prompt_id: 'solicitud-wt',
      tool_name: 'Write',
      tool_input: { file_path: path.join(WORKTREE, 'src', 'app.js') },
    }),
  });
  assert(g.code === 2, `no frenó la escritura: exit ${g.code}`);
  const projects = leerRegistro().projects;
  assert(projects[PRINCIPAL]?.mode === 'pending', 'el repo no quedó pendiente');
  assert(!projects[WORKTREE], 'creó una entrada aparte para el workspace');
});

check('`project exclude` desde un worktree excluye el repo, y ya no se pregunta en otro workspace', () => {
  escribirRegistro(registro({}));
  const r = cli(['project', 'exclude', '--reason', 'no usa ClickUp'], { cwd: WORKTREE });
  assert(r.code === 0, `exclude falló: ${r.err}`);
  const projects = leerRegistro().projects;
  assert(projects[PRINCIPAL]?.mode === 'excluded', 'el repo no quedó excluido');
  assert(!projects[WORKTREE], 'la decisión quedó atada al workspace');
  assert(editar(WORKTREE, 'sesion-c').code === 0, 'el worktree siguió frenado con el repo excluido');
});

console.log('\nADOPTAR COPIA TAMBIÉN EL IDIOMA Y EL PÚBLICO\n');

check('adopt copia idioma y público de la plantilla, y no avisa que falten', () => {
  escribirRegistro(
    registro({ [PRINCIPAL]: principalConfigurado({ overrides: { language: 'es', audience: 'plain', track_time: false } }) }),
  );
  const r = cli(['project', 'adopt', '--like', PRINCIPAL], { cwd: OTRO_CLON });
  assert(r.code === 0, `adopt falló: ${r.err}`);
  const overrides = leerRegistro().projects[OTRO_CLON]?.overrides ?? {};
  assert(overrides.language === 'es', `idioma ${overrides.language}`);
  assert(overrides.audience === 'plain', `público ${overrides.audience}`);
  assert(!/SIN DECIDIR/.test(r.out), 'avisó que faltaba el idioma cuando se copió');
});

check('adopt no pisa el idioma que el proyecto ya tenía', () => {
  escribirRegistro(
    registro({
      [PRINCIPAL]: principalConfigurado({ overrides: { language: 'es', audience: 'plain' } }),
      [OTRO_CLON]: { mode: 'pending', path: OTRO_CLON, overrides: { language: 'en' } },
    }),
  );
  cli(['project', 'adopt', '--like', PRINCIPAL], { cwd: OTRO_CLON });
  const overrides = leerRegistro().projects[OTRO_CLON]?.overrides ?? {};
  assert(overrides.language === 'en', `idioma ${overrides.language}`);
  assert(overrides.audience === 'plain', `público ${overrides.audience}`);
});

check('adopt de una plantilla sin idioma avisa que falta decidirlo', () => {
  escribirRegistro(registro({ [PRINCIPAL]: principalConfigurado() }));
  const r = cli(['project', 'adopt', '--like', PRINCIPAL], { cwd: OTRO_CLON });
  assert(r.code === 0, `adopt falló: ${r.err}`);
  assert(/IDIOMA Y PÚBLICO SIN DECIDIR/.test(r.out), 'no avisó que falta el idioma');
});

check('adopt desde un worktree de la propia plantilla no la marca como copia de sí misma', () => {
  escribirRegistro(registro({ [PRINCIPAL]: principalConfigurado() }));
  const r = cli(['project', 'adopt', '--like', PRINCIPAL], { cwd: WORKTREE });
  assert(r.code === 0, `adopt falló: ${r.err}`);
  assert(!leerRegistro().projects[PRINCIPAL].adopted_from, 'la plantilla quedó adoptada de sí misma');
});

check('el inicio de sesión avisa cuando el proyecto no decidió idioma ni público', () => {
  escribirRegistro(registro({ [PRINCIPAL]: principalConfigurado() }));
  const sin = cli(['session-start'], { cwd: PRINCIPAL, stdin: JSON.stringify({ cwd: PRINCIPAL }) });
  assert(/IDIOMA Y PÚBLICO SIN DECIDIR/.test(sin.out + sin.err), 'no avisó');

  escribirRegistro(registro({ [PRINCIPAL]: principalConfigurado({ overrides: { language: 'es', audience: 'both' } }) }));
  const con = cli(['session-start'], { cwd: PRINCIPAL, stdin: JSON.stringify({ cwd: PRINCIPAL }) });
  assert(!/SIN DECIDIR/.test(con.out + con.err), 'avisó aunque estaba decidido');
});

check('el comando que sugiere el aviso de idioma conserva el rol del proyecto', () => {
  escribirRegistro(registro({ [PRINCIPAL]: principalConfigurado({ role: 'backend', counterpart: OTRO_CLON }) }));
  const inicio = cli(['session-start'], { cwd: PRINCIPAL, stdin: JSON.stringify({ cwd: PRINCIPAL }) });
  assert(/project set --mode tasks --role backend /.test(inicio.out), 'session-start sugiere un set sin el rol');
  const contexto = cli(['context'], { cwd: PRINCIPAL });
  assert(/project set --mode tasks --role backend /.test(contexto.out), 'context sugiere un set sin el rol');
});

check('`project forget` desde un worktree olvida la decisión de su repo', () => {
  escribirRegistro(registro({ [PRINCIPAL]: { mode: 'excluded', path: PRINCIPAL } }));
  const r = cli(['project', 'forget'], { cwd: WORKTREE });
  assert(r.code === 0, `forget falló: ${r.err}`);
  assert(!leerRegistro().projects[PRINCIPAL], 'la exclusión del repo siguió en pie');
});

fs.writeFileSync(CONFIG_FILE, CONFIG_ORIGINAL);

console.log(`\n${pass} ok, ${fail} fail`);
console.log(`sandbox: ${claudeHome}`);
if (fail) process.exit(1);
