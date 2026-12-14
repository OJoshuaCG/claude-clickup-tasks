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

console.log(`\n${pass} ok, ${fail} fail`);
console.log(`sandbox: ${claudeHome}`);
if (fail) process.exit(1);
