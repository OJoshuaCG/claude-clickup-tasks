// Resolution of every path the tool touches.
//
// Single source of truth on purpose: the installer, the runtime CLI and the hooks all have to
// agree on where the config lives, and a second copy of this logic is how you get an installer
// that writes to one place and a hook that reads another.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

/** Root of the user's Claude Code configuration. `CLAUDE_CONFIG_DIR` is respected — some people move it. */
export function claudeHome() {
  const override = process.env.CLAUDE_CONFIG_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(os.homedir(), '.claude');
}

/** Self-contained install dir: engine + config + state. Removing it removes the tool's own data. */
export function toolHome() {
  return path.join(claudeHome(), 'clickup-flow');
}

export function configPath() {
  return path.join(toolHome(), 'config.json');
}

export function statePath() {
  return path.join(toolHome(), 'state');
}

export function settingsPath() {
  return path.join(claudeHome(), 'settings.json');
}

export function skillsDir() {
  return path.join(claudeHome(), 'skills');
}

export function commandsDir() {
  return path.join(claudeHome(), 'commands');
}

export function agentsDir() {
  return path.join(claudeHome(), 'agents');
}

export function backupsDir() {
  return path.join(toolHome(), 'backups');
}

/**
 * Canonical key for a project directory.
 *
 * Forward slashes and a lowercased Windows drive letter, because the same project reaches us
 * as `C:\Users\x\p` from a Windows hook and `/mnt/c/Users/x/p` from WSL. Those stay different
 * keys — they genuinely are different checkouts — but at least the same checkout always
 * produces the same string instead of one key per capitalisation of the drive.
 */
export function canonicalProjectKey(dir) {
  if (!dir) return '';
  let p = String(dir).replace(/\\/g, '/');

  // Collapse repeated separators. These show up in real life from concatenating a path that
  // already ended in one, and two spellings of the same directory must not become two config
  // entries. The leading `//` of a UNC path (`\\server\share`) is preserved: there it is part
  // of the address, not an accident.
  const uncPrefix = p.startsWith('//') ? '//' : '';
  p = uncPrefix + p.slice(uncPrefix.length).replace(/\/{2,}/g, '/');

  // Drop a trailing separator, but keep a bare root (`/`, `C:/`) intact.
  if (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) p = p.slice(0, -1);

  p = p.replace(/^([A-Za-z]):\//, (_m, d) => `${d.toLowerCase()}:/`);
  return p;
}

/**
 * La MISMA clave, pero con los symlinks resueltos.
 *
 * `canonicalProjectKey` es una función pura de string, y eso es deliberado: se puede testear sin
 * tocar el disco y no depende de que la ruta exista. Pero un identificador puramente textual
 * miente en un caso concreto y frecuente: dos rutas distintas que son el MISMO directorio.
 * `~/code/proyecto` y `/mnt/wd/code/proyecto` a través de un symlink producen dos entradas en el
 * registro, y el usuario configura una y trabaja desde la otra.
 *
 * Por eso la resolución real vive acá, aparte, y `resolveProject` prueba PRIMERO la clave literal
 * y DESPUÉS la real. Ese orden importa: es lo que hace que las entradas ya registradas —
 * guardadas con la ruta tal cual la tipeó el usuario — sigan matcheando exactamente igual que
 * antes. Nadie pierde su configuración por una mejora en el identificador.
 *
 * Devuelve `null` cuando la ruta no existe o no se puede resolver: no hay nada que agregar y
 * fabricar una segunda clave igual a la primera solo duplicaría trabajo.
 */
export function realProjectKey(dir) {
  if (!dir) return null;
  try {
    const real = canonicalProjectKey(fs.realpathSync.native(String(dir)));
    return real && real !== canonicalProjectKey(dir) ? real : null;
  } catch {
    return null;
  }
}

/**
 * ¿Esta carpeta es la raíz de un repositorio git?
 *
 * Existe para que la decisión de un proyecto solo se propague a sus subcarpetas cuando la carpeta
 * registrada ES un proyecto. Una carpeta contenedora (`~/code`) agrupa proyectos sin ser uno: si
 * se excluye o se configura, esa decisión no puede cubrir a las carpetas hijas, que son proyectos
 * distintos y que todavía nadie decidió.
 *
 * `.git` puede ser una carpeta (clon normal) o un ARCHIVO (worktrees y submódulos), y
 * `existsSync` cubre las dos formas. Una ruta que no existe, o que no se puede leer, no es raíz.
 */
export function isGitRepoRoot(dir) {
  if (!dir) return false;
  try {
    return fs.existsSync(path.join(String(dir), '.git'));
  } catch {
    return false;
  }
}

/**
 * La raíz del checkout o worktree que contiene `dir` (la carpeta más cercana con `.git`), como
 * clave canónica. `null` fuera de todo repositorio.
 *
 * Identifica DÓNDE trabaja una sesión sin depender del programa que la lanzó (Claude Code solo,
 * Orca, herdr u otro): cada uno abre a su agente en una carpeta, y eso sí es universal. Se camina
 * hacia arriba sin lanzar procesos porque lo llama el guard en cada escritura.
 */
export function worktreeRoot(dir) {
  if (!dir) return null;
  let actual = path.resolve(String(dir));
  for (;;) {
    if (isGitRepoRoot(actual)) return canonicalProjectKey(actual);
    const padre = path.dirname(actual);
    if (padre === actual) return null;
    actual = padre;
  }
}

/**
 * ¿`root` es un worktree ENLAZADO (`git worktree add`), y no el checkout principal?
 *
 * Git lo marca con un `.git` que es un ARCHIVO y no una carpeta. Importa porque cambia quién
 * trabaja ahí: los orquestadores abren un worktree enlazado por agente, así que lo que pasa
 * dentro es de ese agente; en el checkout principal suelen convivir varias sesiones a la vez.
 */
export function isLinkedWorktree(root) {
  if (!root) return false;
  try {
    return fs.statSync(path.join(String(root), '.git')).isFile();
  } catch {
    return false;
  }
}

/** Prefijo de la única línea de un `.git` que es archivo: `gitdir: <ruta al directorio git>`. */
const GITDIR_FILE_PREFIX = 'gitdir:';
/** Archivo que git deja en el directorio de un worktree enlazado, apuntando al `.git` común. */
const COMMONDIR_FILE = 'commondir';

/**
 * El checkout PRINCIPAL del que sale el worktree enlazado que contiene `dir`, como clave
 * canónica. `null` si `dir` no está en un worktree enlazado (checkout principal, submódulo, repo
 * bare, o fuera de todo repo).
 *
 * POR QUÉ EXISTE. Orca abre cada agente en un `git worktree` con una ruta nueva y efímera
 * (`~/orca/workspaces/<repo>/<nombre>`). Para el registro cada una era un proyecto desconocido:
 * se volvía a preguntar "¿este proyecto va a ClickUp?" en cada workspace aunque el repo ya
 * estuviera decidido, y como el bot no tenía a quién preguntarle, quedaba `pending` y trabajaba
 * sin registrar nada. Medido el 17 dic 2026: 16 workspaces de un mismo repo en `pending` con el
 * checkout principal configurado. El worktree comparte el `.git` del principal: es el mismo repo.
 *
 * Se lee el disco en vez de lanzar `git rev-parse`, porque lo llama el guard en cada escritura.
 * Git escribe en el worktree un `.git` ARCHIVO con `gitdir: <principal>/.git/worktrees/<nombre>`,
 * y en ese directorio un `commondir` (casi siempre `../..`) que apunta al `.git` común. Un
 * submódulo también tiene `.git` archivo, pero su directorio no tiene `commondir`: no es un
 * worktree y no se confunde.
 */
export function mainCheckoutOf(dir) {
  const raiz = worktreeRoot(dir);
  if (!raiz || !isLinkedWorktree(raiz)) return null;
  try {
    const contenido = fs.readFileSync(path.join(raiz, '.git'), 'utf8').trim();
    if (!contenido.startsWith(GITDIR_FILE_PREFIX)) return null;
    const gitdirEscrito = contenido.slice(GITDIR_FILE_PREFIX.length).trim();
    // Git puede escribir la ruta relativa al worktree (`worktree.useRelativePaths`).
    const gitdir = path.resolve(raiz, gitdirEscrito);
    const commondirEscrito = fs.readFileSync(path.join(gitdir, COMMONDIR_FILE), 'utf8').trim();
    const gitComun = path.resolve(gitdir, commondirEscrito);
    // Un repo bare no tiene checkout principal: su directorio común no se llama `.git`.
    if (path.basename(gitComun) !== '.git') return null;
    const principal = canonicalProjectKey(path.dirname(gitComun));
    return principal && principal !== raiz ? principal : null;
  } catch {
    return null;
  }
}

/**
 * La ruta de un archivo RELATIVA a la raíz del proyecto, en formato POSIX.
 *
 * Existe por un bug concreto: la exención del candado preguntaba `p.includes('/.claude/')` sobre
 * la ruta ABSOLUTA. Claude Code crea sus worktrees en `<repo>/.claude/worktrees/<nombre>/`, así
 * que trabajar en un worktree eximía el proyecto ENTERO — cada archivo de código, no solo la
 * configuración. Un `includes()` sobre un absoluto no puede distinguir "la config de la
 * herramienta" de "todo el repo, visto desde otro lado".
 *
 * Devuelve `null` si el archivo cae FUERA del proyecto: eso no es una ruta relativa, es otra
 * cosa, y el llamador tiene que poder distinguirlo en vez de recibir un `../../..`.
 */
export function projectRelative(filePath, projectDir) {
  if (!filePath || !projectDir) return null;
  const base = canonicalProjectKey(projectDir);
  const target = canonicalProjectKey(filePath);
  if (!base || !target) return null;
  if (target === base) return '';
  if (!target.startsWith(`${base}/`)) return null;
  return target.slice(base.length + 1);
}

/** Stable, filesystem-safe filename for a project's local state. */
export function projectStateFile(projectKey) {
  const hash = fnv1a32(canonicalProjectKey(projectKey));
  const slug =
    canonicalProjectKey(projectKey)
      .split('/')
      .filter(Boolean)
      .pop()
      ?.replace(/[^A-Za-z0-9._-]/g, '-')
      .slice(0, 40) || 'project';
  return path.join(statePath(), `${slug}-${hash}.json`);
}

/**
 * FNV-1a, 32-bit, hex. Not a security primitive — it only has to be stable across platforms
 * and node versions so a project's state file keeps the same name forever.
 */
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Absolute POSIX-style path — what goes into settings.json hook commands (works in sh, cmd and pwsh). */
export function forwardSlash(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * How the agent should invoke this CLI, as a shell-ready string.
 *
 * Written into the skill and the slash commands at install time and used by `protocol.mjs`, so
 * nothing the agent reads ever depends on a `clickup-flow` shim being on PATH. A bare command
 * name would work on the machine that installed it and fail silently on the next one — and the
 * failure would look like "the protocol did nothing", which is the worst way for this to break.
 *
 * `config.cli_invocation` overrides it, so a user who does put a shim on PATH gets the short form.
 */
export function cliInvocation(config) {
  const override = config?.cli_invocation;
  if (typeof override === 'string' && override.trim()) return override.trim();
  return `node "${forwardSlash(path.join(toolHome(), 'src', 'cli.mjs'))}"`;
}

/**
 * Escritura atómica de JSON: archivo temporal y después rename.
 *
 * El rename es lo que evita que una caída en el medio deje un archivo truncado. En Windows, sin
 * embargo, `rename` sobre un archivo existente falla con EPERM/EACCES si CUALQUIER otro proceso
 * lo tiene abierto — aunque sea sólo para leer. Y acá eso pasa seguido: los hooks leen el config
 * en cada prompt, así que un `project set` podía fallar de forma intermitente sin que el usuario
 * entendiera por qué.
 *
 * Medido: con 20 procesos escribiendo a la vez, 1 fallaba con EPERM en Windows y ninguno en Linux.
 * El reintento con espera creciente cubre la ventana en la que el lector suelta el archivo.
 */
export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    renameConReintentos(tmp, file);
  } catch (err) {
    // El temporal no puede quedar tirado: acumularlos convierte un fallo transitorio en basura
    // permanente al lado del config del usuario.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* si tampoco se puede borrar, el error de arriba es el que importa */
    }
    throw err;
  }
  return file;
}

/** Los errno que en Windows significan "alguien lo tiene abierto, probá de nuevo". */
const REINTENTABLES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function renameConReintentos(desde, hacia, intentos = 12) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(desde, hacia);
      return;
    } catch (err) {
      if (i >= intentos - 1 || !REINTENTABLES.has(err?.code)) throw err;
      dormir(5 + i * 10 + Math.floor(Math.random() * 10));
    }
  }
}

/** Espera bloqueante sin dependencias ni busy-loop. */
function dormir(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const hasta = Date.now() + ms;
    while (Date.now() < hasta) {
      /* último recurso: SharedArrayBuffer deshabilitado */
    }
  }
}

/**
 * ¿Esta carpeta puede ser un proyecto? Devuelve el MOTIVO por el que no, o `null` si sí.
 *
 * Existe por un caso real: la herramienta preguntaba "¿este proyecto va a ClickUp?" en la
 * carpeta personal del usuario y en la propia configuración de Claude Code (`~/.claude`), y en
 * esta última llegó a BLOQUEAR una escritura de la memoria del agente. Ninguna de las dos es un
 * proyecto: no hay código, no hay repo, y no hay respuesta correcta a la pregunta.
 *
 * Se camina hacia arriba buscando `.git` (carpeta o archivo, por worktrees y submódulos) sin
 * lanzar procesos: esto corre en el guard, en cada escritura de una carpeta sin decidir.
 */
export function notAProject(dir) {
  if (!dir) return 'sin carpeta';
  const target = canonicalProjectKey(dir);
  const home = canonicalProjectKey(claudeHome());
  if (target === home || target.startsWith(`${home}/`)) return 'configuración de Claude Code';
  let cur = path.resolve(String(dir));
  for (;;) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return null;
    } catch {
      return null; // ante la duda, se comporta como antes
    }
    const parent = path.dirname(cur);
    if (parent === cur) return 'no está dentro de un repositorio git';
    cur = parent;
  }
}
