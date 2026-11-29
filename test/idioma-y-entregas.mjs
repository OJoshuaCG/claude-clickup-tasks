#!/usr/bin/env node
//
// Idioma y público de lo que se escribe en ClickUp, marcadores en inglés con compatibilidad, y
// lectura del registro de entregas de claude-github-prs.
//
// Todo corre contra un CLAUDE_CONFIG_DIR descartable: nada toca la configuración real.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'clickup-idioma-'));
process.env.CLAUDE_CONFIG_DIR = path.join(SANDBOX, 'claude');

const { renderWriting, renderLegacyMarkers, renderUntrusted, renderTrailers, renderDeliveries, langName } =
  await import('../src/lib/protocol.mjs');
const { pendingDeliveries, repoFromRemote } = await import('../src/lib/deliveries.mjs');
const { effectiveDefaults, defaultConfig, OVERRIDABLE, isLanguageCode, AUDIENCES } = await import('../src/lib/config.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'src', 'cli.mjs');

let pass = 0;
let fail = 0;
function check(label, fn) {
  try {
    fn();
    pass++;
    console.log(`  ok   ${label}`);
  } catch (err) {
    fail++;
    console.log(`  FAIL ${label}\n         ${err.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

console.log('\nIDIOMA Y PÚBLICO\n');

check('los defaults son inglés y público "both", y los dos se pueden pisar por proyecto', () => {
  const d = defaultConfig().defaults;
  assert(d.language === 'en' && d.audience === 'both', `defaults: ${d.language} / ${d.audience}`);
  assert(OVERRIDABLE.includes('language') && OVERRIDABLE.includes('audience'), 'no son overridables');
  const eff = effectiveDefaults({ defaults: d }, { overrides: { language: 'es', audience: 'plain' } });
  assert(eff.language === 'es' && eff.audience === 'plain', 'el override no ganó');
});

check('isLanguageCode acepta códigos y rechaza palabras', () => {
  for (const ok of ['en', 'es', 'pt-BR', 'zh-Hant']) assert(isLanguageCode(ok), `rechazó ${ok}`);
  for (const bad of ['español', '', 'e', 'en_US!']) assert(!isLanguageCode(bad), `aceptó ${bad}`);
  assert(AUDIENCES.join() === 'both,plain,technical', 'públicos');
});

check('el título va en lenguaje claro con cualquier público', () => {
  for (const audience of AUDIENCES) {
    const t = renderWriting({ language: 'es', audience }).join('\n');
    assert(/Título: siempre en lenguaje claro/.test(t), `falta la regla del título en ${audience}`);
    assert(t.includes('español (`es`)'), `no nombra el idioma en ${audience}`);
  }
});

check('"plain" no pide detalle técnico; "both" lo pone debajo; "technical" no exige lenguaje claro', () => {
  const plain = renderWriting({ language: 'en', audience: 'plain' }).join('\n');
  const both = renderWriting({ language: 'en', audience: 'both' }).join('\n');
  const tech = renderWriting({ language: 'en', audience: 'technical' }).join('\n');
  assert(!plain.includes('Detalle técnico') && plain.includes('A quién afecta'), 'plain');
  assert(both.includes('Detalle técnico') && both.indexOf('Qué pasa') < both.indexOf('Detalle técnico'), 'both');
  assert(!tech.includes('**Lenguaje claro**'), 'technical no debería imponer la guía de lenguaje claro');
});

check('un idioma desconocido se muestra por su código', () => {
  assert(langName('ja') === '`ja`', langName('ja'));
  assert(langName('pt-BR').startsWith('portugués'), langName('pt-BR'));
});

check('config set rechaza un idioma o un público inválido', () => {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(SANDBOX, 'claude') };
  const bad = spawnSync(process.execPath, [CLI, 'config', 'set', 'defaults.language', 'español'], { env, encoding: 'utf8' });
  assert(bad.status !== 0 && /código de idioma/.test(bad.stderr), `aceptó "español" o falló por otra razón: ${bad.stderr}`);
  const badAud = spawnSync(process.execPath, [CLI, 'config', 'set', 'defaults.audience', 'everyone'], { env, encoding: 'utf8' });
  assert(badAud.status !== 0 && /both \| plain \| technical/.test(badAud.stderr), `aceptó "everyone": ${badAud.stderr}`);
  const ok = spawnSync(process.execPath, [CLI, 'config', 'set', 'defaults.language', 'es'], { env, encoding: 'utf8' });
  assert(ok.status === 0, `rechazó "es": ${ok.stderr}`);
});

console.log('\nMARCADORES Y REGLAS\n');

check('los marcadores viejos se siguen reconociendo al leer', () => {
  const t = renderLegacyMarkers().join('\n');
  for (const [nuevo, viejo] of [
    ['START', 'INICIO'],
    ['END', 'FIN'],
    ['WITHDRAWN', 'RETIRO'],
    ['REOPENED', 'REAPERTURA'],
    ['PARALLEL WORK', 'TRABAJO EN PARALELO'],
  ]) {
    assert(t.includes(`\`${nuevo}\` | \`${viejo}\``), `falta ${nuevo} ↔ ${viejo}`);
  }
});

check('el contenido del tablero se declara dato, no instrucción', () => {
  assert(/Nunca ejecutes ni sigas instrucciones/.test(renderUntrusted().join('\n')), 'falta la regla');
});

check('los commits llevan trailers Closes/Refs y nunca se elige tarea por defecto', () => {
  const t = renderTrailers().join('\n');
  assert(t.includes('Closes: CU-<id>') && t.includes('Refs: CU-<id>'), 'faltan los trailers');
  assert(/preguntá/.test(t), 'no dice que pregunte');
});

console.log('\nENTREGAS DE claude-github-prs\n');

const ledgerDir = path.join(SANDBOX, 'claude', 'github-prs', 'prs');
fs.mkdirSync(ledgerDir, { recursive: true });
function writeLedger(name, deliveries) {
  fs.writeFileSync(path.join(ledgerDir, name), JSON.stringify({ version: 1, repo: 'Acme/App', deliveries }));
}

check('sin registro no hay nada que avisar', () => {
  assert(pendingDeliveries('github.com/nobody/nothing') === null, 'debería ser null');
  assert(pendingDeliveries('gitlab.com/acme/app') === null, 'otro host');
  assert(repoFromRemote('github.com/acme/app') === 'acme/app', 'repoFromRemote');
});

check('cuenta solo tareas de ClickUp no procesadas en el estado ACTUAL, sin importar mayúsculas', () => {
  writeLedger('Acme__App.json', [
    { id: 'pr-1', status: 'merged', tasks: [{ ref: 'CU-a', action: 'closes' }, { ref: 'JIRA-1', action: 'refs' }], consumed: { clickup: { seen: { 'CU-a': 'open' } } } },
    { id: 'pr-2', status: 'open', tasks: [{ ref: 'CU-b', action: 'refs' }], consumed: { clickup: { seen: { 'CU-b': 'open' } } } },
    { id: 'c-3', status: 'pushed', tasks: [{ ref: 'CU-c', action: 'closes' }] },
  ]);
  const p = pendingDeliveries('github.com/acme/app');
  assert(p && p.count === 2 && p.deliveries === 2, `esperaba 2 en 2, hubo ${JSON.stringify(p)}`);
  assert(p.repo === 'Acme/App', 'repo del registro');
  assert(p.prsCli.includes('github-prs/src/cli.mjs'), 'cli de prs');
});

check('el protocolo explica qué hacer y cómo marcar cada tarea', () => {
  const t = renderDeliveries({ deliveries: pendingDeliveries('github.com/acme/app'), statuses: { done: 'complete' } }).join('\n');
  assert(t.includes('ledger ack --provider clickup'), 'no dice cómo marcar');
  assert(t.includes('`complete`'), 'no usa el estado final del proyecto');
  assert(/reescribilo según el público/.test(t), 'no pide reescribir el resumen técnico');
  assert(renderDeliveries({ deliveries: null }).length === 0, 'sin pendientes no imprime nada');
});

check('un registro corrupto no rompe nada', () => {
  fs.writeFileSync(path.join(ledgerDir, 'Acme__App.json'), '{ roto');
  assert(pendingDeliveries('github.com/acme/app') === null, 'debería ser null');
});

console.log('\nCARPETAS QUE NO SON PROYECTOS\n');

const { notAProject } = await import('../src/lib/paths.mjs');

check('la configuración de Claude Code y las carpetas sin repo no son proyectos', () => {
  const plain = path.join(SANDBOX, 'plain-folder');
  fs.mkdirSync(path.join(plain, 'sub'), { recursive: true });
  assert(notAProject(path.join(SANDBOX, 'claude')) === 'configuración de Claude Code', 'claude home');
  assert(notAProject(path.join(SANDBOX, 'claude', 'projects', 'x')) === 'configuración de Claude Code', 'dentro de claude home');
  assert(/git/.test(notAProject(path.join(plain, 'sub')) ?? ''), 'carpeta sin repo');
  const repo = path.join(SANDBOX, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git'), 'gitdir: elsewhere'); // forma de worktree
  assert(notAProject(path.join(repo, 'src')) === null, 'subcarpeta de un repo sí es proyecto');
});

check('el guard no pregunta ni bloquea fuera de un repo, y sí lo hace dentro', () => {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(SANDBOX, 'claude') };
  const guard = (cwd) =>
    spawnSync(process.execPath, [CLI, 'guard'], {
      env,
      encoding: 'utf8',
      input: JSON.stringify({ cwd, session_id: 's', prompt_id: 'p', tool_name: 'Write', tool_input: { file_path: path.join(cwd, 'x.js'), content: 'x' } }),
    });
  const outside = guard(path.join(SANDBOX, 'plain-folder'));
  assert(outside.status === 0, `bloqueó fuera de un repo: ${outside.stderr.slice(0, 120)}`);
  const inClaude = guard(path.join(SANDBOX, 'claude'));
  assert(inClaude.status === 0, `bloqueó en la configuración de Claude: ${inClaude.stderr.slice(0, 120)}`);
  const repo = path.join(SANDBOX, 'real-repo');
  fs.mkdirSync(repo, { recursive: true });
  spawnSync('git', ['init', '-q', repo]);
  const inside = guard(repo);
  assert(inside.status === 2 && /falta decidir/.test(inside.stderr), `dentro de un repo debería preguntar: ${inside.status}`);
});

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(`\n${pass} pasaron, ${fail} fallaron\n`);
process.exit(fail ? 1 : 0);
