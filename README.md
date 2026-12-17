# claude-clickup-tasks

Protocolo de gestión de tareas de ClickUp para Claude Code, **instalado una vez y global a toda
la máquina**.

Resuelve dos cosas concretas:

1. **Que dos personas no hagan el mismo trabajo.** Antes de escribir la primera línea de código,
   Claude valida contra el tablero compartido si esa tarea ya existe, si alguien la está haciendo
   ahora, o si ya se hizo. Si está tomada, **para y avisa quién la tiene**.
2. **Que no haya que copiar y pegar a mano.** Claude crea la tarea, la asigna, le pone fechas y
   prioridad, comenta el inicio y el cierre. El desarrollador se concentra en programar.

---

> **Sobre los ejemplos de este documento:** todos los nombres, correos e ids son
> **ficticios**. Los dominios (`example.com`, `example.net`, `acme.example`) están reservados por
> RFC 2606 para documentación y no pueden existir como dominios reales; los ids usan rangos
> sintéticos. No hay ningún dato de un tablero real acá — reemplazalos por los tuyos.

---

## Por qué global y no por proyecto

La versión anterior de esto vivía dentro de cada repositorio: una copia de la skill, del hook y
del comando en cada uno. Eso tenía tres problemas, y el tercero es el que duele:

- **Instalación manual repo por repo.** Un proyecto nuevo arrancaba sin protocolo hasta que
  alguien se acordara de copiar los archivos.
- **Archivos del protocolo dentro del repo del producto**, con su entrada en `.gitignore` y su
  ruido en cada `git status`.
- **Las tres copias se desincronizaron.** Y no en detalles: llegaron a **contradecirse sobre en
  qué campo va la fecha de fin** y **sobre a quién se le asigna una tarea**. Dos copias decían
  una cosa, la tercera lo prohibía explícitamente. Cuando el protocolo vive en tres lugares, tres
  personas lo corrigen en tres direcciones distintas.

Acá el protocolo vive en **un** lugar y se **resuelve por proyecto** en tiempo de ejecución.

---

## Instalación

Necesitás Claude Code y node 18+. **node no es una dependencia extra**: Claude Code se distribuye
como paquete de npm, así que si Claude Code funciona en esa máquina, node está.

### Linux, macOS, WSL, Git Bash

```bash
git clone <url-del-repo> claude-clickup-tasks
cd claude-clickup-tasks
./install.sh
```

### Windows (PowerShell)

```powershell
git clone <url-del-repo> claude-clickup-tasks
cd claude-clickup-tasks
.\install.ps1
```

El instalador es una TUI que pregunta cuatro cosas y cada una tiene default (se contesta todo con
Enter):

| Pregunta | Para qué |
| --- | --- |
| Tu email o usuario de ClickUp | Resolver **tu id numérico**, que es a quien se asignan las tareas |
| ¿Fechas de inicio y fin? | Registrar cuándo arrancó y cuándo se entregó cada trabajo |
| ¿Prioridades? | Fijar prioridad al crear, por criterio de impacto |
| ¿Autoasignar a tu usuario? | Que quien crea o reclama quede asignado |

Y dos más que conviene leer antes de contestar: **dónde va la fecha de fin** (ver
[la decisión sobre `due_date`](#3-la-fecha-de-fin-no-va-en-due_date-por-default)) y si se activa
**el candado**.

> **WSL y Windows son dos instalaciones distintas.** Cada uno tiene su propia carpeta de
> configuración de Claude Code (`~/.claude` en WSL, `C:\Users\<vos>\.claude` en Windows). Instalar
> en una no instala en la otra. Si usás los dos, corré el instalador en los dos — el propio
> instalador te avisa cuando detecta la otra.

### Plataformas probadas

Los quince suites (460 tests) corren y pasan en las dos, y la instalación completa
—instalar → configurar → candado → desinstalar— se ejecutó de verdad en cada una:

| | Estado |
| --- | --- |
| **Linux / WSL2** (node 22.22) | ✅ 460/460 · `install.sh` end-to-end |
| **Windows 11** (node 22.13, PowerShell 5.1) | ✅ 460/460 · `install.ps1` end-to-end |
| macOS | Sin probar. No debería haber diferencia con Linux (mismo `install.sh`, mismo node), pero no está verificado |

Detalles que Windows obliga a manejar y están cubiertos por tests:

- Los hooks se registran con **rutas absolutas en forward-slash** (`node "C:/Users/…/cli.mjs" guard`),
  que funcionan en `cmd`, PowerShell y `sh`.
- La clave de un proyecto normaliza la **letra de unidad a minúscula** y colapsa separadores
  repetidos, así que `C:\Users\p` y `c:/Users//p` son la misma entrada y no dos.
- Se escriben **dos wrappers** (`clickup-flow` para sh, `clickup-flow.cmd` para Windows) y la
  desinstalación se lleva los dos.
- Rutas UNC (`\\servidor\share\proyecto`) conservan su `//` inicial.

### Qué toca, exactamente

```
~/.claude/
├── clickup-flow/              ← nuevo: motor, configuración, estado y backups
│   ├── src/
│   ├── config.json            ← tu configuración (esto es lo que sobrevive a todo)
│   ├── state/
│   └── backups/
├── skills/clickup-task-flow/  ← nuevo
├── commands/                  ← nuevo: task.md, clickup-setup.md, clickup-config.md
├── agents/clickup-ops.md      ← nuevo: subagente de solo lectura (Haiku) que busca duplicados
└── settings.json              ← MODIFICADO: se agregan 7 hooks y permisos de lectura
```

**`settings.json` se modifica por unión, nunca por reemplazo.** Se hace un backup con timestamp
antes de escribir, tus hooks y tus permisos se conservan tal cual, y reinstalar **reemplaza** las
entradas propias en vez de acumularlas. Está cubierto por tests: el suite arranca con un
`settings.json` realista —con hooks de otras herramientas y listas de `allow`/`deny`— y verifica
que después de instalar, reinstalar y desinstalar **no falte nada de lo que había**.

```bash
npm test                  # 460 tests, en un CLAUDE_CONFIG_DIR desechable
```

Quince suites, y la mayoría son **adversariales**: no prueban que funcione con entrada válida,
prueban que **con entrada inválida no borre nada y no explote**. `npm test` los descubre del
directorio `test/`, así que agregar uno no requiere acordarse de anotarlo en ninguna lista.

| Suite | Qué cubre |
| --- | --- |
| `paths` | Canonicalización de rutas: Windows, UNC, WSL, separadores repetidos |
| `run` | Instalación, merge de settings, candado, protocolo, estados, migración |
| `flujo` | El recorrido completo de punta a punta, con coordenadas ficticias |
| `ciclo-vida` | Instalar → reinstalar → **actualizar a otra versión** → desinstalar |
| `adversarial-settings` | `settings.json` con formas inválidas en cada nivel, BOM, unicode |
| `adversarial-estado` | Timestamps imposibles, config corrupto, hermanos con prefijo común |
| `adversarial-identidad` | Matcheo de miembros y tokens: quién recibe el trabajo |
| `adversarial-protocolo` | Render con configuración hostil, cajas y wrapping |
| `adversarial-migracion` | Escaneo del protocolo viejo e importación del equipo |
| `adversarial-cli` | Entradas hostiles a los hooks, parseo de argumentos, `project forget` |
| `concurrencia` | 20 procesos escribiendo el config a la vez; encontró un lost update real |
| `hostilidad` | Permisos, symlinks, nombres con comillas, payloads de 5 MB, cwd borrado |
| `esquema` | 90 combinaciones de tipo equivocado + 192 combinaciones del protocolo |
| `idempotencia` | Cada comando tres veces, y los 14 caminos de error uno por uno |
| `instrucciones` | Que el skill y los comandos no pierdan sus reglas, y coincidan con la API |
| `cronometro` | Atribución de las horas, evidencia del reloj y el candado de cierre |

---

### El comando `clickup-flow`

Los ejemplos de este README usan `clickup-flow` por legibilidad. **El instalador no toca tu PATH
ni tus archivos de shell** — eso es tuyo, y un instalador global no tiene por qué reescribirlo.
Tenés dos formas, y las dos son válidas:

```bash
# 1. La ruta completa: funciona siempre, sin configurar nada
node "$HOME/.claude/clickup-flow/src/cli.mjs" doctor

# 2. Un alias, si vas a usarlo a mano seguido (el instalador imprime esta línea al terminar)
alias clickup-flow='node "$HOME/.claude/clickup-flow/src/cli.mjs"'
```

En PowerShell:

```powershell
Set-Alias clickup-flow "$env:USERPROFILE/.claude/clickup-flow/clickup-flow.cmd"
```

**Nada de esto le hace falta a Claude.** La skill y los comandos se instalan con la **ruta completa
ya sustituida**, precisamente para que el protocolo no dependa de que un nombre corto esté
disponible: un comando que existe en la máquina donde se instaló y falta en la siguiente fallaría
en silencio, y el síntoma sería "el protocolo no hizo nada".

---

## Cómo funciona

### Lo primero, porque define qué es esto

**El CLI no puede escribir en ClickUp, y nunca va a poder.** El conector que expone Claude Code es
una integración OAuth de claude.ai: no deja token en disco, no aparece en `mcpServers`, y ningún
proceso fuera de una sesión de Claude tiene por dónde llamarlo. Crear la tarea, comentarla y
cerrarla lo hace **el modelo**, vía MCP.

Eso deja una asimetría incómoda, y vale nombrarla antes que esconderla: los hooks son
deterministas pero no pueden escribir en el tablero; el modelo puede escribir pero es
no-determinista por definición.

Lo que cierra el hueco no es darle credenciales al CLI. Es dejar de depender de la **palabra** del
modelo. El harness le entrega al hook el resultado real de cada llamada MCP, así que el registro
local pasa de ser *lo que el modelo dice que hizo* a ser *lo que el harness vio que pasó*. Y con
esa evidencia en la mano, el hook `Stop` puede negarse a cerrar el turno.

> El modelo sigue siendo el único que puede escribir en ClickUp.
> Deja de ser el único que sabe si escribió.

### Los siete hooks

Los ejecuta **el harness de Claude Code, no el modelo**. Esa distinción es el punto: una
instrucción se puede olvidar o diluir cuando el contexto se comprime en una sesión larga; un hook
no.

| Hook | Cuándo | Qué hace |
| --- | --- | --- |
| `SessionStart` | Al abrir sesión y **al compactar** | Anuncia a qué lista de ClickUp está atado el proyecto, o que no tiene ninguna |
| `PreToolUse` | Antes de `Edit`/`Write`/`MultiEdit`/`NotebookEdit`/**`Bash`** | **Cancela la escritura** si no hay tarea reclamada ni exención. En un proyecto nuevo, **pregunta una vez** si entra al flujo |
| `PostToolUse` | Después de cada escritura MCP a ClickUp | Registra la mutación **real**, leyendo el resultado de la herramienta |
| `PreToolUse` | Antes de **arrancar o cargar** tiempo | **Cancela la llamada** si no está probado que el token es de quien ejecuta. Parar el reloj nunca se bloquea |
| `PostToolUse` | Después de cada llamada al **cronómetro** | Sabe si quedó un reloj corriendo, y sobre qué tarea |
| `PostToolUse` | Después de leer una tarea (`clickup_get_task`) | Aprende el nombre real de la tarea. **No** cuenta como evidencia de trabajo |
| `Stop` | Al querer terminar el turno | **No deja cerrar** con una tarea reclamada que nunca se registró en ClickUp. Una tarea ya registrada no pide un comentario de avance en cada turno: el comentario final se deja al cerrarla. Se lo pide al agente como contexto (`additionalContext`), no como un bloqueo con error, así que en el chat no parece una falla |

`Bash` está en el matcher del candado a propósito: sin él, `cat > archivo <<EOF`, `sed -i`, `tee`,
`git apply` y `python -c` pasaban de largo — y el modo `bypassPermissions` de Claude Code
**recomienda** justamente esas formas por encima de `Edit`/`Write`. Un candado evadible que se
presenta como garantía es peor que no tener candado.

### La obligación se arma sola, y por qué eso importa

Toda la verificación depende de una sola cosa frágil: que el matcher del `PostToolUse` coincida
con los nombres de las herramientas del conector de ClickUp. En esta máquina son
`mcp__claude_ai_ClickUp__clickup_*` y el matcher es exacto. **En otra instalación puede no serlo.**

Y si no coincide, la cadena se desmorona hacia el lado malo: el hook nunca corre, ningún claim se
verifica, `Stop` bloquea todos los turnos, `sync_failed` se acumula y el candado no abre más. La
herramienta te acusaría de no sincronizar algo que sincronizaste perfecto. Un problema de plomería
te traba la máquina — peor que el problema que la obligación viene a resolver, y en contra de la
regla que gobierna todo el resto: **fallar abierto cuando algo no está bien configurado.**

Así que se distinguen dos cosas que sin esto se ven iguales:

| Lo que se observa | Lectura | Qué hace |
| --- | --- | --- |
| Esta **tarea** no tiene evidencia | El modelo probablemente no cerró | Exige: `Stop` bloquea, `release` se niega |
| Esta **instalación** nunca registró ninguna | La plomería está rota | No exige nada, avisa fuerte |

La obligación **se arma sola** recién cuando el `PostToolUse` demostró correr al menos una vez. Y
mientras esté desarmada, `doctor` lo dice en una línea:

```
evidencia MCP   NUNCA registró nada ← la obligación de cerrar está DESARMADA
```

Se pierde algo de dureza. Se gana no poder trabar una máquina por un nombre de herramienta que
cambió.

**El costo, medido y dicho:** cada invocación del guard son ~136 ms, de los cuales **94 son el
arranque de node** — irreducible mientras el hook sea un proceso. Se intentó bajarlo cargando
módulos bajo demanda; la ganancia quedó por debajo del ruido entre corridas, así que el cambio se
revirtió en vez de dejar indirección sin beneficio demostrado. Agregar `Bash` al matcher sube la
cantidad de invocaciones por turno, y es un costo real que se paga a cambio de que el candado deje
de ser evadible con la herramienta que el propio harness recomienda.

**No hay hook por prompt.** Lo hubo, y se fue: spawneaba `node` en cada turno de cada proyecto de
la máquina (0,14 s medidos en repos donde el resultado estaba garantizado que era "no hacer nada")
y quemaba ~70 palabras de contexto por turno repitiendo algo ya leído. Su única función real —que
una sesión larga no se olvide tras compactar— la cubre `SessionStart`, que también dispara en
`compact`.

### El candado falla ABIERTO cuando no está configurado

Es lo más importante de una instalación global: los hooks corren en **todos** los repositorios de
la máquina, incluidos los que no tienen nada que ver con ClickUp. Un candado que se active ahí
convertiría una comodidad en algo que rompe trabajo ajeno.

Así que el `PreToolUse` deja pasar, sin decir nada, cuando:

- el proyecto está **excluido** a propósito;
- la decisión está **pospuesta** (ver más abajo);
- el candado está apagado en la configuración;
- hay una **tarea reclamada**;
- hay una **exención vigente declarada en esta misma sesión** (ver *La exención* más abajo);
- lo que se toca **no escribe nada** (un `ls`, un `rg`, un `git status`);
- lo que se edita es `CLAUDE.md`, `.gitignore`, algo dentro de `.claude/`, o **cualquier archivo
  fuera del proyecto** — configurar el tooling no es el trabajo compartido que el candado protege;
- **la configuración no se puede leer.** Un JSON roto desactiva el protocolo, no la máquina.

Una precisión que costó un bug: la exención de `.claude/` se evalúa sobre la ruta **relativa al
proyecto y anclada**, con `worktrees/` excluido explícitamente. Antes era un `includes('/.claude/')`
sobre la ruta absoluta — y como Claude Code crea sus worktrees en `<repo>/.claude/worktrees/<n>/`,
trabajar en un worktree eximía el **repo entero**: cada archivo de código, no solo la config.

### La exención: un permiso acotado, no un pase del día

`clickup-flow exempt --reason "…"` es la segunda salida del candado: dejás escrito por qué este
trabajo no amerita tarea y podés escribir. Tiene **dos** límites, y el importante no es el reloj.

**Vale para la sesión que la estrena.** La primera vez que el guard la honra, la exención queda
atada a esa sesión. Otra sesión no la hereda: la re-declara con el motivo actual, o reclama tarea.

Esto viene de un incidente concreto. Una sesión declaró *"generar los commits del trabajo ya
cerrado; no se escribe contenido nuevo"* a las 13:47. A las 20:20, otra sesión —trabajo
completamente distinto: un breaking change en 43 archivos que obligaba a tocar el entorno de cinco
aplicaciones antes de desplegar— vio el mensaje *"exención vigente, se puede escribir sin tarea"* y
escribió los 43 archivos sin reclamar nada. El cambio quedó fuera del tablero, y el aviso operativo
de que había que tocar el entorno sobrevivió solamente dentro del mensaje de un commit.

El defecto no era la duración. Era que la exención guardaba un motivo que **nada comparaba nunca**
contra el trabajo en curso: un bearer token, no un permiso. Atarla a la sesión cierra la clase de
falla entera, cualquiera sea la ventana.

*Detalle de implementación que importa:* la ata el **guard**, no el comando que la declara. El CLI
corre en el Bash del agente y el guard lee el `session_id` que le manda el harness; nada garantiza
que un job en background o un subagente vean el mismo id por las dos vías. Atando en el primer uso,
quien escribe el id y quien lo compara son el mismo actor y no pueden discrepar. Y si el harness no
expone `session_id`, no hay atadura y se cae al vencimiento por edad — una comparación imposible
nunca se lee como "es ajena", porque eso trabaría instalaciones enteras.

**Se vence sola a los 30 minutos.** Era 8 horas. Una ventana de jornada completa deja de significar
"permiso para esta tarea puntual" y pasa a significar "permiso para hoy". Media hora, y no menos,
por la asimetría de costos: vencer corto de más cuesta un comando de cinco segundos —y produce un
motivo *fresco*, que es lo que se quiere—; vencer largo de más cuesta un cambio desplegable sin
tarea. Pero una ventana que corta al medio el caso legítimo se esquiva con `--hours 8` de puro
fastidio, y ahí se perdió el mecanismo entero.

Con la atadura a la sesión, la duración es el **respaldo**: acota el daño de una exención olvidada,
y cubre las instalaciones donde no hay `session_id` para atar.

**`--hours` tiene techo: 8h.** Por encima de eso la respuesta correcta no es una ventana más larga,
es una tarea. El techo se aplica al declarar, al leer el archivo de estado —que se puede editar a
mano— y en `config set`, para que el archivo nunca diga una cosa y la herramienta haga otra.

Un `config.json` que venía de una versión anterior con `exemption_hours: 8` **se migra solo** a
0.5 la primera vez que se lee, y `doctor` lo dice. Sin eso, bajar el default de fábrica no habría
cambiado nada en ninguna instalación existente: `fillDefaults` solo rellena claves ausentes, y el 8
ya estaba escrito literal. Si pusiste otro valor a mano, se respeta: era tu decisión.

## Un proyecto nuevo: la herramienta pregunta sola

El registro de proyectos es **global** y vive en `~/.claude/clickup-flow/config.json`. No se
instala nada dentro de tus repos. Cada carpeta está en uno de cuatro estados:

| Estado | Qué significa | El protocolo |
| --- | --- | --- |
| `tasks` / `umbrella` | Registrado, con lista destino | **Se aplica** |
| `excluded` | El usuario dijo que no, por escrito | No, y no se vuelve a preguntar |
| `pending` | Lo vimos, nadie contestó todavía | No todavía — hay una pregunta abierta |
| *(sin entrada)* | Nunca se escribió código acá | No |

El cuarto estado, `pending`, es el que faltaba, y su ausencia era el defecto de fondo del
descubrimiento: "nunca lo vi" y "el usuario dijo que no" se comportaban **idéntico**. Los dos
hooks preguntaban lo mismo, así que el default de la herramienta era el silencio permanente y la
única forma de salir era que un humano tipeara `/clickup-setup`. Si el modelo no se acordaba de
ofrecerlo, nunca pasaba nada — y eso es exactamente lo que pasaba.

Ahora pregunta un hook, que no se olvida. En **la primera escritura de código** de cada solicitud
tuya, en una carpeta sin decidir, el candado se detiene con tres salidas:

```
Sí        → /clickup-setup                              queda registrado, no se pregunta más
No        → clickup-flow project exclude --reason "..."  queda registrado, no se pregunta más
Ahora no  → clickup-flow project skip                    sigue esta solicitud; en la próxima vuelve a preguntar
```

**Sí y No son definitivos. "Ahora no" no registra nada** — y por eso se vuelve a preguntar. La
cadencia está atada al `prompt_id` del harness, que es un UUID por cada mensaje tuyo: la pregunta
completa se hace una vez por solicitud.

**Ignorar la pregunta no es una salida.** Hasta el 17 dic 2026 el segundo intento de escribir
dentro de la misma solicitud pasaba solo, sin respuesta. Con una persona del otro lado era cómodo;
con un bot de un orquestador (Orca) fue el agujero: el bot no tenía a quién preguntar, reintentaba
y trabajaba sin tarea. Ahora cada reintento sin respuesta recibe un recordatorio corto y sigue
frenado. "Ahora no" se dice con `project skip`, y vale solo para la sesión que lo pidió y por diez
minutos hasta su próxima escritura. Los mensajes le ordenan a un agente sin persona del otro lado
que no elija ni corra `project skip` por su cuenta: reenvía la pregunta a quien le asignó el
trabajo y no escribe código hasta tener respuesta.

Esa cadencia es deliberada y reemplaza a un diseño anterior que estuvo mal. La primera versión
posponía **siete días** al preguntar, con el argumento de que un candado que insiste se desinstala.
El argumento era bueno y la conclusión errónea: si ignorás la pregunta una vez, el proyecto queda
sin decidir una semana entera y la herramienta no hace nada — que es exactamente el problema
original, en cámara lenta. La gente no lee los avisos que puede seguir de largo. Se insiste hasta
que haya un sí o un no, porque un proyecto sin decidir es un proyecto donde nada pasa y nadie se
entera.

Lo que evita que sea una plaga:

1. **Solo dispara ante una escritura real.** Leer, buscar, investigar y responder no la activan.
2. **La pregunta completa, una vez por solicitud.** Los reintentos reciben un recordatorio corto.
3. **Dos respuestas la terminan para siempre**, y una de ellas es "no".
4. **Se apaga para toda la máquina** con
   `clickup-flow config set --key defaults.ask_new_projects --value false`, y para una carpeta
   sola por varios días con `clickup-flow project snooze --days <N>`.

### Descubrimiento por organización

Si el repo nuevo comparte la organización del remote con otro ya configurado
(`github.com/acme/…`), la pregunta llega con la respuesta cargada:

```bash
clickup-flow project adopt --like "/ruta/del/otro/proyecto"
```

Copia el destino, las convenciones del tablero y los ajustes de redacción (idioma, público) — **no**
el rol ni la contraparte, que son propiedades de este proyecto en la cadena de entrega y heredarlas
crearía entregas hacia quien no corresponde. Si este proyecto ya tenía idioma o público, mandan los
suyos.

Un proyecto activo que no decidió idioma o público avisa al iniciar la sesión, al registrarlo y al
adoptarlo: sin decidirlos, lo que se escribe en ClickUp sale con el valor global (inglés).

El resolver de un proyecto sigue siendo: ruta exacta → **misma carpeta por `realpath`** (dos
symlinks al mismo directorio dejan de ser dos proyectos) → carpeta ancestro → **checkout principal
de un worktree enlazado** → mismo git remote. Una entrada `pending` nunca tapa una decisión: si la
carpeta tiene un pendiente propio pero su repo ya está decidido, gana el repo. Por remote se prefiere
un proyecto decidido a uno pendiente, y un checkout principal a la copia de un workspace.

### Worktrees: la decisión es del repo

Un `git worktree` enlazado (los workspaces de Orca, herdr o Claude Code) comparte el `.git` de su
checkout principal: es el mismo repo, no otro clon. Por eso hereda su decisión **completa**,
exclusión incluida, y `project set`, `project exclude` y `project adopt` corridos desde un worktree
registran la decisión en el checkout principal. Antes quedaba atada al workspace, que desaparece al
cerrarse, y el siguiente workspace volvía a preguntar.

La carpeta ancestro solo cuenta si es **la raíz de un repositorio git** (tiene `.git`, sea carpeta o
archivo). Una carpeta contenedora como `~/code`, que agrupa proyectos sin serlo, nunca propaga su
decisión —excluida o con tareas— a las carpetas de adentro: cada proyecto hijo se pregunta por su
cuenta. Abrir Claude en `repo/src/api` sigue usando la configuración de `repo`. Si un proyecto no es
un repo git, sus subcarpetas no lo heredan: se registra cada una.

### Un solo protocolo, resuelto por proyecto

La skill que lee Claude es genérica y **no contiene coordenadas**. Lo primero que hace es correr:

```bash
clickup-flow context
```

y eso imprime, para el directorio donde está parado: el espacio y la lista reales, el modo de
trabajo, **el id numérico al que hay que asignar**, qué campos usa el proyecto, dónde va la fecha
de fin, y si hay una tarea reclamada ahora mismo.

Por eso no hay copias que mantener sincronizadas: hay una fuente y una resolución.

---

## El flujo de trabajo

```
El usuario abre un proyecto nuevo
        │
        ▼
¿Esta carpeta ya tiene espacio de ClickUp?
        │
   ┌────┴─────┐
  NO          SÍ ──────► el protocolo aplica, con las reglas de ESE proyecto
   │
   ▼
/clickup-setup  ─── lista los espacios y pregunta:
   │                 · ¿en qué espacio y lista viven las tareas?
   │                 · ¿varias tareas normales, o una principal con subtareas?
   │                 · ¿o este proyecto queda excluido?
   ▼
Se registra la respuesta ── incluida la exclusión, que también se guarda
                            para no volver a preguntar nunca
```

Un proyecto excluido no vuelve a preguntar y **no genera ruido en ningún hook**: silencio total.
Si el usuario cambia de opinión, `/clickup-setup` lo reactiva — pero solo si lo pide él.

### El rol: quién entrega a quién

`mode` dice **cómo se ve** el proyecto en el tablero. `role` dice **hacia dónde entrega**, y es lo
que hace que el handoff reserve algo de verdad.

| Rol | Contraparte | Al cerrar | Bandeja de entrada |
| --- | --- | --- | --- |
| `fullstack` | — | siempre cierra | sus propias tareas |
| `backend` | registrada | puede dejar en el estado de handoff si toca el contrato | el backlog + pedidos detenidos |
| `backend` | **no registrada** | **siempre cierra** | el backlog |
| `frontend` | da igual | siempre cierra: es el final de la cadena | **el estado de handoff**, no `to do` |

**La tercera fila es la que importa.** Un `backend` sin contraparte que parkea una tarea en el
estado de handoff la deja esperando a **nadie**: no hay quien mire ese filtro, y la tarea *parece*
entregada. Antes de tener el rol, el protocolo decía *"si dudás, va al estado de handoff"* incluso
sin contraparte — o sea, perdía la tarea con apariencia de éxito.

**Un `frontend` puede pedirle trabajo al backend exista o no su repositorio.** La asimetría es
deliberada: parkear en el estado de handoff exige que alguien vigile ese filtro, mientras que una
tarea detenida con el pedido escrito la encuentra cualquiera. El pedido es a una persona, no a un
repositorio.

```bash
clickup-flow project set … --role backend --counterpart /ruta/al/frontend
clickup-flow project set … --role frontend --counterpart /ruta/al/backend
clickup-flow project set … --role fullstack
clickup-flow project set … --counterpart none    # quitar la contraparte
```

`role` y `mode` son **ortogonales**: podés tener un backend con tareas normales o un backend con
paraguas.

### Un estado del tablero no le veta el trabajo a nadie

Cuando el protocolo encuentra que el trabajo **ya está tomado o ya se hizo**, eso **no cancela
nada**. La herramienta existe para que nadie duplique *por accidente*, no para negar trabajo por un
estado en un tablero — y el usuario suele tener el contexto que falta: sabe que la otra persona no
está, que es urgente, o que en realidad es otra tarea que se parece.

**Se plantea una vez, con las tres salidas, y decide el usuario:**

| Opción | Qué pasa |
| --- | --- |
| **No es la misma tarea** | Tarea nueva, vinculada a la que se encontró. **El caso más frecuente** |
| **Sí es la misma, y la hago igual** | Se suma a los asignados y deja un comentario `TRABAJO EN PARALELO` con `notify_all` |
| **No la hago** | Para, y dice a quién escribirle |

Con la respuesta se procede, **y no se vuelve a plantear**. Repetir la advertencia cada turno es
exactamente lo que hace que la gente deje de leerla.

Lo único que no es opcional si elige seguir: el comentario con notificación. Es lo que evita que la
otra persona descubra el trabajo duplicado en el merge.

### Los dos modos

| Modo | Cómo se ve en el tablero | Cuándo |
| --- | --- | --- |
| `tasks` | Cada trabajo es una **tarea normal** en la raíz de la lista. Las subtareas son la excepción | Proyecto de larga vida, trabajo variado, tablero compartido con más gente |
| `umbrella` | Hay una **tarea paraguas** y cada trabajo es una **subtarea** suya | Iniciativa acotada que querés ver como una sola unidad |

### Los comandos

| Comando | Qué hace |
| --- | --- |
| `/task <descripción>` | Decide si amerita tarea, valida contra el tablero, la crea o la reclama |
| `/task end <id>` | Cierra: `complete` o handoff, con el comentario de cierre |
| `/task pause <motivo>` | `on hold` diciendo dónde quedó. Nunca se deja en `in progress` |
| `/task status` | Qué está en curso, quién lo tiene, qué está libre, y colisiones ya ocurridas |
| `/task handoff` | Lo que espera trabajo del otro rol |
| `/task blocks` | Las `on hold` con un pedido concreto adentro — no salen en ningún filtro habitual |
| `clickup-flow timer status` | ¿Hay un reloj corriendo, y las horas van a tu nombre? |
| `clickup-flow timer verify --user-id <id>` | Registra de quién es el token. **Sin esto el cronómetro no arranca** |
| `/clickup-setup` | Configura (o excluye, o reactiva) **este** proyecto |
| `/clickup-config` | Identidad, preferencias globales, proyectos registrados, diagnóstico |
| `clickup-flow gc --dry-run` | Muestra qué limpiaría: reclamos de carpetas borradas o sin actividad hace 3 días (`--days N`), reclamos guardados bajo un worktree, altas pendientes sin carpeta o cuyo repo ya está decidido, y copias del destino que dejó un `adopt` en un worktree de su propio repo, si nadie las personalizó después (rol, contraparte) y, sin carpeta, solo si la carpeta madre existe (un disco desmontado no cuenta como workspace cerrado). `--keep id,id` protege tareas |
| `clickup-flow gc` | Lo aplica y lo anota en `state/_gc-log.jsonl`. Solo toca el estado local, no ClickUp |
| `clickup-flow project add-remote --remote <url>` | Otro remote del mismo repo (fork, mirror) usa este proyecto y su estado |
| `clickup-flow project skip` | "Ahora no", dicho por una persona: libera el resto de la solicitud en curso sin registrar ninguna decisión |

Los comandos y la skill están en inglés desde la v1.1. Los nombres viejos de los subcomandos
(`/task fin`, `pausa`, `bloqueo`, `bloqueos`, `estado`) se siguen aceptando como alias.

### Funciona en cualquier entorno: Claude Code, Orca, herdr u otro

Casi no se reconoce a ningún programa por su nombre: se leen variables de entorno genéricas. La
única excepción es el chat nativo de Orca, porque ahí Claude Code dice que nadie mira el diálogo
aunque la persona sí lo ve.

| Variable | Efecto |
| --- | --- |
| `CLICKUP_FLOW_UNATTENDED=1` | Las preguntas se hacen en texto, al final del mensaje, en vez de con el diálogo de preguntas. `=0` fuerza el diálogo. Gana sobre la siguiente |
| `CLAUDE_CODE_SESSION_ATTENDED=0` | La pone Claude Code cuando nadie mira el diálogo (Orca, por ejemplo): mismo efecto que la anterior |
| `ORCA_CHAT_SCRATCH_DIR` sin `ORCA_TERMINAL_HANDLE`, `ORCA_PANE_KEY` ni `ORCA_AGENT_PANE` | Es el chat nativo de Orca: el diálogo sí se ve, así que se usa aunque la anterior valga 0. En una terminal de workspace (donde corren los bots) sigue en texto, para que el bot que contesta por ellos lo lea |
| `CLICKUP_TASK_ID=<id>` | La tarea que asignó el orquestador. Se reclama sola en la primera escritura, salvo que otra sesión viva ya la tenga. El START, el avance y el cierre en ClickUp se siguen exigiendo |

Los reclamos hechos desde un `git worktree` se guardan en el proyecto registrado (el checkout
principal, o el que comparte el remote), y el worktree enlazado es dueño de su reclamo aunque la
sesión cambie.

### Idioma y público de lo que se escribe en ClickUp

`/clickup-setup` pregunta dos cosas por proyecto:

| Ajuste | Valores | Default |
| --- | --- | --- |
| `language` | Cualquier código: `en`, `es`, `pt-BR`… | `en` |
| `audience` | `both` (resumen claro + detalle técnico), `plain` (solo lenguaje claro), `technical` | `both` |

El **título va siempre en lenguaje claro**: es lo que se ve en el tablero. Se cambia después con
`clickup-flow project set --language <código> --audience <público>` o globalmente con
`clickup-flow config set defaults.language <código>`.

Los **marcadores** de los comentarios son fijos y en inglés (`START`, `END`, `PROGRESS`,
`WITHDRAWN`, `REOPENED`, `BLOCKED`, `PARALLEL WORK`), porque el protocolo los lee para saber quién
tiene cada tarea. Los comentarios publicados con versiones anteriores (`INICIO`, `FIN`…) se siguen
reconociendo.

### Integración con claude-github-prs

Si está instalado [claude-github-prs](https://github.com/OJoshuaCG/claude-github-prs), un PR
puede agrupar varias tareas:

1. Los commits terminan con `Closes: CU-<id>` (termina la tarea) o `Refs: CU-<id>` (la avanza).
   El protocolo se lo indica al modelo cuando hay una tarea reclamada.
2. `/pr` arma un PR con todas las tareas de la rama.
3. Al abrir la sesión, esta herramienta lee el registro de entregas de claude-github-prs
   (solo lectura) y avisa si hay tareas por reflejar: comentario `PROGRESS` con el enlace mientras
   el PR está abierto, y cierre con `END` cuando se mezcla. Cada tarea se marca con
   `prs ledger ack` para no repetirla.

Sin claude-github-prs no cambia nada: el registro no existe y esta sección no aparece.

---

## Las decisiones que se tomaron

Los tres proyectos de origen se contradecían en cuatro puntos. No se podía "juntar todo": había
que elegir, y el criterio fue cuál de las dos versiones era verificablemente correcta.

### 1. `"me"` está prohibido como assignee — este era el bug

**El síntoma reportado: "a veces no asignaba las tareas correctamente".**

`clickup_resolve_assignees(["me"])` devuelve el **dueño del token de la integración**, no la
persona que está ejecutando. Dos de los proyectos lo usaban; el tercero lo prohibía
explícitamente y mantenía una tabla de equivalencias a mano.

En equipo, `"me"` le asigna **todas** las tareas a la misma persona. No falla, no avisa, y se
descubre semanas después cuando alguien filtra el tablero por asignado.

**Resolución:** el instalador resuelve tu **id numérico** una vez y lo guarda confirmado.
`"me"` no se usa nunca, y `identity set` **rechaza** cualquier valor que no sea numérico.

Y el detalle que lo hacía difícil: **el email de git no resuelve contra ClickUp.** Es normal que
la cuenta del tablero esté en un dominio corporativo y los commits vengan de un gmail. Así que hay
dos identidades y cada una tiene su uso:

| Para qué | Qué se usa |
| --- | --- |
| Escribir en los comentarios (detectar colisiones) | El **email de git** |
| Asignar la tarea | El **id numérico** de ClickUp |

La identidad va **dentro del texto** del comentario porque todos los comentarios se publican con
la cuenta del token: el campo "autor" de ClickUp es inútil para detectar colisiones.

### 1 bis. El cronómetro tiene el MISMO agujero, y encima sobre horas facturables

Cuando se agregó el registro de tiempo apareció exactamente el mismo problema, en un lugar donde
duele más. Las herramientas de tiempo del MCP —`clickup_start_time_tracking`,
`clickup_add_time_entry`— **no reciben un parámetro de asignado.** No es que esté desaconsejado
como `"me"`: no existe. El reloj corre **siempre a nombre del dueño del token OAuth**.

Si ese dueño no es quien ejecuta, todo el tiempo del equipo se le carga a una sola persona. La
llamada devuelve éxito, no hay error que revisar, y se descubre cuando alguien mira el reporte de
horas del mes.

**Resolución:** el cronómetro **no arranca hasta que se verifique de quién es el token**, y la
verificación usa la misma trampa que causaba el bug original — `clickup_resolve_assignees(["me"])`
devuelve el dueño del token, que es justo el dato que hace falta:

```bash
clickup-flow timer verify --user-id <lo que devolvió "me">
```

Si no coincide con tu id confirmado, el protocolo deja de ofrecer el cronómetro **y un hook
`PreToolUse` cancela la llamada si el modelo la intenta igual**. Esa segunda mitad es la que
importa: explicar no es impedir, y acá el daño es en los datos de otra persona. Tres estados
posibles, los tres cerrados: identidad sin resolver, token sin verificar, token ajeno.

La única herramienta de tiempo que **nunca** se bloquea es `clickup_stop_time_tracking`. Parar un
reloj no puede hacer daño, y es justo lo que hay que poder hacer cuando algo salió mal: un candado
que te impide apagar el reloj es un candado que te encierra adentro.

Además, `track_time` viene **apagado por default**. Encenderlo escribe entradas de tiempo en un
tablero compartido; una herramienta que empieza a cargar horas que nadie pidió se desinstala esa
misma tarde.

Y el registro del cronómetro va en un **hook aparte** del de las mutaciones, con su propio matcher
y su propio archivo de salud. Si compartieran registro, prender el reloj contaría como evidencia
de que el trabajo quedó anotado en la tarea — y entonces se podría reclamar, prender el reloj,
escribir código y soltar el claim sin haber comentado ni cerrado nada. El candado se abriría solo.

### 2. `assignees` se lee, se une y se escribe

`clickup_update_task.assignees` recibe la **lista completa** y no tiene `add`/`rem`. Mandar solo
tu id sobre una tarea que ya tenía dos asignados **borra a esas dos personas**, en silencio.

Los tres proyectos ya coincidían en esto. Se conserva, y el protocolo lo repite donde hace falta.

### 3. La fecha de fin NO va en `due_date` por default

Acá la contradicción era total: dos proyectos escribían la fecha de fin en `due_date`; el tercero
lo **prohibía**, con un motivo verificado — su equipo usa `due_date` como **fecha límite real**,
y hay tareas cerradas antes y después de la suya. Escribir ahí la fecha de fin **borra el
vencimiento que puso otra persona**, sin forma de recuperarlo.

**Resolución:** el default es `description` (línea `**Finalizado:** YYYY-MM-DD` + el `date_closed`
que ClickUp estampa solo, que ya es exacto). `due_date` no se toca.

**Y es configurable por proyecto**, porque los dos repos que ya tienen datos en `due_date` no
pueden cambiar de criterio retroactivamente. Ver [overrides](#overrides-por-proyecto).

### 4. Las tres fechas, y la ventana de búsqueda

Del tercer proyecto se adoptaron dos ideas que a los otros dos les faltaban:

- **Tres fechas distintas, no dos.** `date_created` lo estampa el servidor y **no se puede
  definir por API**, así que si el usuario pidió algo el lunes y la tarea se crea el miércoles, la
  fecha real se pierde. Por eso la **solicitud** va como línea en la descripción, el **inicio** en
  `start_date` (al reclamar, no al crear), y el **fin** solo al pasar a `complete`.
- **La ventana de búsqueda es escalonada.** Lo **abierto** se busca sin límite de fecha; lo
  **cerrado** y la búsqueda por texto, en una ventana (30 días por default). `on hold` y
  `update required` **nunca** se acotan: es trabajo parado esperando a alguien, y acotarlo lo
  volvería invisible justo cuando más falta hace.

El precio, dicho claro: una tarea cerrada hace más de 30 días no aparece, así que se puede rehacer
trabajo muy viejo. Es un intercambio deliberado — paginar cientos de tareas antiguas se paga en
**cada** reclamo.

### 5. Los nombres de los estados se capturan, no se asumen

Esto no venía de los tres proyectos: salió de verificar el tablero real y darse cuenta de que la
herramienta tenía un agujero.

El protocolo escribe `status: "in progress"`, `status: "complete"`. Esos nombres son los del
espacio Acme — pero **un espacio puede llamar a sus estados como quiera**. Si se llaman
`En progreso` y `Terminado`, cada `clickup_update_task` falla, y el síntoma que ve el usuario es
"el protocolo no hizo nada". Para una herramienta que se instala en cualquier proyecto, eso es un
bug.

Ahora `/clickup-setup` lee los estados reales con `clickup_get_list`, los mapea contra los cinco
roles que el protocolo necesita (libre, en curso, detenida, handoff, cerrada) y los guarda por
proyecto. `context` emite **esos** nombres. Los estados que sobran quedan declarados como *sin
significado en este flujo*, y el protocolo manda preguntar antes de asumir.

Y `project set` valida: si mapeás un estado que no está en la lista, **falla ahí** en vez de
dejarte descubrirlo en el primer update que no anda.

### 6. Dos afirmaciones heredadas que estaban mal, y se corrigieron

Las skills originales decían que estos puntos estaban "verificados contra la API". Al medirlos
contra un tablero real, dos no eran exactos:

**`date_closed` solo lo estampa `type: closed`, no `type: done`.** Los estados de ClickUp tienen
un `type`. En Acme, `complete` es `type: closed` y `reviewed` es `type: done`: los dos cierran
la tarea en la UI, pero **`reviewed` deja `date_closed` en `null`**. Por eso la fecha de fin nunca
se deja únicamente a ese campo, y por eso al mapear el rol "cerrada" conviene elegir uno de tipo
`closed`.

**`date_closed_from` no filtra estrictamente por fecha.** Devuelve las tareas del **grupo cerrado**
incluso cuando tienen `date_closed: null` — se comprobó con una tarea en `reviewed` que apareció en
una consulta acotada a 30 días teniendo `date_closed` nulo. Lo que sí hace, y es lo que importa, es
**excluir todo lo abierto**: por eso la regla de "nunca lo pongas en la búsqueda principal" era
correcta, aunque el motivo estuviera mal explicado.

### 7. El estado dejó de vivir dentro del repo

Los tres proyectos guardaban el claim en `.claude/.tarea-actual`, dentro del checkout. Ahora vive
en `~/.claude/clickup-flow/state/`. **La herramienta no escribe nada en tus repos** salvo que le
pidas explícitamente la nota en el `CLAUDE.md`.

### 8. La unidad de exclusión es la tarea, no el proyecto

Todo lo que sigue cuelga de una sola frase, y conviene leerla antes que el resto:

> **Dos sesiones sobre tareas distintas son trabajo en paralelo y nunca deben estorbarse.**
> **Dos sesiones sobre la misma tarea es trabajo duplicado, y eso es lo único que amerita frenar.**

El diseño original trataba el **proyecto** como la unidad de exclusión, y de ahí salían sus dos
defectos a la vez: rechazaba la segunda tarea del repo, y el hook `Stop` bloqueaba cruzado. Los
dos son el mismo error — frenar por coincidir de proyecto, que no es coincidir en nada.

Corregirlo abrió el agujero opuesto, y también hubo que cerrarlo: al quitar el rechazo del segundo
claim se lo quitó también a la **misma** tarea, así que una segunda sesión se quedaba con ella en
silencio y le pisaba el título. La primera no se enteraba nunca. Un rechazo demasiado ancho estaba
tapando, de rebote, el único caso que sí había que frenar.

Hoy `claim` se niega en exactamente una situación —misma tarea, otra sesión, todavía con señales
de vida— nombra quién la tiene, manda a leer los comentarios `INICIO`, y ofrece `--force`. Un
candado sin salida documentada se saltea por afuera.

**Un claim vence a las 2 horas sin señales de vida** (`defaults.claim_stale_hours`, configurable
por proyecto). Vencer no suelta nada ni bloquea a nadie: lo único que cambia es que tomar esa
tarea deja de necesitar `--force`. Y se mide desde la **última actividad** —la última mutación MCP
registrada sobre esa tarea, no la hora en que se reclamó— porque quien está trabajando de verdad
comenta el avance y mueve el estado. Vencer por el reloj del claim habría declarado abandonada una
tarea con actividad de hace un minuto.

**Lo que el candado no puede hacer, y conviene que esté escrito.** El criterio real es "la misma
tarea *o el mismo propósito*", y el código solo puede exigir el id: dos tareas distintas con el
mismo alcance son indistinguibles para él. Eso lo resuelve el Paso 1 del protocolo —buscar antes
de crear, comparando **por significado** y no por coincidencia literal de título— y es
responsabilidad del modelo, no del candado. Nadie debería creer que el candado lo cubre.

### 8 bis. N tareas activas por proyecto, y por qué nada elige por defecto

El estado guardaba **un** claim por proyecto, y eso no era una regla de trabajo: era el formato.
La consecuencia se veía en el caso más normal que hay —dos sesiones de Claude Code en el mismo
repo, una en la terminal y otra en el IDE— y era mala de dos formas a la vez:

- Reclamar la segunda tarea **fallaba**, y el mensaje sugería pausar la primera en `on hold`. O
  sea: una tarea perfectamente activa terminaba marcada como detenida, sin estar detenida por
  nada, solo para que otra pudiera empezar. El tablero dejaba de describir la realidad.
- El hook `Stop` exigía sobre ese claim único y sin dueño, así que **la sesión A no podía cerrar
  su turno hasta que la tarea de B estuviera verificada**, y B tampoco. Dos sesiones que no
  compartían nada quedaban trabadas una por la otra.

Ahora caben N, llaveadas por `task_id`. La sesión que reclamó queda anotada como atributo, y el
hook `Stop` exige **solo lo propio**. El candado de escritura, en cambio, sigue abriéndose con
cualquier tarea activa: distinguir sesiones ahí no aporta nada y su peor caso —una sesión
bloqueada a mitad del trabajo porque los dos ids de sesión no coincidieron— es mucho peor que el
de exigir de más al cerrar.

**El riesgo nuevo, y cómo se cierra.** Con varias tareas activas aparece la posibilidad de tocar
la equivocada: terminás la A y cerrás la B porque fue la última que reclamaste. La defensa no es
una advertencia, es una ausencia: **con más de una activa, ningún comando tiene default**.
`release` sin `--task-id` no elige ninguna — falla y te lista las candidatas. No existe "la
actual" ni "la última" en ninguna parte del código, así que ese error no se puede escribir. Con
una sola activa no hay ambigüedad posible y el id sigue siendo opcional.

Y la evidencia se ata por `task_id`: un comentario en la tarea A **no puede** marcar verificada
a la B, por construcción y no por cuidado.

Lo que no se movió es el cronómetro. **ClickUp acepta un solo reloj corriendo por persona**, es
del lado del proveedor, y no hay rediseño local que lo cambie. Lo único que se arregló es que el
reloj de una tarea ya no traba el `release` de otra: antes, cerrar la A fallaba pidiendo parar un
reloj que corría sobre la B.

### 9. El claim guarda el nombre real de la tarea, no solo el título que escribió el modelo

El `title` del claim lo escribe el modelo al correr `claim --title`, y nada lo ataba al `name` de
la tarea en ClickUp. Cuando divergen —porque el título describe *el trabajo* en vez de nombrar *la
tarea*— un lector posterior no puede distinguir "esto describe otra cosa" de "el estado está
corrupto".

No es hipotético. El 2026-09-21 una sesión leyó un claim cuyo título no reconocía contra el
tablero, concluyó que era estado viejo restaurado por un resume, e hizo `release --force` sobre el
claim de otra sesión. El resultado fue inocuo por casualidad —la tarea ya estaba `complete`, era un
candado huérfano— pero el dato que la confundió era real.

Ahora el harness archiva el nombre canónico y `status`, `doctor`, `context` y el aviso de
`SessionStart` muestran los dos **cuando difieren**, y callan cuando coinciden: un aviso que
aparece siempre se deja de leer.

**De dónde sale el nombre, que es la parte que no es obvia.** El CLI no puede preguntárselo a
ClickUp: no tiene token, y esa separación es la arquitectura entera. Y la respuesta de las
mutaciones tampoco lo trae — `clickup_create_task` y `clickup_update_task` devuelven
`{success, task_id, custom_id, task_url}` y nada más. El único que devuelve `name` es
`clickup_get_task`, que **no está** en `MCP_WRITE_TOOLS` y no debe estarlo: una lectura no es
prueba de que el trabajo se registró.

Donde sí está es en el **`tool_input`**: es el nombre que la llamada le *puso* a la tarea. Sigue
siendo evidencia que entrega el harness, no algo que el modelo nos cuenta aparte.

Y registrar un nombre **nunca** cuenta como evidencia de trabajo. Si contara, renombrar una tarea
alcanzaría para abrir el candado y soltar el claim sin haber comentado ni cerrado nada — la misma
asimetría por la que el cronómetro tiene su propio registro.

**Y las tareas preexistentes se cubren con un séptimo hook, de solo lectura.** Una tarea que se
reclama sin crearla ni renombrarla no pasa su nombre por ninguna mutación, así que se quedaba sin
`clickup_name` — y ese era justamente el caso del incidente. `clickup_get_task` tiene ahora su
propio matcher y su propio subcomando, `name-hook`.

La separación no es organización, es la garantía: **ese hook solo puede llamar a `recordTaskName`.**
Nunca `recordMcpWrite`, nunca `markEvidenceSeen`. Si una lectura contara como evidencia,
alcanzaría con *abrir* una tarea para poder soltar el claim sin haber comentado ni cerrado nada: el
candado se abriría con solo mirar. Hay un test que afirma exactamente eso.

Se eligió esto sobre la alternativa barata —que el modelo pasara `--task-name` al reclamar— y no
por el costo, que es un spawn por lectura y unas pocas lecturas por ciclo. Por coherencia: toda
esta herramienta existe para dejar de depender de la palabra del modelo. Un aviso que dice "ojo,
esta tarea se llama distinto" tiene que apoyarse en algo que el harness vio, no en un dato del
modelo comparado contra otro dato del modelo.

### 10. La evidencia estaba coja, y solo se vio validando contra el tablero real

Dos defectos que ninguna lectura de código encontró. Se vieron mirando el registro después de una
sesión real: se habían hecho **2 `create_task`, 4 `create_comment` y 4 `update_task`**, y el
registro guardaba **solo los 4 `update_task`**. Las tres herramientas estaban en el matcher.

- **Un `tool_response` que llega como string con JSON adentro se descartaba entero.** El extractor
  aplicaba `visitar()` —que sabe parsear eso— solo a la *entrada*, y a la *respuesta* le aplicaba
  `raiz()`, que abre con `if (typeof obj !== 'object') return`. Consecuencia:
  `clickup_create_task` no dejaba evidencia **nunca**, porque su id existe solo en la respuesta
  (cuando se la llama, la tarea todavía no existe y la entrada no puede nombrarla).
- **`entity_id` no se reconocía como id de tarea.** La herramienta vigente
  `clickup_create_comment` nombra así su objetivo; `task_id` lo usa solo la deprecada
  `clickup_create_task_comment`. Ningún comentario dejaba evidencia. No alcanzaba con agregar la
  clave al set: la misma apunta a listas y vistas según `entity_type`, así que se acepta solo
  cuando el tipo es `task` o no viene (el default del conector).

El costo era caro y silencioso: una tarea creada y comentada, sin ningún `update_task`, quedaba
"sin sincronizar" para siempre —`release` se negaba y `Stop` bloqueaba el turno—. Lo tapaba que el
protocolo siempre hace un `update_task` para poner `in progress`.

La lección de método, que vale más que el parche: **el matcher estaba bien y la lógica parecía
bien; lo que falló fue la forma del dato.** Eso no se descubre leyendo, se descubre mirando lo que
quedó registrado después de usar la herramienta de verdad.

---

## Lo que se consideró y se descartó

Está acá para que nadie tenga que adivinar si algo se pasó por alto o se decidió.

**Cubrir las escrituras por `Bash`.** El candado intercepta `Edit`/`Write`/`MultiEdit`, no un
`sed -i` ni un heredoc. Se evaluó un hook `PreToolUse` sobre `Bash` que buscara patrones de
escritura (`>`, `tee`, `sed -i`). **Descartado:** la tasa de falsos positivos es alta —`grep`,
`cat`, un build que escribe artefactos— y bloquear trabajo legítimo en todos los repos de la
máquina es peor que el hueco que tapa. Queda documentado como límite: es un candado fuerte, no
hermético, y saltearlo a propósito por Bash es violar el protocolo, no un resquicio.

**Asignar tags.** El tablero **sí** usa tags (`backend`, `whatsapp`, `frontend`, `ai`, `agentes`…).
Se podrían inferir de las tareas existentes. **Descartado, igual que en el protocolo original:** no
hay herramienta MCP para listar los tags de un espacio, y `clickup_add_tag_to_task` falla si el tag
no existe. Habría que deducirlos y acertarle al criterio de otra persona; un tag mal puesto ensucia
los filtros de todo el equipo. Los pone quien quiera, a mano.

**Sincronizar `TODO.md`.** Tus tres repos usan un `TODO.md` como espejo del detalle.
**Descartado:** automatizarlo significa escribir dentro de tus repos —lo contrario de la decisión
de sacar el estado de ahí— y los tres formatos son distintos. La herramienta **no lo toca ni lo
reemplaza**: si tu flujo lo usa, seguí manteniéndolo como hasta ahora.

**Distribuir como plugin de Claude Code** (`claude plugin install`). **Descartado por ahora:**
exige publicar un marketplace o repo público, y un plugin no hospeda tan bien un archivo de
configuración editable a mano con el registro de proyectos. Si más adelante lo quieren para el
equipo, el contenido de `assets/` ya está en la forma que un plugin necesita.

**Resolver la identidad sin intervención humana.** Se podría rankear el mejor candidato por
parecido de nombre. **Descartado:** es justo el error que la herramienta existe para eliminar. Un
parecido de apellido no es evidencia, y una asignación silenciosa al colega equivocado se descubre
semanas después. Si hay ambigüedad, decide el humano.

**Hacer `exemption_hours` y el candado configurables por proyecto.** **Descartado, pero por un
argumento distinto al original.** Decía acá que son "propiedades de la persona y de la máquina, no
del tablero", y eso no sobrevive al contraejemplo obvio: un repo de producción con breaking changes
no quiere la misma ventana que un scratchpad, y eso es una propiedad del **repo**. El motivo real
por el que sigue afuera es que dejó de importar: desde que la exención se ata a la sesión que la
usa, la duración es un respaldo y no la frontera, y una ventana por proyecto sería una perilla más
para afinar algo que ya casi no decide nada. Solo se overridean por proyecto las seis cosas que de
verdad cambian entre tableros.

**Detectar que `/mnt/c/...` y `C:\...` son la misma carpeta** (WSL y Windows). **Descartado a
propósito:** son dos instalaciones distintas de Claude Code, con dos `settings.json` y dos
`config.json`. Cada una necesita su propia entrada, y hay un test que lo fija. El instalador avisa
cuando detecta la otra.

---

## Configuración

Un archivo, `~/.claude/clickup-flow/config.json`, pensado para leerse y editarse a mano. Escribirlo
**nunca descarta claves que no conoce**, así que podés agregarle campos propios.

```json
{
  "identity": {
    "clickup_user_id": "5000000001",
    "clickup_email": "atorres@acme.example",
    "confirmed": true,
    "git_emails": ["ana.torres@example.net", "atorres@dev.example"]
  },
  "defaults": {
    "use_dates": true,
    "use_priorities": true,
    "auto_assign": true,
    "end_date_field": "description",
    "search_window_days": 30,
    "block_writes_without_task": true,
    "exemption_hours": 0.5
  },
  "projects": {
    "/home/alex/code/mensajeria-api": {
      "name": "mensajeria-api",
      "mode": "tasks",
      "space_id": "2000000001",
      "list_id": "4000000001",
      "handoff": true,
      "git_remote": "github.com/acme/mensajeria-api"
    }
  },
  "team": {}
}
```

**`git_emails`** es la lista de emails que son *vos*. Sirve para que un `INICIO` hecho desde otra
máquina tuya no se lea como la colisión de un compañero. Se aprende sola cada vez que reclamás.

**`git_remote`** hace que un segundo clone del mismo repo herede la configuración en vez de volver
a preguntar.

### La ventana de búsqueda (`search_window_days`)

Antes de crear una tarea, el protocolo busca si ya existe. **Lo que está abierto se busca siempre
completo**, sin límite de fecha — incluido lo que espera a otra persona, porque un handoff de hace
tres meses sigue siendo un handoff pendiente. Eso no se configura.

Lo que se acota es lo **cerrado**, y el intercambio es real en las dos direcciones:

| Valor | Qué pasa |
| --- | --- |
| `7`–`15` | Búsquedas baratas, pero una tarea cerrada hace más tiempo no aparece y se puede rehacer trabajo viejo |
| `30` | El default |
| `90`, `365` | Se escapa menos; cada reclamo pagina más |
| **`0`** | **Sin límite.** El protocolo **quita el filtro de fecha** y pasa de tres pasadas a dos, porque `include_closed: true` sin filtro ya trae todo |

**Con un tablero chico, `0` es la mejor opción**: es barato y no se pierde nada. Con cientos de
tareas cerradas, acotar empieza a valer la pena.

Se pregunta en la instalación, y se cambia después en cualquier momento:

```bash
clickup-flow config set --key defaults.search_window_days --value 90    # global
clickup-flow config set --key defaults.search_window_days --value 0     # sin límite
clickup-flow project set … --search-window-days 15                      # solo este proyecto
```

`clickup-flow status` te dice cuál está en efecto (`cerradas 15d` o `cerradas sin límite`), y marca
si viene de un override del proyecto.

### Overrides por proyecto

Estos seis campos se pueden definir por proyecto, y ganan sobre el default global:

```
use_dates · use_priorities · auto_assign · end_date_field · search_window_days · track_time
```

```bash
clickup-flow project set --mode umbrella --list-id … --end-date-field due_date
```

Existen porque la misma máquina necesita respuestas distintas por tablero. Lo demás —la identidad,
el candado— es propiedad de la persona y de la máquina, no del tablero, y se queda global.

---

## Migrar los tres proyectos actuales

> ⚠️ **La configuración vieja SÍ hay que quitarla, y no es cosmético.** Las skills y los comandos
> de proyecto **ganan** sobre los globales. Y el `CLAUDE.md` de mensajeria dice textualmente *"Si hay
> otra skill de ClickUp cargada (por ejemplo una global de la cuenta), **gana esta**"*. Esa frase
> sola alcanza para que el agente siga el protocolo viejo —con `"me"` como assignee, o sea el bug—
> aunque ya hayas instalado esto.

### 0. Ver qué hay que limpiar

Corré esto **dentro de cada repo**. No borra nada: detecta, explica por qué cada cosa molesta, y
te da el comando exacto.

```bash
clickup-flow migrate
```

En tus tres repos va a encontrar seis conflictos: la skill del repo, el `/task` del repo, los dos
hooks, las entradas de `hooks` en el `settings.json` del repo, y el `CLAUDE.md`. Los dos últimos
los marca como **a mano**, porque son archivos donde hay más cosas que no hay que tocar.

Y el mapeo del equipo lo trae con un comando:

```bash
clickup-flow migrate --import-users
```

Preserva `confirmado: false` y la nota que explica por qué — si una entrada existía sin nota, la
**completa** en vez de saltearla. `confirmed` se combina de forma conservadora: si alguna de las dos
fuentes dice "sin validar", el resultado es "sin validar". Nunca se promueve solo, y no borra el
archivo original.

### 1. Registrar los proyectos

> ⚠️ **Todos los ids, nombres y emails de este README son FICTICIOS.** Los dominios salen de
> RFC 2606 (`example.com`, `.example`), que están reservados para documentación y no pueden
> existir; los ids usan rangos sintéticos que ningún workspace real produce. Reemplazalos por los
> tuyos — y no los pegues en el repositorio: sacá los tuyos con `clickup_get_workspace_hierarchy`
> y `clickup_get_list`, y si querés tenerlos a mano, guardalos en un archivo local que el
> `.gitignore` ya excluye (`MIGRACION.local.md`).

Ajustá los ids y las rutas, y corré cada bloque **dentro de su carpeta**.

Los estados del ejemplo son los nombres canónicos que suele traer una lista:
`to do` · `on hold` · `in progress` · `update required` · `reviewed` (type `done`) ·
`complete` (type `closed`). **Los tuyos pueden llamarse distinto: leelos con
`clickup_get_list`,** que es justo lo que hace `/clickup-setup`.

```bash
# ---- mensajeria-api — varias tareas normales, sin paraguas -----------------------------------
cd /ruta/a/mensajeria-api
clickup-flow project set \
  --mode tasks --name "mensajeria-api" \
  --workspace-id 1000000001 \
  --space-id 2000000001 --space-name "Acme" \
  --folder-id 3000000001 --folder-name "Mensajeria" \
  --list-id 4000000001 --list-name "List" \
  --handoff true \
  --status-todo "to do" --status-in-progress "in progress" \
  --status-on-hold "on hold" --status-handoff "update required" \
  --status-done "complete" \
  --available-statuses "to do|on hold|in progress|update required|reviewed|complete"

# ---- db-gateway (backend) — paraguas + subtareas, fin en due_date -----------------
cd /ruta/a/db-gateway
clickup-flow project set \
  --mode umbrella --name "db-gateway" \
  --workspace-id 1000000001 \
  --space-id 2000000001 --space-name "Acme" \
  --folder-id 3000000002 --folder-name "Plataforma" \
  --list-id 4000000002 --list-name "Gateway" \
  --umbrella-task-id 86abc0001 \
  --handoff true --naming prefixed \
  --end-date-field due_date \
  --status-todo "to do" --status-in-progress "in progress" \
  --status-on-hold "on hold" --status-handoff "update required" \
  --status-done "complete" \
  --available-statuses "to do|on hold|in progress|update required|reviewed|complete"

# ---- db-gateway-frontend — mismo tablero, misma paraguas --------------------------
cd /ruta/a/db-gateway-frontend
clickup-flow project set \
  --mode umbrella --name "db-gateway-frontend" \
  --workspace-id 1000000001 \
  --space-id 2000000001 --space-name "Acme" \
  --folder-id 3000000002 --folder-name "Plataforma" \
  --list-id 4000000002 --list-name "Gateway" \
  --umbrella-task-id 86abc0001 \
  --handoff true --naming prefixed \
  --end-date-field due_date \
  --status-todo "to do" --status-in-progress "in progress" \
  --status-on-hold "on hold" --status-handoff "update required" \
  --status-done "complete" \
  --available-statuses "to do|on hold|in progress|update required|reviewed|complete"
```

> `reviewed` queda **sin mapear a propósito**: existe en el tablero pero ninguno de los tres
> proyectos declaró qué significa. El protocolo lo va a reportar como estado sin significado y va
> a mandar preguntar antes de asumir — que es exactamente lo que decían tus skills.

Y la identidad, una sola vez para las tres:

```bash
clickup-flow identity set --id 5000000001 \
  --email atorres@acme.example --name "Ana Torres" --confirmed
```

> Los dos repos de `db-gateway` **comparten lista y tarea paraguas a propósito**: el
> ciclo `update required → in progress (fe) → complete (fe)` ocurre sobre la misma subtarea. Si el
> frontend tuviera tablero propio, `update required` no reservaría nada.

Verificá cada uno con `clickup-flow context`.

### 2. Migrar el mapeo del equipo

El `clickup-usuarios.json` del frontend tenía dos entradas. La segunda estaba marcada
`confirmado: false` con una nota honesta: coincidía el apellido pero **no el nombre de pila**.
Eso se conserva como estaba, sin ascenderlo:

```bash
clickup-flow team add --git-email ana.torres@example.net   --clickup-id 5000000001 \
  --name "Ana Torres" --clickup-email atorres@acme.example --confirmed

# Sin --confirmed: sigue siendo una deducción sin validar, y no se asigna con ella sin preguntar
clickup-flow team add --git-email bsalas.dev@example.org --clickup-id 5000000002 \
  --name "Bruno Salas" --clickup-email bsalas@acme.example \
  --note "Coincide el apellido pero no el nombre de pila. Confirmar antes de asignar."
```

### 3. Quitar la configuración vieja de cada repo

`clickup-flow migrate` ya te dio los comandos exactos con las rutas de tu máquina. En resumen:

```bash
rm -rf .claude/skills/clickup-task-flow .claude/skills/clickup-task-flow-frontend
rm -f  .claude/commands/tarea.md
rm -f  .claude/hooks/recordar-protocolo.sh .claude/hooks/bloquear-sin-tarea.sh
rm -f  .claude/.tarea-actual .claude/.sin-tarea
# clickup-usuarios.json podés dejarlo: ya está migrado y no molesta
```

Y dos cosas **a mano**, que son las que importan:

**El `settings.json` de cada repo.** Borrá solo las entradas de `hooks` que nombran esos dos
scripts. **No toques el resto** — el del backend, por ejemplo, tiene una lista larga de
`permissions.deny` sobre `pytest` que no tiene nada que ver con esto.

**El `CLAUDE.md` de cada repo.** Quitá de la sección de gestión de tareas la referencia a la skill
del repo y —sobre todo— **la declaración de prioridad**. Mientras esa frase esté, el agente va a
buscar el protocolo viejo aunque ya no exista el archivo. `/clickup-setup` te ofrece un bloque
corto de reemplazo, con marcadores para poder actualizarlo después sin reescribir nada.

**Lo que NO se migra ni se borra: `TODO.md`.** Sigue siendo el espejo detallado de las tareas, y
esta herramienta no lo toca ni lo reemplaza. Si tu flujo lo usa, mantenelo como hasta ahora.

### 4. Verificar

```bash
clickup-flow migrate     # ya no debería reportar conflictos
clickup-flow context     # el protocolo que queda tiene que ser el nuevo
clickup-flow doctor
```

---

## Diagnóstico

```bash
clickup-flow doctor      # hooks registrados, identidad, proyectos mal configurados
clickup-flow status      # el proyecto actual, en una pantalla
clickup-flow context     # el protocolo resuelto completo
clickup-flow project list
```

`doctor` detecta específicamente los dos errores silenciosos: un proyecto en modo `umbrella` **sin
tarea paraguas** (crearía subtareas sueltas en la raíz) y una **identidad sin resolver** (no podría
asignar).

### Problemas frecuentes

**"El protocolo no dice nada en un proyecto que configuré."**
Los hooks se leen al arrancar la sesión. Reiniciá Claude Code y corré `clickup-flow doctor`.

**"Me bloquea una escritura y no debería."**
Es el candado haciendo su trabajo. Dos salidas legítimas: reclamar la tarea, o declarar la
exención con su motivo (`clickup-flow exempt --reason "…"`). Si querés apagarlo del todo:
`clickup-flow config set --key defaults.block_writes_without_task --value false`.

**"Dice que hay una exención vigente pero que es de otra sesión."**
Es el diseño, no un bug. Una exención se emite para **un trabajo concreto** y la consume la sesión
que la estrena; la siguiente no la hereda. Si lo que estás haciendo es ese mismo trabajo,
re-declarala con el motivo actual y seguís. Si es otra cosa —y casi siempre lo es— esa es
exactamente la escritura que tenía que frenarse.

**"No encuentra a mi usuario de ClickUp."**
El instalador solo puede consultar la API si le das un token personal, porque el conector que usa
Claude Code es OAuth y no deja token en disco. Sin token, la primera sesión lo resuelve por MCP:
corré `/clickup-config` y elegí `identidad`.

**"Instalé pero Claude sigue usando la skill vieja del repo."**
Las skills del proyecto tienen prioridad sobre las globales. Quitá la del repo (paso 3 de la
migración).

---

## Actualizar

**Instalar y actualizar son el mismo comando.** No hay un `--update`: correr el instalador de nuevo
*es* la actualización.

```bash
cd /ruta/a/claude-clickup-tasks
git pull && ./install.sh          # o  .\install.ps1
```

Qué hace exactamente, verificado con tests que instalan una versión y le ponen otra encima:

| | |
| --- | --- |
| **Motor** | Se reemplaza completo. Un módulo que la versión nueva ya no trae **desaparece** |
| **Skill y comandos** | Se re-renderizan con la ruta del CLI ya sustituida |
| **Archivos obsoletos** | Se borran. Si una versión renombra un comando, el viejo **no queda huérfano** |
| **Hooks** | Se reemplazan sus tres entradas. **No se duplican** por reinstalar |
| **Tu configuración** | Intacta: proyectos, identidad, mapeos del equipo, overrides |
| **Tu `settings.json`** | Intacto salvo nuestras tres entradas. Backup con timestamp antes de escribir |

El instalador te dice qué pasó: `instalado 1.0.0`, `reinstalado 1.0.0 (sin cambio de versión)` o
`actualizado 1.0.0 → 1.1.0`. Y avisa de cada archivo que quitó por obsoleto.

Para saber qué versión tenés:

```bash
clickup-flow doctor      # primera línea: version
./install.sh --status
```

> El manifiesto de archivos instalados vive en `config.json` (`installed_files`). Es lo que permite
> borrar un comando renombrado sin tocar uno que hayas creado vos con el mismo nombre: solo se
> quitan rutas que **esta herramienta puso**.

---

## Desinstalar

```bash
./uninstall.sh                    # o  .\install.ps1 -Uninstall
```

Quita, **usando el manifiesto** (así que también se lleva archivos de versiones anteriores con
otros nombres):

- los hooks de `settings.json`, y solo esos;
- los permisos de lectura de ClickUp que agregó, y solo esos;
- la skill, los tres comandos y los wrappers;
- el motor.

**Todo lo demás de `settings.json` queda intacto** — tus hooks, tus `allow`/`deny`, tu modelo, tu
tema. Hay un backup con timestamp antes de escribir.

**No borra la configuración por defecto**, y pregunta aparte si querés hacerlo. Ahí viven tus
proyectos registrados y los mapeos del equipo: si vas a reinstalar, decí no y recuperás todo tal
cual. Está cubierto por tests, incluida la reinstalación posterior.

Si querés borrar todo, incluida la configuración, respondé sí a esa pregunta — o a mano:

```bash
rm -rf ~/.claude/clickup-flow
```

---

## Qué NO va a ClickUp

Credenciales, contenido de `.env`, tokens, claves, volcados de datos de clientes, ni fragmentos de
consultas con datos reales. ClickUp es un sistema externo: lo que se escribe ahí sale del repo.
Vale también para los adjuntos.

Los documentos se **referencian** (ruta + sección + hash del commit), no se adjuntan: un adjunto
queda congelado, y en cuanto el doc cambia, miente.
