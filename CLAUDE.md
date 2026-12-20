# CLAUDE.md

Guía para asistentes de IA que trabajen en este repositorio. Lee esto antes de
hacer cambios.

## Qué es este proyecto

**Vigilante de ofertas** para Leo Visual (v3, 31/10/2026). Un único script de Node.js que corre en
GitHub Actions de forma continua (en bucle, con auto-encadenado): revisa cada
~1 minuto Behance (listas `sort=recent` de freelance y empleo, parseando el estado
JSON `beconfig-store_state`; la página 2 cada 10 pasadas) y cada ~5 min otras
plataformas de ofertas —el
[Job Board de Behance](https://www.behance.net/joblist), el RSS de diseño de
[We Work Remotely](https://weworkremotely.com/) y la API de
[Remote OK](https://remoteok.com/)—, detecta ofertas nuevas, las filtra por
relevancia (diseño/branding/social/motion/vídeo publicitario) y envía cada una a
Telegram con una propuesta personalizada lista para copiar y pegar. Funciona en
la nube, aunque el PC del usuario esté apagado.

No es una aplicación con servidor ni dependencias npm: es un script de un solo
archivo ejecutado por un cron de Actions.

## Estructura

```
vigilante.js                      Toda la lógica (fuentes, filtros, propuesta, Telegram, estado)
.github/workflows/vigilante.yml   Cron horario + bucle de ~5,5 h + keepalive semanal
README.md                         Documentación de operación (en español)
estado/seen.json                  Estado en runtime: IDs de ofertas ya vistas (NO en git;
                                  lo crea el script y lo persiste actions/cache)
```

No hay `package.json`, `node_modules`, build, tests ni linter. El script usa solo
módulos nativos de Node (`fs`, `path`) y el `fetch` global (requiere Node 18+; el
workflow fija Node 24 desde la v3.2).

## Cómo funciona `vigilante.js` (flujo de `main()`)

1. `loadState()` carga `estado/seen.json`. Si no existe, es la **primera
   ejecución** (`firstRun`): se registra una línea base sin enviar ningún aviso.
2. Recorre el array `SOURCES`. Cada fuente es autónoma: su `fetch()` devuelve
   `{ jobs, via, fails }` y un fallo suyo no tumba a las demás (se captura y se
   sigue con la siguiente).
3. Todas las ofertas se juntan en un `Map` por `id` (con prefijo de fuente, ver
   abajo).
4. Las ofertas cuyo ID no está en `seen` son nuevas **si su fuente ya está
   inicializada** (línea base por fuente, ver abajo). Para cada una:
   - Se marca como vista *antes* de filtrarla (si no, cada pasada volvería a
     analizarla y a abrir su página en Behance).
   - Si trae `enrich: true` (solo Behance), `enrichBehance` abre la página de la
     oferta y extrae `title`, `description`, `budget` del JSON embebido.
   - `passesFilters` descarta si contiene una palabra de `EXCLUDE` o si no
     contiene ninguna de `INCLUDE` (coincidencia por **palabra completa**).
   - `buildProposal` arma el mensaje de propuesta; `sendTelegram` lo envía con la
     etiqueta de la plataforma (`🔔 Nueva oferta en Remote OK (REMOTE)`).
5. `saveState()` guarda los IDs vistos (recortados a `MAX_SEEN = 3000`) y las
   fuentes ya inicializadas.

### Arquitectura de fuentes (`SOURCES`)

Añadir una plataforma = añadir una entrada a `SOURCES` con una función `fetch()`
que devuelva `{ jobs, via, fails }`. Cada oferta debe traer, como mínimo:
`id`, `sourceKey`, `source`, `type`, `title`, `url` (y opcionalmente
`description`, `budget`, `enrich`). El resto del flujo —filtros, propuesta,
Telegram, memoria de vistas— es común y no hay que tocarlo.

Fuentes actuales:

| Clave | Plataforma | Origen | Notas |
|---|---|---|---|
| `behance` | Behance | HTML del joblist (regex sobre `/joblist/{tipo}/{id}/{slug}`) | Recorre `SEARCHES`; enriquece cada oferta abriendo su página (`enrich: true`) |
| `wwr` | We Work Remotely | RSS de `remote-design-jobs` | Título original `"Empresa: Puesto"` → `"Empresa — Puesto"` |
| `remoteok` | Remote OK | API JSON pública | El primer elemento del array es un aviso legal: se ignora (no tiene `position`) |

**IDs con prefijo:** `behance:<id>`, `wwr:<slug>`, `rok:<id>`. Así dos plataformas
nunca colisionan. Si añades una fuente, usa un prefijo propio.

**Estado v2 y compatibilidad:** `seen.json` es
`{ v: 2, seen: [ids], initialized: [claves de fuente] }`. Si se encuentra el
formato antiguo (un array pelado), se interpreta como IDs de Behance y se
normalizan a `behance:<id>`, marcando `behance` como ya inicializada. No rompas
esta compatibilidad sin migrar el cache.

**Línea base por fuente:** una fuente que no esté en `initialized` registra sus
ofertas actuales como vistas **sin avisar**. Así, añadir una plataforma no
provoca una avalancha de decenas de mensajes en Telegram.

### Resiliencia de red (importante)

Behance suele bloquear la IP de los runners de Actions (403), así que **todo
depende de los proxies de lectura**. `fetchVia(url, attempts)` prueba los intentos
en orden hasta que uno valide: para Behance, **directo → codetabs → allorigins →
corsproxy → jina**; para WWR y Remote OK, **directo → allorigins**. Cada intento
lleva su propio `validate(body)` (que haya `/joblist/`, `<item>` o que el JSON
empiece por `[`) para no dar por buena una página de error —Cloudflare devuelve
HTTP 200 en sus páginas de error, por eso `behanceValidate` exige ver `/joblist/`.

**Lección de sept-2026:** jina empezó a devolver 403 y allorigins 5xx *a la vez*,
los dos únicos respaldos de entonces, y el vigilante estuvo **días ciego sin que
nadie se enterara**. De ahí vienen dos decisiones: mantener siempre **varios**
proxies, y el aviso de ceguera de abajo. No dejes la cadena con un solo respaldo.

### Pausa progresiva por fuente (backoff)

Una fuente caída tarda **minutos** en agotar todos sus proxies (Behance: 10
búsquedas × 4 intentos = 40 peticiones fallidas por pasada) y retrasa a las que sí
funcionan. Por eso, tras `BACKOFF_TRAS` (3) pasadas seguidas sin datos, la fuente
se deja en pausa: `BACKOFF_BASE_MS` (5 min) doblando hasta `BACKOFF_MAX_MS` (1 h).
Al primer resultado bueno se reinicia (`sourceFails`/`sourceSkip` a 0).

**Excepción importante:** si TODAS las fuentes acabaran en pausa a la vez, el
vigilante se quedaría inactivo a propósito y retrasaría su propia recuperación.
En ese caso se levantan las pausas y se reintenta. No quites esa salvaguarda.

### Aviso de "vigilante ciego"

Si **ninguna** fuente devuelve datos, el ciclo no envía ofertas y sale con código 0
(no marca el run como fallido). Además lleva la cuenta en el estado:
`blindSince` (cuándo empezó la ceguera) y `blindNotified` (si ya se avisó).
Si la ceguera supera `BLIND_ALERT_MS` (1 h), manda **un solo** aviso por Telegram;
cuando vuelve a haber datos, avisa de la recuperación y reinicia ambos campos. No
lo conviertas en un aviso por pasada: sería spam cada 3 minutos.

## Configuración (todo al inicio de `vigilante.js`)

- v3: **sonda de IDs** (`SONDA_*`, `sondaBehance`, `probarId`): vía principal.
  Las fichas `/joblist/{freelance|fulltime}/{id}/` se leen DIRECTAS desde el runner
  (las listas /joblist dan 403 y los proxies fallan); IDs impares crecientes; un ID
  inexistente o borrador responde 3xx. Cerca (8 por delante) + lejos (10 por pasada,
  rotando hasta +316) + huecos (4 por detrás). `state.sonda[tipo].max` es el frente.
  Estreno: recorre 160 IDs y solo avisa lo publicado en las últimas 2 h.
  `BEHANCE_LISTAS` (sort=recent) por proxy cada `LISTAS_CADA` pasadas, con pausa
  propia (`listasFallos`/`listasPausaHasta`) y resincronización de la sonda.
  `SEARCHES` ya no se usa. `ENCAJE_ALTO` / `ENCAJE_MEDIO` /
  `NO_ENCAJA` / `SENIOR` (función `encaje`: niveles alto, medio, bajo, no; bajo y
  no llegan en silencio y no van a la cola), `LINEAS_TEMA` + `buildProposal`
  (propuesta honesta en español o inglés: solo trabajos reales de Leo; nunca
  años, premios ni «exactamente lo que hago»), `migradoV3` (línea base silenciosa
  una sola vez al estrenar la v3), `estado.json` en la rama `cola` cada 30 min.
  Diagnóstico: `DIAGNOSTICO=1 node vigilante.js` (workflow «Diagnóstico de proxies»).

- v3.1: **webs mundiales** `remotive`, `jobicy`, `himalayas` (prefijos `rmt:`, `jcy:`,
  `hml:`). Además de `cada`, tienen `cadaMs` (normas de cada API: Remotive ≤ 4/día,
  Jobicy ≤ 1/h) con `state.ultimaConsulta`. Encaje por `job.textoEncaje` (título +
  categorías) y `ubicacionPermitida` (`filtrarUbicacion`). Las alto/medio de fuentes
  no Behance van a `mundo.json` (rama `cola`, `publicarMundo`), que lee la tarea
  «Revisión de empleo LinkedIn (cada hora)»; bajo/no no se avisan. `ofertas.json` no cambia.
- v3.2 (07/11/2026): **carta con la API de Anthropic** (`redactarCarta`). Si existe el
  secreto `ANTHROPIC_API_KEY`, cada oferta que encaja (Behance alto/medio y webs
  mundiales alto/medio) se revisa y se contesta EN EL MOMENTO: decisión
  (`enviar`/`dudosa`/`espera`/`descartar`), motivo, carta y, si es freelance, precio.
  Salida forzada con la herramienta `responder_oferta`. El precio NO lo decide el
  modelo: `precioFreelance` aplica la regla de Leo (10/11/2026): si el cliente dice una cifra
  concreta en la descripción (campo `precio_cliente`), esa cifra; si no, el MÁXIMO de su rango;
  siempre dentro del rango del cliente y se
  comprueba que la carta lleva ese número. `CARTA_SISTEMA` = los únicos hechos de Leo
  que se pueden usar (de «Datos fijos» del Seguimiento_Empleo): si cambian, se cambian
  ahí. `avisosCarta` marca «fluent», «expert», años, premios o «Claude». Topes
  `CARTA_MAX_POR_HORA` (30) y `CARTA_MAX_POR_DIA` (150), reintento solo en 429/5xx.
  Resultado → Telegram («Carta lista») y campo `carta` en ofertas.json / mundo.json.
  Sin clave o si la API falla, todo sigue como en la v3.1 (propuesta de plantilla).
  Modelo: variable del repo `ANTHROPIC_MODEL` (por defecto `claude-opus-5-5`, elegido por Leo el
  10/11/2026) y esfuerzo `ANTHROPIC_EFFORT` (por defecto `medium`). Los modelos 5.5 NO admiten
  `tool_choice` «tool»/«any» (400): se usa `auto` + herramienta `strict` con `additionalProperties: false`.
  Tampoco `temperature`/`top_p`/`top_k`, prefill ni `thinking: disabled`. Coste medido ≈ 0,03 USD/carta.
  Prueba sin avisar: *Run workflow* con `prueba_carta` = nº de ofertas (o
  `PRUEBA_CARTA=3 node vigilante.js` en local, con la clave en el entorno).
- v3.3 (16/11/2026): **filtros previos y carta v2**, tras el análisis de los 40 rechazos de
  Behance (Drive › 02_Empleo › «2026-11-16_Analisis_propuestas_rechazadas_Behance» y
  «2026-11-16_Tarea_Envio_Behance_v2_texto_para_aprobar»).
  - `filtroPrevio(job)` corre ANTES de la API (todas las fuentes, tras `encaje`):
    `trampa` (título/empresa/contacto con «Follow the link», «accept offer/order», «Order Notify»,
    «Hi dear», «Verification link»…, o que son solo «Info», «Information», «Verification»,
    «New offer»; enlace externo para aceptar/verificar en la descripción; plantilla de la
    campaña «new home goods brand»), `ubicacion` (residencia OBLIGATORIA fuera de la UE —«preferred»
    no cuenta; «US»/«UK» se convierten distinguiendo mayúsculas— o recibir producto físico) y
    `sin-ia` («no AI», «without AI», «organic only», «hand-drawn only», «sin IA»…). Solo casos
    claros: lo dudoso lo sigue decidiendo la API. El resultado es `cartaDeFiltro` =
    `{ decision: 'descartar', filtro, motivo, modelo: 'filtro previo (sin API)' }`: la oferta va
    igual a la cola (la tarea la apunta como DESCARTADA) pero no gasta API ni lanza la tarea.
    Las trampas NO se avisan por Telegram; ubicación y sin IA llegan en silencio.
    Contadores `filtroTrampa`, `filtroUbicacion`, `filtroSinIA` en estado.json.
  - `CARTA_SISTEMA`: Leo es «creative director at LeoVisual.nl»; si la oferta no habla de IA
    (lo calcula `hablaDeIA` y va en el mensaje), la carta no la menciona; nunca reconoce
    carencias (en su lugar, una muestra corta y concreta, sin inventar); enlace directo al
    proyecto de Behance más parecido (lista PROYECTOS DE BEHANCE: si se publica uno nuevo, se
    añade ahí y en Drive › 13_Portfolio_Que_Falta_Behance); plazo según el tamaño (campo
    `plazo` de la herramienta → `carta.plazo`); español solo si la oferta está en español, si
    no inglés; freelance ≤ 900 caracteres; firma «Leo Gómez · LeoVisual.nl».
  - `avisosCarta(texto, ctx)` añade avisos: «reconoce una carencia», «habla de IA y la oferta
    no», «Leonry», plantilla, falta la firma, más de 1.000 caracteres (freelance).
  - Prueba EN SECO de los filtros (sin API, sin Telegram, sin escribir):
    `PRUEBA_FILTROS=1 node vigilante.js` (lee ofertas.json y mundo.json de la rama cola, o
    `PRUEBA_ARCHIVOS=a.json,b.json`). La prueba de cartas (`prueba_carta`) aplica también el filtro.
- v3.4 (19/11/2026): **buzón del navegador de Leo**. Desde el 17/11 19:15 UTC Behance responde
  403 a los runners de GitHub en TODO (fichas, listas y los proxies jina/codetabs/allorigins/corsproxy;
  ver `diagnostico.json`). No se intenta esquivar ese bloqueo con otros servidores. En su lugar:
  - El «vigía» (script que la tarea de las :23 pone en marcha en una pestaña de behance.net del
    navegador integrado de Leo, `buzon/vigia.js` en la documentación de Drive) lee cada 3 min las
    dos listas `sort=recent`, abre por `fetch` solo las fichas que el buzón aún no tiene (≤ 25,
    2,5 s entre fichas) y las manda (POST no-cors, con token) a un **buzón de Google Apps Script**
    de la cuenta de Leo. El buzón solo guarda lo que manda el navegador (máx. 60 fichas, 500 IDs).
  - `leerBuzon` (dentro de `sourceBehance`, cada pasada) hace GET `?desde=<ms>` y convierte cada
    ficha con `aplicarFicha(job, { jobDetails })` → mismo flujo de siempre (encaje, `filtroPrevio`,
    carta con la API, cola, Telegram). Lo publicado hace más de 3 días entra como línea base.
  - La dirección del buzón NO está en el código: se lee de `config.json` en la rama `cola`
    (campo `buzonBehance`, relectura cada 15 min) o de la variable `BEHANCE_BUZON_URL`. Leerlo
    da fichas públicas; escribir exige el token que solo tienen el buzón y la tarea.
  - La sonda directa se pausa sola si sale toda bloqueada (5 min doblando hasta 1 h).
  - `saludBehance`: aviso por Telegram UNA vez si Behance lleva 1 h sin datos (sonda, listas o
    latido del vigía de hace < 20 min) y aviso de la vuelta. Antes el único aviso era el de
    «todas las fuentes caídas» y el 17–19/11 nadie se enteró en 2 días.
  - `estado.json` → bloque `behance` (buzón configurado, último latido del vigía, último dato,
    pausa de la sonda, aviso enviado).
  - Carta: enlace de SESTEO (identidad + packaging de bebida, «concept project») para branding,
    identidad, packaging y etiquetas.
- v3.5 (20/11/2026): **sin descripción, sin carta**. Desde el 20/11 ~11:54 UTC las listas
  `sort=recent` vuelven a llegar a ratos por jina, pero las fichas siguen en 403: las ofertas
  entran solo con el título. `redactarCarta` ya no llama a la API si una oferta de Behance no
  trae descripción: devuelve `{ error, sinDescripcion: true }` (contador `cartasSinDescripcion`)
  y la tarea de envío escribe la carta al abrir la ficha real en el navegador de Leo. Telegram
  lo dice en una línea y no pega la propuesta de plantilla. `extractBehanceJobs` quita los «)»
  sobrantes del slug (markdown de jina: `[Título](…/slug)`), que salían en título y enlace.
- v3.6 (29/11/2026): **carta al llegar la ficha**. Las ofertas de Behance que van a la cola con
  `carta.sinDescripcion` se guardan en `state.sinFicha` (id → ts, `SIN_FICHA_MAX_MS` = 3 días). Si
  luego `leerBuzon` trae su ficha con descripción (`porBuzon`), `main` la manda a
  `completarConFicha`: `filtroPrevio` + `redactarCarta`, Telegram («ficha completa») y
  `completarCola`, que sustituye su entrada de `ofertas.json` conservando posición, `vista` y los
  campos que haya añadido la tarea, y marca `cartaCompletada`. Además, en `sourceBehance` la
  ficha del buzón gana a la versión de la lista sin descripción de la misma pasada. Contador
  `cartasCompletadas`. No relanza la tarea de Claude.
- `SOURCES` — plataformas vigiladas (añadir/quitar aquí).
- `SEARCHES` — términos de búsqueda de Behance (`''` = portada del joblist).
- `INCLUDE` / `EXCLUDE` — palabras clave para el filtro de relevancia, comunes a
  todas las fuentes. `EXCLUDE` incluye los términos de contenido adulto, que se
  filtran siempre.
- `GATE_TITLES` — títulos que en realidad son el muro de aviso de Behance
  ("Adult content", "Content warning"…) y no la oferta real. Si `enrichBehance`
  detecta uno, marca `job.gated` y conserva el título derivado del slug en vez
  de sustituirlo por el del muro.
- `hasKeyword` — la comparación es **por palabra completa** (`\bpalabra\b`), para
  que `ai` no salte dentro de "email"/"available" ni `content` dentro de
  "Adult content". No lo cambies por `includes()`.
- `TOPIC_LINES` — frases que se inyectan en la propuesta según el tema detectado
  (YouTube, social, logo/brand, motion, publicidad/UGC/Amazon, AI). Máximo 2.
- `buildProposal` — plantilla de la propuesta (datos personales y enlaces de Leo
  Visual). Cámbiala aquí si cambian portfolio, redes o el texto.
- `MAX_SEEN` — cuántos IDs recordar.

Ajustar filtros, búsquedas o el texto de la propuesta = editar estas constantes;
no hace falta tocar la lógica.

## Secretos y entorno

- `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` se leen de `process.env` y se inyectan
  desde los **Secretos del repositorio** en el workflow. Nunca los pongas en el
  código ni en commits.
- `ANTHROPIC_API_KEY` (secreto opcional del repo, v3.2): clave de la API para escribir
  las cartas. La crea Leo; nunca en el código ni en commits.
- `DISPATCH_PAT` (secreto del repo): token personal usado **solo en el workflow**
  para que la vigilancia se auto-encadene (ver abajo). Si no existe, el workflow
  sigue funcionando pero depende del cron de respaldo. Permiso necesario: Actions
  read/write sobre este repo (fine-grained) o scopes `repo`+`workflow` (clásico).
- Cola de revisión (vía principal desde 31/10/2026): `publicarCola` añade cada
  oferta nueva de Behance que pasa los filtros a `ofertas.json` en la rama `cola`
  (máx. `COLA_MAX` = 100, las nuevas arriba) con la API de contenidos de GitHub y
  `GITHUB_TOKEN` (inyectado en el workflow; `GITHUB_REPOSITORY` lo pone Actions).
  Si la rama no existe, la crea desde main. La tarea de Claude «Respuesta a
  ofertas del bot Behance» lee `https://raw.githubusercontent.com/LEONIDES600/behance-vigilante/cola/ofertas.json`
  cada hora: si cambias el formato (`ofertaParaCola`), cambia también su prompt.
  Un fallo de la cola no tumba el vigilante (se registra y sigue).
- `CLAUDE_ROUTINE_TOKEN` (secreto opcional del repo) + `CLAUDE_ROUTINE_ID` (fijado en el
  workflow): `fireRoutine` lanza, por cada oferta nueva de Behance que pasa los
  filtros, la tarea de Claude «Respuesta a ofertas del bot Behance» vía
  `POST https://api.anthropic.com/v1/claude_code/routines/{id}/fire` con el texto
  de `routineText` (formato «OFERTA DEL BOT»: el prompt de la tarea depende de él).
  Sin reintentos (cada llamada crea una sesión). Tope `ROUTINE_MAX_POR_HORA` = 20
  (la API admite 30/h por tarea), contado en `state.routineFires`. Sin el secreto
  no se lanza nada.
- El estado (`estado/`) se persiste entre runs con `actions/cache` (no con commits).

## Workflow de Actions (`vigilante.yml`)

La vigilancia es **continua**. Mecanismo principal = cron horario + bucle largo;
el auto-encadenado es una mejora opcional:

- **Bucle largo**: cada ejecución revisa todas las fuentes en bucle durante ~5,5 h
  (cada 3 min), con `timeout-minutes: 345`. Así una sola ejecución cubre casi todo
  el día.
- `schedule: '7 * * * *'` (cada hora) = **mecanismo principal** que arranca la
  vigilancia. Con el bucle de 5,5 h + `concurrency` (una pendiente), el relevo entre
  ciclos es continuo, sin huecos. + `workflow_dispatch` (lanzar a mano).
  - Nota histórica: el `*/10` original no se disparaba en repo recién creado; tras
    actividad de commits el planificador empezó a disparar el cron con normalidad.
- **Auto-encadenado (opcional)**: si existe el secreto `DISPATCH_PAT`, el paso final
  (tras guardar el estado) relanza el workflow vía API, quedando 100% independiente
  del cron. Se usa un PAT porque el `GITHUB_TOKEN` por defecto **no** puede disparar
  workflows. Si el secreto falta, el paso no hace nada y manda el cron horario.
- `concurrency: vigilante` con `cancel-in-progress: false`: nunca hay dos runs a la
  vez; un run encadenado/cron queda pendiente hasta que termina el actual.
- Restaura/guarda el cache `seen-*` (carpeta `estado`) antes y después del bucle.
  El reencadenado va **después** de guardar, para que el siguiente run parta de los
  IDs ya vistos y no duplique avisos.
- Job `keepalive`: commit vacío semanal para que GitHub no pause el cron de respaldo
  por inactividad (se pausa tras 60 días sin actividad en el repo).
- `permissions: contents: write` (necesario para el push del keepalive).
- Minutos de Actions: el repo es **público**, así que correr ~24/7 es gratis.

## Convenciones

- **Idioma: español.** Comentarios, logs de consola, README, mensajes de commit y
  texto de operación van en español. (Las propuestas a clientes en `buildProposal`
  están en inglés a propósito, porque las ofertas son internacionales.)
- Un solo archivo, sin dependencias externas: mantén el script autocontenido y sin
  añadir paquetes npm salvo necesidad real.
- Sin secretos en el código. Sin romper la cadena de proxies. Salir con código 0
  cuando no hay datos (no marcar fallo por bloqueos de red).
- Una fuente que falle no debe tumbar a las demás: su error se captura y se sigue.
- Estilo: Node moderno (`async/await`, `const`, template strings), funciones
  pequeñas y de un propósito.

## Flujo de desarrollo

No hay build ni tests. Para validar cambios:

```bash
# Ejecución local (necesita Node 18+ y los secretos en el entorno)
TELEGRAM_BOT_TOKEN=xxx TELEGRAM_CHAT_ID=yyy node vigilante.js
```

- Comprobación de sintaxis rápida: `node --check vigilante.js`.
- La primera ejecución local crea `estado/seen.json` como línea base y no envía
  nada. Bórralo para volver a probar desde cero. Si añades una fuente, basta con
  quitar su clave de `initialized` en `seen.json` para volver a "estrenarla".
- Para probar sin enviar a Telegram, puedes comentar la llamada a `sendTelegram`
  o revisar la lógica con logs.
- En la nube: *Actions → Vigilante Behance → Run workflow* para lanzar a mano y
  ver los logs.

## Git

- Rama de trabajo activa: `claude/job-offers-additional-platforms-r3wtjt`.
  Desarrolla y haz push ahí; no empujes a `main` sin permiso explícito.
- **No** crees pull requests salvo que el usuario lo pida.
- No commitees `estado/seen.json` (es estado de runtime; se gestiona vía cache).
- Mensajes de commit en español, claros y descriptivos.
