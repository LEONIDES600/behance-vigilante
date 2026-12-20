# Vigilante de ofertas — Leo Visual (nube)

Revisa Behance cada ~1 minuto desde GitHub Actions (We Work Remotely y Remote OK,
cada ~5 min), puntúa si cada oferta nueva encaja con los servicios de Leo y la
envía a Telegram con una propuesta honesta lista para copiar. Funciona aunque el
PC esté apagado.

## Novedades de la v3.6 (29/11/2026): la carta llega cuando llega la ficha

Si una oferta de Behance entra primero por la lista (solo título, «sin descripción») y
después el vigía de tu navegador trae su ficha completa, ahora el bot **escribe la carta
con la descripción real**, actualiza esa oferta en `ofertas.json` (campo
`cartaCompletada`, sin moverla) y te la manda por Telegram. Antes esa ficha se ignoraba
porque la oferta ya estaba «vista», y la oferta se quedaba sin carta (24 de las 100 de la
cola el 29/11). Se recuerdan 3 días. Contador `cartasCompletadas` en `estado.json`.

## Novedades de la v3.5 (20/11/2026): sin descripción, sin carta

Cuando una oferta de Behance llega solo con el título (las listas pasan por jina, pero la
ficha sigue bloqueada para GitHub), el bot ya no pide la carta a la API: saldría genérica y
sin precio. La oferta va a la cola con la carta marcada «sin descripción» y la tarea de envío
la escribe al abrir la ficha real en el navegador de Leo. También se quita el «)» que se
colaba al final de algunos títulos y enlaces.

## Novedades de la v3.4 (19/11/2026): Behance a través del navegador de Leo
- Desde el 17/11 Behance bloquea (403) a los servidores de GitHub. Ahora Behance lo
  lee el **navegador de Leo**: una pestaña (el «vigía», que arranca la tarea de las
  :23) deja cada 3 min las fichas nuevas en un **buzón de Google Apps Script** de su
  cuenta, y el bot las recoge, filtra y escribe la carta como siempre.
- La dirección del buzón va en `config.json` de la rama `cola` (`buzonBehance`).
- Aviso por Telegram si Behance lleva 1 h sin datos, y otro cuando vuelve.
- La carta enlaza SESTEO para branding y packaging.

## Novedades de la v3.3 (16/11/2026): filtros anti-trampa y carta v2
- Antes de escribir la carta (sin gastar API) se descartan las **ofertas trampa**
  («Follow the link to accept offer», «Accept order here», «Verification», «Hi dear!»,
  «New offer», «Information», enlace externo para aceptar o verificar…), las que
  **exigen vivir fuera de la UE** o **recibir producto físico**, y las que dicen
  **«no AI»**, «without AI» u «organic only». Quedan en la cola como «descartar»
  (con `carta.filtro`). Las trampas **no llegan a Telegram**.
- La carta sigue las reglas v2: nunca «no tengo esto en mi portfolio» (en su lugar,
  una muestra corta y concreta), sin «AI studio» si la oferta no habla de IA,
  enlace al proyecto de Behance más parecido, plazo según el tamaño del encargo
  (`carta.plazo`), español o inglés y firma «Leo Gómez · LeoVisual.nl».
- Prueba en seco de los filtros: `PRUEBA_FILTROS=1 node vigilante.js`.

## Novedades de la v3.1 (31/10/2026): empleo remoto en todo el mundo
- Nuevas webs: **Remotive** (API pública, 1 consulta cada 6 h: pide máx. 4 al día),
  **Jobicy** (1 por hora) e **Himalayas** (3 búsquedas rotando cada 2 h). Se estrenan
  en silencio; en estas webs el encaje se decide por el título y la categoría, y se
  descarta lo que solo admite residentes fuera de la UE (EE. UU., UK, Canadá…).
- De las webs que no son Behance solo llegan a Telegram las 🔥/✅ (máx. 8 por web y
  pasada), y se guardan en **`mundo.json`** (rama `cola`; mismo esquema que
  `ofertas.json` + `fuente`). La lee la tarea «Revisión de empleo LinkedIn (cada hora)».
  `ofertas.json` (Behance) no cambia.

## Novedades de la v3 (31/10/2026)
- **Detección al momento con la «sonda de IDs»:** desde GitHub, Behance bloquea las
  listas (/joblist) y los proxies fallan a menudo, pero las fichas de oferta se
  leen directas. Los IDs son impares y crecientes, y un ID que no existe redirige.
  Cada pasada (cada 60 s) prueba los IDs justo por delante del último visto, un
  trozo de una ventana más lejana y unos pocos huecos por detrás. Una oferta
  nueva llega a Telegram en 1–2 minutos, sin depender de proxies.
- Las listas ordenadas por «lo más reciente» (`sort=recent`) siguen como
  respaldo por proxy cada 5 pasadas (con su propia pausa si fallan); sirven
  para resincronizar la sonda. Antes se miraba la primera página de 10 búsquedas
  en orden «recomendado», y una oferta nueva podía tardar horas o no salir.
- **Datos completos:** lee el estado JSON que Behance incrusta en la página
  (presupuesto, remoto/presencial, empresa, contacto) y en la ficha
  (descripción, solicitantes, días hasta el cierre, si se solicita fuera).
- **Encaje con tus servicios:** 🔥 ENCAJA · ✅ PUEDE ENCAJAR · ⚪ POCO ENCAJE ·
  ⛔ NO ENCAJA (joyería, arquitectura/CAD, moda, presencial, ≤100 USD…). Las de
  poco o ningún encaje llegan **en silencio** (sin sonido). Solo las 🔥 y ✅ van a
  la cola de Claude.
- **Propuesta honesta** en el idioma de la oferta (español o inglés), con trabajos
  reales del portfolio; ya no dice «exactamente lo que hago».
- **Proxy que aprende:** prueba primero el que funcionó la última vez; añadido
  corsproxy.io y jina en modo HTML.
- **Salud:** cada 30 min publica `estado.json` en la rama `cola` (última pasada
  con datos, proxy, contadores del día). Aviso de «vigilante ciego» a los 30 min.
- **Diagnóstico:** *Actions → Diagnóstico de proxies → Run workflow* prueba cada
  proxy desde un runner real y deja el resultado en `cola/diagnostico.json`.

Plataformas vigiladas:
- **Behance** — [Job Board](https://www.behance.net/joblist) (portada + 9 búsquedas).
- **We Work Remotely** — feed RSS de la categoría de diseño remoto.
- **Remote OK** — API JSON pública.
- **Remotive**, **Jobicy** e **Himalayas** — APIs públicas de empleo remoto mundial (v3.1).

## Cómo funciona
- `vigilante.js` — cada fuente del array `SOURCES` aporta sus ofertas; el resto
  del flujo (filtros, propuesta, Telegram y memoria de vistas) es común. Compara
  con las ya vistas y envía las nuevas a Telegram. Si una fuente bloquea la IP
  del runner, pasa automáticamente por proxies de lectura de respaldo (para
  Behance: codetabs → allorigins → corsproxy → jina).
- **Aviso si se queda ciego:** si durante más de 1 hora *ninguna* plataforma
  responde, te manda un aviso a Telegram (una sola vez) y otro cuando se
  recupera. Así te enteras si el vigilante se rompe, en vez de pensar que
  simplemente no hay ofertas.
- **Filtros de relevancia:** solo avisa de ofertas de diseño/branding/social/
  motion/vídeo publicitario, y descarta contenido para adultos. La coincidencia
  es por palabra completa, así que "ai" no salta dentro de "email".
- **Línea base por fuente:** cuando se añade una plataforma nueva, su primera
  pasada registra las ofertas actuales como vistas *sin avisar*; solo notifica
  las que aparezcan a partir de ese momento (así no llega una avalancha inicial).
- `.github/workflows/vigilante.yml` — cada ejecución vigila en bucle ~5,5 h
  (revisa cada 3 min) y al terminar **se relanza a sí misma**, así la vigilancia
  es continua sin depender del cron de GitHub. El cron horario queda como red de
  seguridad. El estado (ofertas ya vistas) se conserva con actions/cache.
- Secretos del repositorio: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
  `DISPATCH_PAT` (token personal para el auto-encadenado; ver más abajo) y
  `CLAUDE_ROUTINE_TOKEN` (revisión automática; ver más abajo).
- **Revisión automática (desde el 31/10/2026):** cada oferta nueva de **Behance**
  que pasa los filtros se añade a `ofertas.json` en la rama **`cola`** (con el
  token propio del workflow, sin claves extra). La tarea de Claude «Respuesta a
  ofertas del bot Behance» lee esa cola **cada hora (08:23–23:23, hora de
  Ámsterdam)**, abre cada oferta en el navegador del ordenador de Leo, decide si
  encaja con sus servicios, solicita los empleos que encajan y, en los
  freelance, prepara la propuesta y pregunta el precio a Leo. El mensaje de
  Telegram lo indica («🤖 En cola»). Opcional: con el secreto
  `CLAUDE_ROUTINE_TOKEN`, además se lanza la tarea al instante (máximo 20 por hora).

## El secreto `DISPATCH_PAT` (auto-encadenado)
Para que el vigilante se relance solo sin depender del cron, necesita un token
personal con permiso para disparar el workflow:
1. GitHub → *Settings* (de tu cuenta) → *Developer settings* → *Personal access
   tokens* → *Fine-grained tokens* → *Generate new token*.
2. *Resource owner*: tu cuenta. *Repository access*: solo `behance-vigilante`.
3. *Permissions* → *Repository permissions* → **Actions: Read and write**.
4. Genera y copia el token.
5. Repo → *Settings* → *Secrets and variables* → *Actions* → *New repository
   secret*. Nombre: `DISPATCH_PAT`. Valor: el token. Guardar.

Sin este secreto el vigilante sigue funcionando, pero depende del cron de respaldo.

## El secreto `CLAUDE_ROUTINE_TOKEN` (opcional: revisión al instante)
1. claude.ai/code/routines → abre «Respuesta a ofertas del bot Behance» →
   *Add another trigger* → **API** → *Generate token*. Cópialo (solo se ve una vez).
2. Repo → *Settings* → *Secrets and variables* → *Actions* → *New repository
   secret*. Nombre: `CLAUDE_ROUTINE_TOKEN`. Valor: el token. Guardar.
3. Si alguna vez generas un token nuevo, el anterior deja de valer: actualiza el secreto.

## Operación
- **Ver ejecuciones:** pestaña *Actions* del repositorio.
- **Lanzar a mano:** *Actions → Vigilante Behance → Run workflow*.
- **Pausarlo:** *Actions → Vigilante Behance → ⋯ → Disable workflow*.
- **Cambiar filtros/búsquedas:** edita las constantes al inicio de `vigilante.js`.
- **Añadir/quitar plataformas:** edita el array `SOURCES` en `vigilante.js`.
- **Reiniciar la memoria de ofertas vistas:** borra los caches en
  *Actions → Caches* (la siguiente ejecución registra línea base sin avisar).

## Notas
- GitHub no garantiza la puntualidad de los crons: el intervalo real suele ser
  de 10-20 minutos.
- Si el repositorio pasa 60 días sin actividad, GitHub pausa los crons; el
  trabajo `keepalive` hace un commit vacío semanal para evitarlo.
- El repositorio es público (los minutos de Actions son gratis e ilimitados en
  repos públicos); los secretos de Telegram NO son visibles.
