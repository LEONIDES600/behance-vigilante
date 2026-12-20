#!/usr/bin/env node
/*
 * Vigilante de ofertas — versión GitHub Actions (Leo Visual) · v3.1 (31/10/2026)
 * Corre en la nube en bucle (una pasada cada ~1 min): detecta ofertas nuevas en
 * Behance y, con menos frecuencia, en webs de empleo remoto de todo el mundo
 * (We Work Remotely, Remote OK, Remotive, Jobicy, Himalayas). Puntúa si encajan
 * con los servicios de Leo y avisa por Telegram. Las de Behance que encajan van a
 * la cola ofertas.json (tarea «Respuesta a ofertas del bot Behance»); las de las
 * otras webs, a mundo.json (tarea «Revisión de empleo LinkedIn (cada hora)»).
 *
 * v3.2: si existe ANTHROPIC_API_KEY, la API escribe la carta de cada oferta de
 * Behance que encaja en el momento de detectarla (Telegram + campo «carta» de la cola).
 *
 * v3.3 (16/11/2026): filtros previos sin API (trampas, residencia fuera de la UE o
 * producto físico, «no AI») → carta «descartar» con carta.filtro; las trampas no se
 * avisan por Telegram. Carta con las reglas v2 (sin reconocer carencias, muestra
 * concreta, sin «AI studio» si la oferta no habla de IA, enlace al proyecto de
 * Behance más parecido, plazo según el tamaño, español o inglés, firma fija).
 * Prueba en seco de los filtros: PRUEBA_FILTROS=1 node vigilante.js
 *
 * Secretos del repositorio: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (y opcionales:
 * DISPATCH_PAT, CLAUDE_ROUTINE_TOKEN, ANTHROPIC_API_KEY). GITHUB_TOKEN lo inyecta el workflow.
 * Estado: estado/seen.json (persistido entre ejecuciones con actions/cache)
 * Modo diagnóstico: DIAGNOSTICO=1 node vigilante.js (prueba cada proxy y publica
 * el resultado en la rama «cola», archivo diagnostico.json; no avisa ni guarda estado).
 * Prueba de cartas: PRUEBA_CARTA=3 node vigilante.js (o PRUEBA_IDS=564041,563839).
 */
const fs = require('fs');
const path = require('path');

const VERSION = 'v3.6 · 29/11/2026';

// ───────────────────────────── Configuración ─────────────────────────────
// Behance: dos listas ordenadas por «lo más reciente» (sort=recent). Una oferta
// nueva sale arriba del todo, así que basta con mirar la primera página de cada
// una en cada pasada. Antes se miraba la primera página de 10 búsquedas en orden
// «recomendado», y una oferta nueva podía tardar o no aparecer nunca.
const BEHANCE_LISTAS = [
  'https://www.behance.net/joblist?jobType=freelance&sort=recent',
  'https://www.behance.net/joblist?jobType=fulltime&jobType=contract&sort=recent',
];
const BEHANCE_PAGINA2_CADA = 10;   // cada N pasadas se mira también la página 2 (por si llega una ráfaga)
const LISTAS_CADA = 5;             // las listas van por proxies (Behance bloquea /joblist al runner): cada 5 pasadas
const LISTAS_TIMEOUT_MS = 12000;
// BUZÓN (v3.4, 19/11/2026). Desde el 17/11 Behance responde 403 a los servidores de
// GitHub (fichas, listas y todos los proxies). El navegador de Leo sí lee Behance:
// una pestaña suya (el «vigía», que pone en marcha la tarea de las :23) deja las
// fichas nuevas en un buzón de Google Apps Script de su cuenta, y el bot las recoge
// aquí y sigue igual (encaje, filtros, carta con la API, cola y Telegram). El buzón
// solo guarda lo que manda el navegador; leerlo da fichas públicas de ofertas. Para
// escribir hace falta un token que solo tienen el buzón y la tarea.
// La dirección del buzón se lee de config.json en la rama «cola» (campo
// «buzonBehance»; se relee cada 15 min), o de la variable BEHANCE_BUZON_URL. Así se
// activa o se cambia sin reiniciar la vigilancia.
const CONFIG_ARCHIVO = 'config.json';
const CONFIG_CADA_MS = 15 * 60000;
const buzonUrl = (state) => process.env.BEHANCE_BUZON_URL || (state && state.config && state.config.buzonBehance) || '';
async function leerConfig(state) {
  if (state.configTs && Date.now() - state.configTs < CONFIG_CADA_MS) return;
  state.configTs = Date.now();
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) return;
  try {
    const r = await ghApi(`/contents/${CONFIG_ARCHIVO}?ref=${COLA_RAMA}`);
    if (r.status === 200) state.config = JSON.parse(Buffer.from(r.json.content, 'base64').toString('utf8'));
    else if (r.status === 404) state.config = {};
  } catch (e) { console.log(`  config.json: ${e.message}`); }
}
const BUZON_EDAD_MAX_MS = 72 * 3600000;       // fichas publicadas hace más de 3 días: sin aviso
// v3.6: cuánto se recuerda una oferta sin descripción a la espera de su ficha.
const SIN_FICHA_MAX_MS = 3 * 86400000;
const BUZON_LATIDO_OK_MS = 20 * 60000;        // el vigía late cada 3 min; 20 min sin latido = parado
const BEHANCE_SIN_DATOS_AVISO_MS = 60 * 60000; // aviso por Telegram si Behance lleva 1 h sin datos
// SONDA DE IDs (vía principal desde 31/10/2026). Las fichas de oferta SÍ se leen
// directamente desde el runner, sin proxies. Los IDs de Behance son impares y
// crecientes (freelance ~561 000, empleo ~370 000); un ID que no existe (o que es
// un borrador) responde con una redirección. Cada pasada prueba los IDs justo por
// delante del último visto, un trozo de una ventana más lejana (por si se han
// consumido muchos IDs en borradores) y unos pocos huecos por detrás (borradores
// que se publican más tarde).
const SONDA_TIPOS = [
  { clave: 'freelance', ruta: 'freelance', suelo: 561603, rango: (id) => id >= 450000 },
  { clave: 'empleo', ruta: 'fulltime', suelo: 370207, rango: (id) => id < 450000 },
];
const SONDA_CERCA = 8;             // IDs impares por delante del máximo, en cada pasada
const SONDA_LEJOS = 10;            // IDs por pasada de la ventana lejana (rota)
const SONDA_VENTANA_LEJOS = 150;   // la ventana lejana llega a máximo + 2·(8+150) ≈ +316
const SONDA_HUECOS = 4;            // IDs por pasada re-comprobados por debajo del máximo (rota)
const SONDA_VENTANA_HUECOS = 60;   // hasta máximo − 120
const SONDA_CONCURRENCIA = 4;
const SONDA_ESTRENO_MAX = 160;     // en el estreno, cuántos IDs se recorren como mucho para encontrar el frente
const ESTRENO_AVISAR_HORAS = 2;    // en el estreno solo se avisan las publicadas en las últimas 2 h
// Las búsquedas antiguas ya no se usan (orden «recomendado» y muy lentas por proxy).
const SEARCHES = [];
const OTRAS_FUENTES_CADA = 5;      // We Work Remotely y Remote OK: cada 5 pasadas (cambian poco)
// Webs de empleo remoto mundial (v3.1). Cada una tiene su ritmo según sus normas:
// Remotive pide como mucho 4 consultas al día (y bloquea más de 2 por minuto);
// Jobicy, no más de una por hora; Himalayas refresca sus datos ~1 vez al día.
const REMOTIVE_CADA_MS = 6 * 60 * 60 * 1000;
const JOBICY_CADA_MS = 60 * 60 * 1000;
const HIMALAYAS_CADA_MS = 2 * 60 * 60 * 1000;
const HIMALAYAS_BUSQUEDAS_POR_CONSULTA = 5; // 22 palabras → vuelta completa en ~9 h
const HIMALAYAS_PALABRAS = ['video editor', 'ai agent', 'motion designer', 'ai automation', 'graphic designer', 'n8n', 'content creator', 'agentic', 'ugc', 'chatbot', 'web designer', 'ai implementation', 'spanish', 'workflow automation', 'generative ai', 'ai consultant', 'amazon', 'zapier', 'social media', 'amazon seller', 'ai video', 'conversational ai'];
const FALLO_REINTENTO_MS = 30 * 60 * 1000; // si una de estas webs falla, se reintenta a los 30 min
const MUNDO_EDAD_MAX_MS = 4 * 24 * 60 * 60 * 1000; // más antigua que esto (Remotive va con 24 h de retraso) → sin aviso
const MUNDO_AVISOS_MAX_POR_FUENTE = 8;   // tope de mensajes por web y pasada (el resto va solo a mundo.json)

const INCLUDE = ['brand', 'logo', 'graphic', 'design', 'social', 'motion', 'video', 'content', 'instagram', 'tiktok', 'youtube', 'identity', 'visual', 'creative', 'ai', 'marketing', 'advertising', 'advertisement', 'commercial', 'commercials', 'ads', 'ugc', 'amazon', 'promo', 'promotional', 'ecommerce', 'e-commerce', 'reel', 'reels', 'product', 'web', 'website', 'landing', 'animation', 'editor', '3d', 'automation', 'agent', 'agents', 'diseño', 'vídeo', 'video', 'contenido', 'publicidad', 'anuncio', 'anuncios', 'marca', 'redes'];
const EXCLUDE = ['software engineer', 'backend', 'frontend developer', 'fullstack', 'drafter', 'accountant', 'adult content', 'adult', 'nsfw', 'onlyfans', 'porn', 'escort', 'webcam', 'sexual', 'contenido para adultos'];
// Títulos que en realidad son el muro de aviso de Behance, no la oferta real.
const GATE_TITLES = /^(adult content|content warning|mature content|sensitive content|contenido para adultos)$/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36';
const STATE_FILE = path.join(__dirname, 'estado', 'seen.json');
const MAX_SEEN = 6000;           // más fuentes → más IDs; las que se vuelven a ver se «refrescan»
// Si NINGUNA fuente devuelve datos durante este tiempo, avisa por Telegram (una vez).
const BLIND_ALERT_MS = 30 * 60 * 1000; // 30 min (antes 1 h: con pasadas de 1 min se nota antes)
// Pausa progresiva de una fuente caída, para que no ralentice a las que funcionan.
const BACKOFF_TRAS = 3;                 // fallos seguidos antes de empezar a pausarla
const BACKOFF_BASE_MS = 2 * 60 * 1000;  // primera pausa: 2 min (se dobla cada fallo)
const BACKOFF_MAX_MS = 30 * 60 * 1000;  // tope: 30 min
// Revisión automática con Claude. Vía principal: la cola (rama «cola», ofertas.json),
// que la tarea «Respuesta a ofertas del bot Behance» lee cada hora. Vía opcional al
// instante: si existe CLAUDE_ROUTINE_TOKEN, se lanza la tarea por cada oferta.
const ROUTINE_SOURCES = ['behance'];    // de qué fuentes se encarga Claude
const ROUTINE_MAX_POR_HORA = 20;        // la API admite 30 por hora y tarea; dejamos margen
const ROUTINE_DESC_MAX = 6000;
const COLA_RAMA = 'cola';
const COLA_ARCHIVO = 'ofertas.json';
const ESTADO_ARCHIVO = 'estado.json';   // salud del vigilante (lo mira la tarea de Claude)
const ESTADO_CADA_MS = 30 * 60 * 1000;
const COLA_MAX = 100;
const COLA_DESC_MAX = 1500;
const NIVELES_A_COLA = ['alto', 'medio']; // las de encaje bajo o nulo no gastan revisión
const MUNDO_ARCHIVO = 'mundo.json';     // ofertas que encajan de las webs que no son Behance
const MUNDO_DESC_MAX = 800;             // extracto corto (el enlace lleva a la oferta original)

// ───────────────────── Encaje con los servicios de Leo ─────────────────────
// Lo que Leo hace de verdad (LeoVisual.nl): vídeo y anuncios con IA, contenido de
// producto y Amazon (listings, A+), webs (también 3D de scroll), motion, diseño
// para redes y anuncios estáticos, y sistemas de agentes de IA / automatización.
const ENCAJE_ALTO = [
  /\bai[- ]?(generated )?video|v[ií]deo(s)? (con|de) ia|generative video|text[- ]to[- ]video|ai film|filmmak|cinematic|cine con ia/i,
  /video ad|ad creative|ads? creative|commercial|spot publicitario|anuncio|publicidad en v[ií]deo|\bugc\b|creatives? for (meta|tiktok|facebook)/i,
  /motion (graphic|design)|motion designer|after effects|animated (ad|video)|animaci[oó]n/i,
  /video edit|editor de v[ií]deo|edici[oó]n de v[ií]deo|short[- ]form|\breels?\b|tiktok video|youtube shorts|shorts editor/i,
  /amazon|\ba\+ ?content|a plus content|listing (images|design)|product (images|photos|video|render|visuals)|cgi|3d product|ecommerce visuals/i,
  /\bkling\b|\brunway\b|midjourney|\bveo\b|\bsora\b|higgsfield|seedance|stable diffusion|ai artist|ai image|ai visual|generative ai|ia generativa|nano banana/i,
  /landing page|web ?design|website|p[aá]gina web|webflow|framer|three\.?js|3d (web|website)|scroll/i,
  /ai automation|automatizaci[oó]n|ai agents?|agentes? de ia|\bn8n\b|make\.com|zapier|chatbot|whatsapp bot|telegram bot|no[- ]?code|low[- ]?code/i,
  /agentic|ai[- ]agent|automation (specialist|expert|consultant|engineer|developer|builder)|workflow automation|business automation|process automation|ai (implementation|integration|solutions?|consultant|specialist|operations|workflows?)|conversational ai|voice ai|ai assistant|\bllm\b|prompt engineer|amazon (seller|automation|ppc|agency)|seller central/i,
];
const ENCAJE_MEDIO = [
  /graphic design|dise[ñn]o gr[aá]fico|social media|redes sociales|static ad|banner|thumbnail|miniatura|youtube|presentation|pitch deck|infograph|content creator|creador de contenido/i,
  /branding|brand identity|identidad visual|\blogo\b|packaging|photo ?edit|retouch|retoque|\b3d\b|visual design|storytelling|creative designer|dise[ñn]ador(a)? creativ/i,
  /\bai\b|\bia\b|artificial intelligence|inteligencia artificial/i,
  /\bspanish\b|espa[ñn]ol|bilingual|biling[üu]e|hispan|\blatam\b/i,
];
const NO_ENCAJA = [
  { re: /jewel(le)?ry|joyer[ií]a|tattoo|tatuaje/i, motivo: 'joyería o tatuaje' },
  { re: /architect|arquitect|interior design|interiorismo|furniture|mobiliario|autocad|draftsman|drafter|drafting|site plan|floor plan|\bcad\b/i, motivo: 'arquitectura, interiores o CAD' },
  { re: /fashion design|dise[ñn]o de moda|garment|pattern mak|embroider|bordado|textile design/i, motivo: 'moda o textil' },
  { re: /voice ?over|voice actor|locutor|singer|cantante|translator|traductor|accountant|contable|sales rep|cold call/i, motivo: 'voz, traducción, ventas o contabilidad' },
  { re: /backend|full ?stack|devops|game developer|unity developer|unreal developer|ios developer|android developer|software engineer|data scientist|\b(machine learning|ml|data|software|platform|reliability|security|cloud|ai|llm|backend|frontend|qa|test|solutions?)\s+engineer\b/i, motivo: 'programación' },
  { re: /on[- ]?site|in[- ]person|presencial|must be (based|located) in|relocat/i, motivo: 'presencial o exige vivir en otro sitio' },
  { re: /adult|nsfw|onlyfans|porn|escort|sexual|contenido para adultos/i, motivo: 'contenido para adultos' },
];
// Solo para las webs mundiales (se mira el TÍTULO): puestos que no son de Leo y
// trabajos de idiomas que no habla (p. ej. «AI Trainer - Danish»).
const NO_ENCAJA_TITULO = [
  { re: /account (manager|executive)|\bsales\b|business development|\bbdr\b|\bsdr\b|customer (support|success|service)|support (specialist|agent|engineer)|recruit|talent acquisition|\bhr\b|people partner|payroll|bookkeep|accountant|finance|legal|lawyer|paralegal|\bdean\b|teacher|tutor|nurse|therap|physician|medical|clinical|pharmac/i, motivo: 'puesto que no es de tus servicios' },
  { re: /back[- ]?end|front[- ]?end|full[- ]?stack|developer|programmer|(?<!prompt )\bengineer(ing)?\b|\bsre\b|data (scientist|analyst|engineer)|devops/i, motivo: 'programación o ingeniería' },
  { re: /\b(danish|czech|croatian|german|french|italian|polish|dutch|swedish|norwegian|finnish|portuguese|turkish|greek|hungarian|romanian|japanese|korean|chinese|mandarin|cantonese|arabic|hindi|urdu|bengali|russian|ukrainian|hebrew|vietnamese|thai|indonesian|malay|tagalog|slovak|slovenian|serbian|bulgarian|lithuanian|latvian|estonian|catalan|basque)\b/i, motivo: 'idioma que no hablas' },
];
// Puestos de agentes y automatización con IA: aunque digan «engineer» o «developer»,
// no se descartan por el título (Leo hace agentes de IA, 11/11/2026); decide la API.
// Sí se descartan si además son back-end, front-end, full-stack, DevOps o datos.
const AGENTES_TITULO = /ai[- ]?agents?|agentic|automation|automatizaci|\bn8n\b|make\.com|zapier|chatbot|conversational ai|ai (implementation|integration|solutions?)|prompt/i;
const PROGRAMACION_PURA = /back[- ]?end|front[- ]?end|full[- ]?stack|devops|\bsre\b|data (scientist|analyst|engineer)|\b(ios|android|mobile|embedded|firmware|platform|infrastructure) /i;
// Puestos de Amazon (gestión de cuentas de vendedores, PPC, marketplace): Leo
// hace agentes de IA para vendedores de Amazon; no se descartan
// por decir «account manager» (sí si son de ventas, captación o atención al cliente).
const AMAZON_TITULO = /\bamazon\b/i;
const NO_AMAZON = /\bsales\b|recruit|customer (support|service|success)|\b(aws|connect)\b|developer|engineer/i;
const SENIOR = /\b(head of|director|principal|vp\b|chief)|\b(8|9|10|12|15)\+? (years|años)/i;

// ───────────── Ubicación (webs de empleo remoto mundial, v3.1) ─────────────
// Leo es ciudadano de la UE y vive en Países Bajos. Vale: todo el mundo, Europa,
// EMEA, UE, Países Bajos, España, LATAM (contratista). Otro país de la UE/EEE solo
// → dudosa (puede exigir vivir allí). Solo países o regiones fuera de la UE → no.
const UBI_OK = /^(worldwide|anywhere|global|globally|world ?wide|remote|fully remote|100% remote|international|europe|european union|eu|eea|emea|europe, middle east (and|&) africa|netherlands|the netherlands|holland|nl|spain|españa|es|latam|latin america|south america|cet|cest|gmt|utc|utc\+?[0-3])$/;
const UBI_UE = /^(austria|belgium|bulgaria|croatia|cyprus|czechia|czech republic|denmark|estonia|finland|france|germany|greece|hungary|ireland|italy|latvia|lithuania|luxembourg|malta|poland|portugal|romania|slovakia|slovenia|sweden|norway|iceland|liechtenstein|switzerland|americas|europe only|eu only|dach|nordics|benelux|cee)$/;
const UBI_NO = /^(usa|us|u\.s\.|u\.s\.a\.|united states|united states of america|america|north america|canada|uk|u\.k\.|united kingdom|england|great britain|britain|scotland|wales|australia|new zealand|anz|india|philippines|pakistan|bangladesh|nigeria|kenya|south africa|egypt|israel|turkey|uae|united arab emirates|saudi arabia|qatar|singapore|japan|china|hong kong|taiwan|south korea|korea|vietnam|thailand|indonesia|malaysia|apac|asia|asia pacific|africa|middle east|mena|brazil|brasil|mexico|méxico|argentina|colombia|chile|peru|perú|uruguay|venezuela|ecuador|costa rica|guatemala|puerto rico|ukraine|russia|serbia|georgia|armenia)$/;
function ubicacionPermitida(ubicacion) {
  const lista = (Array.isArray(ubicacion) ? ubicacion : [ubicacion])
    .flatMap((u) => String(u && typeof u === 'object' ? (u.name || u.label || '') : (u || '')).split(/,|;|\/|\||\bor\b|\band\b|\+(?!\d)/i))
    .map((t) => t.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/\b(only|based|residents?|citizens?|timezones?|time zones?|hours?|preferred|candidates?|remote in|within|from)\b/g, ' ').replace(/[^\p{L}\p{N}.+& ]/gu, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lista.length) return { ok: true };
  if (lista.some((t) => UBI_OK.test(t))) return { ok: true };
  const ue = lista.find((t) => UBI_UE.test(t));
  const desconocida = lista.find((t) => !UBI_UE.test(t) && !UBI_NO.test(t));
  if (desconocida) return { ok: true, dudosa: ue ? `pide ${ue}` : null };   // no se descarta lo que no se reconoce
  if (ue) return { ok: true, dudosa: `pide ${ue}` };
  return { ok: false, motivo: `solo ${lista.slice(0, 3).join(', ')}` };
}

function encaje(job) {
  // En las webs mundiales las descripciones son largas y genéricas («website»,
  // «commercial»…): el encaje se decide por el título y las categorías (textoEncaje).
  const texto = job.textoEncaje != null ? job.textoEncaje : `${job.title} ${job.description || ''} ${(job.categorias || []).join(' ')}`;
  const agentes = AGENTES_TITULO.test(job.title || '') && !PROGRAMACION_PURA.test(job.title || '');
  const amazon = AMAZON_TITULO.test(job.title || '') && !NO_AMAZON.test(job.title || '');
  const no = NO_ENCAJA.find((n) => n.re.test(texto)) || (job.textoEncaje != null && NO_ENCAJA_TITULO.find((n) => n.re.test(job.title)
    && !(agentes && n.motivo === 'programación o ingeniería')
    && !(amazon && n.motivo === 'puesto que no es de tus servicios')));
  const altos = ENCAJE_ALTO.filter((re) => re.test(texto)).length;
  const medios = ENCAJE_MEDIO.filter((re) => re.test(texto)).length;
  const motivos = [];
  let nivel = altos ? 'alto' : medios ? 'medio' : 'bajo';
  // «Presencial» solo descarta si lo dice el título o si la oferta no es remota:
  // en la descripción puede salir en frases como «no on-site work needed».
  const esPresencial = no && no.motivo.startsWith('presencial');
  if (no && (!esPresencial || no.re.test(job.title) || !job.remoto)) {
    return { nivel: 'no', motivos: [no.motivo] };
  }
  if (job.remoto === false) { nivel = 'no'; motivos.push(`presencial${job.ubicacion ? ' en ' + job.ubicacion : ''}`); }
  if (nivel !== 'no' && SENIOR.test(texto) && nivel === 'alto') { nivel = 'medio'; motivos.push('perfil senior'); }
  if (job.presupuestoMaxUSD != null && job.presupuestoMaxUSD > 0 && job.presupuestoMaxUSD <= 100 && job.tipoBase === 'FREELANCE') {
    nivel = 'no'; motivos.push('presupuesto de 100 USD o menos');
  }
  if (job.moneda === 'INR') { nivel = 'no'; motivos.push('pago en rupias'); }
  if (job.filtrarUbicacion && nivel !== 'no') {
    const u = ubicacionPermitida(job.ubicacion);
    if (!u.ok) { nivel = 'no'; motivos.push(u.motivo); }
    else if (u.dudosa) { if (nivel === 'alto') nivel = 'medio'; motivos.push(u.dudosa); }
  }
  return { nivel, motivos, altos, medios };
}

// ───────────── Filtros previos a la carta (v3.3, 16/11/2026) ─────────────
// Tras el análisis de los 40 rechazos de Behance (Drive › 02_Empleo ›
// «2026-11-16_Analisis_propuestas_rechazadas_Behance»): antes de llamar a la API
// se descartan, sin gastar nada, las ofertas trampa, las que exigen vivir fuera
// de la UE o recibir producto físico, y las que no quieren IA. La oferta queda en
// la cola con carta.decision = 'descartar' y carta.filtro = tipo, para que la
// tarea de envío la apunte como DESCARTADA. Las trampas no se avisan por Telegram.

// Trampas: frases que salen en el título, la empresa o el contacto de las ofertas
// falsas de Behance («Follow the link to accept offer», «Accept order here»…).
const TRAMPA_FRASES = /follow the link|accept (the |this |your |an? )?(offer|order)\b|order notify\b|hi dear|verification (link|process|code|required|needed)|complete (the )?verification|confirm (the )?transaction|details about the (order|offer)|(at|via|through|on) the link below/i;
// …o que son, enteros, una sola palabra de cebo («Info», «Verification», «New offer»).
const TRAMPA_CAMPO = /^(info|information|verification|verify|new offer|offer|new order|order|notification|order notify|hi|hello|hi dear|dear)[\s!.:]*$/i;
// En la descripción: un enlace externo para aceptar, verificar o confirmar.
const URL_EXTERNA = '(?:https?:\\/\\/|www\\.|bit\\.ly\\/|t\\.me\\/|wa\\.me\\/|tinyurl\\.com\\/|forms\\.gle\\/)\\S+';
const VERBO_TRAMPA = '(?:accept (?:the |this |our |my |your )?(?:offer|order|job|project|invitation|invite|contract|payment)|verif(?:y|ication)|claim (?:the |your )?(?:offer|order|job|payment|reward)|confirm (?:the |your )?(?:transaction|order|offer|payment|identity|account))';
const TRAMPA_ENLACE = new RegExp(`${URL_EXTERNA}[\\s\\S]{0,150}?\\b${VERBO_TRAMPA}|\\b${VERBO_TRAMPA}[\\s\\S]{0,150}?${URL_EXTERNA}`, 'i');
const TRAMPA_DESCRIPCION = /follow the link to (accept|verify|confirm)|accept (the |this |your )?(offer|order) (here|via|at|on|through|using|by)\b|complete (the )?verification|confirm (the )?transaction|verify your (account|identity|profile)/i;
// Plantilla de la campaña falsa «new home goods brand» (13 de las 100 ofertas de la
// cola del 16/11/2026 la llevaban, aunque la empresa cambiara de nombre).
const TRAMPA_PLANTILLA = /take on an individual task based on (your|their) special(ty|ity|i[sz]ation)|contribute to a specific area based on your expertise/i;

// Ubicación: residencia obligatoria en un país fuera de la UE. Suiza, Noruega e
// Islandia no se filtran aquí (libre circulación): decide la API. Solo casos
// claros; lo dudoso lo sigue decidiendo la API (que también descarta por ubicación).
// «US», «USA», «UK» se convierten antes en «united states» / «united kingdom»
// distinguiendo mayúsculas (así «contact us» no cuenta).
const FUERA_UE = '(?:united states(?: of america)?|america|canada|united kingdom|england|scotland|wales|great britain|britain|australia|new zealand|india|pakistan|bangladesh|sri lanka|nepal|philippines|indonesia|malaysia|singapore|vietnam|thailand|china|hong kong|taiwan|japan|south korea|korea|nigeria|kenya|ghana|south africa|egypt|morocco|israel|turkey|türkiye|uae|united arab emirates|dubai|abu dhabi|saudi arabia|ksa|qatar|kuwait|bahrain|oman|brazil|brasil|mexico|méxico|argentina|colombia|chile|peru|perú|venezuela|ecuador|ukraine|russia|serbia|georgia|armenia|gujarat|surat|ahmedabad|mumbai|delhi|bangalore|bengaluru|hyderabad|chennai|kolkata|pune|karachi|lahore|dhaka|manila|lagos|nairobi|cairo|riyadh|toronto|vancouver|london|new york|nyc|los angeles|california|texas|florida|sydney|melbourne)';
const FUERA_UE_ES = '(?:estados unidos|ee\\.? ?uu\\.?|canad[aá]|reino unido|inglaterra|australia|india|pakist[aá]n|filipinas|china|jap[oó]n|brasil|m[eé]xico|argentina|colombia|chile|per[uú]|venezuela|ecuador|uruguay|paraguay|bolivia|guatemala|costa rica|panam[aá]|rep[uú]blica dominicana|cuba|puerto rico|marruecos|emiratos|dub[aá]i|turqu[ií]a|rusia|ucrania)';
const PERSONA = '(?:designers?|freelancers?|candidates?|editors?|creatives?|talent|applicants?|someone|somebody|persons?|people|videographers?|photographers?|artists?|professionals?|contractors?|individuals?|creators?|animators?|illustrators?|marketers?|developers?|team members?)';
// No cuenta cuando el cliente habla de sí mismo («I'm a US-based artist…»).
const NO_AUTO = "(?<!\\b(?:i'?m|i am|we'?re|we are|as)\\s+(?:an?\\s+)?(?:[\\w-]+\\s+){0,3})";
// «US-based candidates are preferred» es una preferencia, no una exigencia: no cuenta.
const NO_PREFERIDO = '(?!\\s+(?:are\\s+|is\\s+)?(?:preferred|a plus|a bonus|ideal|welcome|encouraged|desirable))';
const NO_ES_PERSONA = '(?![- ]?(?:company|companies|startup|brand|business|agency|team|firm|client|studio|organi[sz]ation|e-?commerce|retailer|shop|store|charity|non-?profit|restaurant|cafe|café|bakery|clinic|practice|school|church|band|artist|podcast|channel|label|manufacturer|supplier))';
const UBICACION_REQUISITO = [
  new RegExp(`\\b${FUERA_UE}[- ](?:only|residents?|citizens?)\\b`, 'i'),
  new RegExp(`${NO_AUTO}\\b${FUERA_UE}[- ]based ${NO_ES_PERSONA}(?:[\\w-]+ ){0,2}${PERSONA}\\b${NO_PREFERIDO}`, 'i'),
  new RegExp(`\\b(?:must|should|need to|needs to|have to|has to|required to|requirement:?)\\s+(?:be\\s+)?(?:physically\\s+)?(?:based|located|living|resident|residing|reside|live)\\s+(?:in|within)\\s+(?:the\\s+)?${FUERA_UE}\\b`, 'i'),
  new RegExp(`${NO_AUTO}\\b${PERSONA}\\s+(?:who\\s+(?:is|are|lives?)\\s+|that\\s+(?:is|are|lives?)\\s+|currently\\s+)?(?:based|located|living|residing|resident)\\s+in\\s+(?:the\\s+)?${FUERA_UE}\\b${NO_PREFERIDO}`, 'i'),
  new RegExp(`\\b(?:looking for|seeking|hiring|need|want)\\s+(?:an?\\s+)?(?:[\\w-]+\\s+){0,3}${PERSONA}\\s+(?:from|in)\\s+(?:the\\s+)?${FUERA_UE}\\b${NO_PREFERIDO}`, 'i'),
  new RegExp(`\\b(?:only|exclusively)\\s+(?:accept(?:ing)?|consider(?:ing)?|hir(?:e|ing)|work(?:ing)? with|open to)\\s+(?:[\\w-]+\\s+){0,3}(?:from|in|based in|located in)\\s+(?:the\\s+)?${FUERA_UE}\\b`, 'i'),
  new RegExp(`\\b(?:from|in)\\s+(?:the\\s+)?${FUERA_UE}\\s+only\\b`, 'i'),
  new RegExp(`\\b(?:que\\s+viva|que\\s+resida|residente|resida|ubicad[oa]|con\\s+base|radicad[oa]|que\\s+est[eé])\\s+en\\s+${FUERA_UE_ES}\\b`, 'i'),
  new RegExp(`\\b(?:solo|s[oó]lamente|[uú]nicamente)\\s+(?:para\\s+|de\\s+|en\\s+|desde\\s+)?(?:\\w+\\s+){0,2}(?:de|en|desde)?\\s*${FUERA_UE_ES}\\b`, 'i'),
];
const siglasUbicacion = (t) => t
  .replace(/\b(?:U\.S\.A\.|U\.S\.A|USA|U\.S\.|US)(?!\w)/g, 'united states')
  .replace(/\b(?:U\.K\.|UK)(?!\w)/g, 'united kingdom');
// Producto físico: hay que recibirlo, tenerlo en la mano o grabarse con él.
const NO_ES_FOTO = '(?!\\s*(?:photos?|images?|pictures?|shots?|info|information|details|files?|links?|descriptions?|specs?|catalog(?:ue)?|list|page|data|assets|renders?|mockups?|references?|of)\\b)';
const PRODUCTO_FISICO = [
  new RegExp(`\\b(?:ship|send|mail|courier)(?:ed|ing)?\\s+(?:it\\s+|them\\s+)?(?:to\\s+)?you\\b[^.]{0,60}?\\b(?:products?|samples?|goods|food|garments?|clothing|merch)\\b${NO_ES_FOTO}`, 'i'),
  /\b(?:products?|samples?|goods|kit)\s+(?:will\s+be\s+|would\s+be\s+|is\s+|are\s+|can\s+be\s+)?(?:shipped|sent|mailed|couriered)\s+to\s+(?:you|your)\b(?!\s*(?:e-?mail|inbox))/i,
  /\b(?:receive|have|hold|handle)\s+(?:the\s+|our\s+|a\s+)?(?:physical\s+)?(?:products?|samples?)\s+(?:in hand|on hand|physically|at (?:your|home))|\b(?:physical|real|actual)\s+(?:products?|samples?)\s+(?:in|on)\s+hand\b|\bproduct in hand\b/i,
  /\b(?:film|record|shoot|photograph)\w*\s+(?:yourself\s+)?(?:using|with|holding|unboxing|wearing|trying)\s+(?:the|our|my)\s+(?:products?|items?|samples?)\b/i,
  new RegExp(`\\b(?:te\\s+)?(?:enviamos|enviaremos|mandamos|mandaremos|recibir[áa]s?|recibes)\\s+(?:el|los|la|las|un|unos|una)?\\s*(?:productos?|muestras?|art[íi]culos?)\\b(?!\\s*(?:fotos?|im[áa]genes))`, 'i'),
];
// Sin IA: lo dicen expresamente («no AI», «without AI», «organic only»…).
const SIN_IA = [
  /(?<!\b(?:have|has|had|use|uses|using|with|currently|there (?:is|are))\s+)\bno\s+(?:ai\b|a\.i\.)(?![- ]?(?:experience|knowledge|skills?|background|expertise|required|needed|necessary|tools?|yet|currently|in place|at the moment|agents?|automation))/i,
  /\bwithout\s+(?:using\s+|the\s+use\s+of\s+|any\s+)?(?:ai\b|a\.i\.|artificial intelligence|generative ai)/i,
  /\b(?:not|never)\s+(?:be\s+)?(?:ai[- ]generated|generated (?:by|with) ai|made (?:by|with) ai|created (?:by|with) ai)\b/i,
  /\bno\s+(?:ai|generative ai)[- ](?:generated|images?|art|artwork|content|videos?|visuals?)\b/i,
  /\borganic\s+(?:content\s+|growth\s+|reach\s+|footage\s+|videos?\s+|visuals\s+)?only\b(?!\s+(?:ingredients|products?|cotton|food|materials?|produce|farming|skincare|brands?))/i,
  /\bonly\s+organic\s+(?:content|footage|videos?|visuals|posts|photos?|imagery)\b/i,
  /\bhand[- ]?drawn\s+only\b|\bonly\s+hand[- ]?drawn\b/i,
  /\b(?:do not|don'?t|please don'?t|please do not|must not|mustn'?t|cannot|can'?t|should not|shouldn'?t)\s+use\s+(?:any\s+)?(?:ai\b|a\.i\.|generative ai|artificial intelligence|midjourney|ai tools?)/i,
  /\bai[- ]free\b|\bhuman[- ]made only\b/i,
  /\bsin\s+(?:usar\s+|uso\s+de\s+)?(?:ia|inteligencia artificial)\b|\bnada\s+de\s+ia\b|\bno\s+(?:usar|utilizar|uses|utilices)\s+(?:la\s+)?(?:ia|inteligencia artificial)\b|\bsem\s+(?:ia|intelig[eê]ncia artificial)\b/i,
];

const recorte = (m) => (m ? m[0].replace(/\s+/g, ' ').trim().slice(0, 60) : '');

// Devuelve { tipo: 'trampa' | 'ubicacion' | 'sin-ia', motivo } o null si pasa.
function filtroPrevio(job) {
  const campos = [job.title, job.empresa, job.contacto].map((c) => String(c || '').trim()).filter(Boolean);
  const desc = String(job.description || '');
  for (const c of campos) {
    if (TRAMPA_CAMPO.test(c)) return { tipo: 'trampa', motivo: `oferta trampa: «${c.slice(0, 40)}»` };
    const m = c.match(TRAMPA_FRASES);
    if (m) return { tipo: 'trampa', motivo: `oferta trampa: «${recorte(m)}»` };
  }
  const t = desc.match(TRAMPA_DESCRIPCION) || desc.match(TRAMPA_ENLACE);
  if (t) return { tipo: 'trampa', motivo: `oferta trampa: enlace externo para aceptar o verificar («${recorte(t)}»)` };
  if (TRAMPA_PLANTILLA.test(desc)) return { tipo: 'trampa', motivo: 'oferta trampa: plantilla de la campaña falsa «new home goods brand»' };
  const texto = `${job.title || ''}\n${desc}`;
  for (const re of SIN_IA) {
    const m = texto.match(re);
    if (m) return { tipo: 'sin-ia', motivo: `no quieren IA: «${recorte(m)}»` };
  }
  const textoUbi = siglasUbicacion(texto);
  for (const re of UBICACION_REQUISITO) {
    const m = textoUbi.match(re);
    if (m) return { tipo: 'ubicacion', motivo: `ubicación: exige vivir fuera de la UE («${recorte(m)}»)` };
  }
  for (const re of PRODUCTO_FISICO) {
    const m = texto.match(re);
    if (m) return { tipo: 'ubicacion', motivo: `ubicación: hay que recibir producto físico («${recorte(m)}»)` };
  }
  return null;
}

// Carta de una oferta descartada por un filtro previo (mismo formato que la de la API).
function cartaDeFiltro(f) {
  return {
    decision: 'descartar', motivo: f.motivo, filtro: f.tipo, categoria: '', idioma: '', carga: '', texto: '',
    precioUSD: null, anticipoPct: null, plazo: '', pregunta: '', avisos: [],
    modelo: 'filtro previo (sin API)', tokens: null, costeUSD: 0, generada: new Date().toISOString(),
  };
}
const FILTRO_STAT = { trampa: 'filtroTrampa', ubicacion: 'filtroUbicacion', 'sin-ia': 'filtroSinIA' };

function idioma(texto) {
  const es = (texto.match(/\b(de|para|con|que|buscamos|necesito|necesitamos|dise[ñn]o|v[ií]deo|empresa|marca|nuestro|nuestra|proyecto)\b/gi) || []).length;
  const en = (texto.match(/\b(the|and|for|with|we|our|looking|need|design|project|brand|you)\b/gi) || []).length;
  return es > en ? 'es' : 'en';
}

// ───────────────────── Propuesta sugerida (honesta) ─────────────────────
// Solo hechos reales del portfolio de Leo. Nunca «exactamente lo que hago» ni
// años, premios o clientes inventados. La tarea de Claude escribe su propia carta;
// esta es la de respaldo para que Leo la copie si quiere.
const LINEAS_TEMA = [
  { re: /video|v[ií]deo|ugc|commercial|anuncio|\bads?\b|film|cinematic|reels?|short/i,
    en: 'I produce short AI-assisted video ads end to end (concept, generation, editing and sound), like the cinematic spec ads ORBE and SILENCIO in my portfolio.',
    es: 'Produzco anuncios en vídeo con IA de principio a fin (idea, generación, montaje y sonido), como los anuncios ORBE y SILENCIO de mi portfolio.' },
  { re: /amazon|a\+|listing|product|producto|ecommerce|e-commerce/i,
    en: 'I create Amazon listing images, A+ content and product videos, and I have done this for a home-goods brand that sells across Europe.',
    es: 'Hago imágenes de listing, contenido A+ y vídeos de producto para Amazon; lo he hecho para una marca de hogar que vende en toda Europa.' },
  { re: /web|landing|website|p[aá]gina|3d|scroll|framer|webflow/i,
    en: 'I build fast, animated websites and landing pages, including 3D scroll experiences (LUMEN, FORJA and MORVAIN in my portfolio).',
    es: 'Hago webs y landings rápidas y animadas, también experiencias 3D con scroll (LUMEN, FORJA y MORVAIN en mi portfolio).' },
  { re: /motion|animat|animaci/i,
    en: 'Motion graphics and short-form editing are part of my daily work.',
    es: 'El motion graphics y la edición de vídeo corto son parte de mi trabajo diario.' },
  { re: /automation|automatiz|agent|n8n|make\.com|zapier|chatbot|bot\b/i,
    en: 'I also design and set up AI agent systems and automations (WhatsApp/Telegram agents, daily reports, n8n/Make).',
    es: 'También diseño y monto sistemas de agentes de IA y automatizaciones (agentes de WhatsApp/Telegram, informes diarios, n8n/Make).' },
  { re: /graphic|gr[aá]fico|social|redes|static|banner|instagram|tiktok/i,
    en: 'I design static ads and social media creatives, combining classic design with AI image tools.',
    es: 'Diseño anuncios estáticos y piezas para redes, combinando diseño clásico con herramientas de imagen con IA.' },
];

function buildProposal(job, lang) {
  const texto = `${job.title} ${job.description || ''}`;
  const lineas = LINEAS_TEMA.filter((t) => t.re.test(texto)).slice(0, 2).map((t) => t[lang]);
  // Saluda por el nombre de pila solo si el contacto es una persona (no la empresa).
  const esPersona = job.contacto && job.contacto.trim() && job.contacto.trim() !== String(job.empresa || '').trim();
  const pila = esPersona ? job.contacto.trim().split(/\s+/)[0] : '';
  const saludo = pila ? pila.charAt(0).toUpperCase() + pila.slice(1) : '';
  if (lang === 'es') {
    return [
      `¡Hola${saludo ? ' ' + saludo : ''}! Soy Leo, de LeoVisual.nl, un estudio creativo con IA en Ámsterdam.`,
      `He leído tu oferta «${job.title}».`,
      ...lineas,
      'Portfolio: behance.net/leostudiocreative · leovisual.nl',
      'Si te encaja, te enseño 2–3 trabajos parecidos o hago una pequeña prueba. ¿Qué plazos tienes?',
      'Leo Gómez · LeoVisual.nl',
    ].join('\n');
  }
  return [
    `Hi${saludo ? ' ' + saludo : ''}! I'm Leo from LeoVisual.nl, a small AI-driven creative studio in Amsterdam.`,
    `I read your post "${job.title}".`,
    ...lineas,
    'Portfolio: behance.net/leostudiocreative · leovisual.nl',
    'If it helps, I can share 2–3 similar pieces or do a short paid test. What is your timeline?',
    'Leo Gómez · LeoVisual.nl',
  ].join('\n');
}

// Coincidencia por palabra completa: evita falsos positivos como 'ai' dentro de
// "email"/"available" o 'content' dentro de "Adult content".
function hasKeyword(text, keywords) {
  return keywords.some((k) => new RegExp(`(^|[^\\p{L}\\p{N}])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'iu').test(text));
}

function passesFilters(title, description) {
  const text = `${title} ${description || ''}`;
  if (hasKeyword(text, EXCLUDE)) return false;
  return hasKeyword(text, INCLUDE);
}

// ───────────────────────────── Red y proxies ─────────────────────────────
async function tryFetch(url, label, opts = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.timeout || 25000) });
    if (res.ok) {
      const body = await res.text();
      if (opts.validate ? opts.validate(body) : body.length > 100) return { ok: true, via: label, body, ms: Date.now() - t0 };
      return { ok: false, via: `${label} no válido (${body.length} B)`, ms: Date.now() - t0 };
    }
    return { ok: false, via: `${label} HTTP ${res.status}`, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, via: `${label} ${e.name === 'TimeoutError' ? 'tiempo agotado' : e.message}`, ms: Date.now() - t0 };
  }
}

// Prueba los intentos en orden hasta que uno valide. Si se le pasa `pref`, el que
// funcionó la última vez va primero (aprende qué proxy está vivo y no pierde tiempo).
async function fetchVia(url, attempts, pref) {
  const fails = [];
  const ordered = pref ? [...attempts].sort((a, b) => (b[1] === pref) - (a[1] === pref)) : attempts;
  for (const [u, label, opts] of ordered) {
    const r = await tryFetch(u, label, opts);
    if (r.ok) return { body: r.body, via: r.via, fails };
    fails.push(r.via);
  }
  return { body: '', via: 'ninguno', fails };
}

// ───────────────────────────── Fuente: Behance ─────────────────────────────
// Validación estricta: una página de error puede devolver HTTP 200 y bastante
// tamaño, así que exigimos que de verdad parezca Behance con ofertas.
function behanceValidate(html) {
  return html.includes('beconfig-store_state') || /\/joblist\/(freelance|fulltime|contract)\/\d+/.test(html);
}

// Behance bloquea la IP de los runners (403), así que todo depende de los proxies
// de lectura. Se prueban varios porque caen con frecuencia (sept-2026: jina 403 y
// allorigins 5xx a la vez → días ciego). Si quitas proxies, deja siempre más de uno.
function behanceIntentos(url) {
  const enc = encodeURIComponent(url);
  const v = { validate: behanceValidate };
  return [
    [`https://api.codetabs.com/v1/proxy/?quest=${enc}`, 'codetabs', v],
    [`https://corsproxy.io/?url=${enc}`, 'corsproxy', v],
    [`https://api.allorigins.win/raw?url=${enc}`, 'allorigins', v],
    [`https://r.jina.ai/${url}`, 'jina', v],
    [url, 'directo', v],
  ];
}

let ESTADO_RED = null; // referencia al estado para recordar el proxy preferido
async function fetchBehancePage(url) {
  const pref = ESTADO_RED && ESTADO_RED.proxyBehance;
  const intentos = behanceIntentos(url).map(([u, l, o]) => [u, l, { ...o, timeout: LISTAS_TIMEOUT_MS }]);
  const r = await fetchVia(url, intentos, pref);
  if (ESTADO_RED && r.body) ESTADO_RED.proxyBehance = r.via;
  return r;
}

// Fichas de oferta: directas primero (funcionan desde el runner), proxies de respaldo.
async function fetchFicha(url) {
  const directo = await tryFetch(url, 'directo', { validate: behanceValidate, timeout: 15000 });
  if (directo.ok) return { body: directo.body, via: 'directo', fails: [] };
  const r = await fetchVia(url, behanceIntentos(url).filter(([, l]) => l !== 'directo').map(([u, l, o]) => [u, l, { ...o, timeout: LISTAS_TIMEOUT_MS }]));
  r.fails.unshift(directo.via);
  return r;
}

// Estado JSON que Behance incrusta en cada página (script#beconfig-store_state).
function behanceEstado(html) {
  const m = html.match(/<script[^>]*id="beconfig-store_state"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

const centimos = (v) => (v == null ? null : Math.round(Number(v) / 100));
function formatoDinero(min, max, moneda, periodo) {
  if (min == null && max == null) return '';
  const f = (n) => Number(n).toLocaleString('es-ES');
  const rango = min != null && max != null && min !== max ? `${f(min)}–${f(max)}` : f(max != null ? max : min);
  const per = { HOURLY: '/h', MONTHLY: '/mes', ANNUAL: '/año', WEEKLY: '/semana', DAILY: '/día' }[periodo] || '';
  return `${rango} ${moneda || 'USD'}${per}`;
}

function nodoAOferta(n) {
  const tipoBase = String(n.jobType || '').toUpperCase();
  const ruta = tipoBase === 'FREELANCE' ? 'freelance' : tipoBase === 'CONTRACT' ? 'contract' : 'fulltime';
  const min = centimos(n.budgetMin);
  const max = centimos(n.budgetMax);
  const ubic = (n.location && (n.location.displayName || n.location)) || (n.locations || []).map((l) => l.displayName || l.city || l.country).filter(Boolean).join(', ');
  return {
    id: `behance:${n.id}`,
    sourceKey: 'behance',
    source: 'Behance',
    type: tipoBase || 'BEHANCE',
    tipoBase,
    title: n.title || `Oferta ${n.id}`,
    url: n.url || `https://www.behance.net/joblist/${ruta}/${n.id}/`,
    budget: formatoDinero(min, max, n.salaryCurrency, n.salaryTimeframe),
    presupuestoMaxUSD: n.salaryCurrency === 'USD' ? max : null,
    moneda: n.salaryCurrency || '',
    remoto: n.isRemote === true || n.remoteStatus === 'REMOTE' ? true : (n.isRemote === false && n.remoteStatus && n.remoteStatus !== 'REMOTE' ? false : null),
    ubicacion: typeof ubic === 'string' ? ubic : '',
    empresa: n.companyName || (n.company && n.company.name) || '',
    contacto: (n.hiringContact && n.hiringContact.displayName) || '',
    enrich: true,
  };
}

// Extrae las ofertas: primero del estado JSON (más datos); si no está, de los enlaces.
function extractBehanceJobs(html) {
  const jobs = new Map();
  const st = behanceEstado(html);
  const nodes = st && st.combinedJobListings && st.combinedJobListings.combinedJobListings && st.combinedJobListings.combinedJobListings.nodes;
  if (Array.isArray(nodes) && nodes.length) {
    for (const n of nodes) if (n && n.id) jobs.set(String(n.id), nodoAOferta(n));
    return jobs;
  }
  const re = /\/joblist\/(freelance|fulltime|contract)\/(\d+)\/([A-Za-z0-9()%-]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const [, type, id] = m;
    let slug = m[3];
    // Las listas que llegan como markdown (jina: «[Título](…/joblist/…/slug)») dejan
    // pegado el «)» del enlace: se quitan los «)» que no cierran ningún «(» del slug.
    while (slug.endsWith(')') && (slug.match(/\)/g) || []).length > (slug.match(/\(/g) || []).length) slug = slug.slice(0, -1);
    if (jobs.has(id)) continue;
    jobs.set(id, {
      id: `behance:${id}`, sourceKey: 'behance', source: 'Behance', type: type.toUpperCase(), tipoBase: type.toUpperCase(),
      title: decodeURIComponent(slug).replace(/-/g, ' '), url: `https://www.behance.net/joblist/${type}/${id}/${slug}`, enrich: true,
    });
  }
  return jobs;
}

const htmlATexto = (s) => String(s || '')
  .replace(/<\/(p|li|h\d|div)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

// Abre la ficha de la oferta (anónima) y completa descripción, solicitantes,
// ubicación, fecha de cierre… desde el estado JSON. Si no hay estado, usa el método
// antiguo por expresiones regulares.
// Completa una oferta con el estado JSON de su ficha. Devuelve false si la ficha
// no trae una oferta (borrador, cerrada o página distinta).
function aplicarFicha(job, st) {
  const jd = st && st.jobDetails;
  const full = jd && jd.job;
  const free = jd && jd.freelanceBriefPublicInfo;
  if (!full && !free) return false;
  const d = full || free;
  if (free && free.isClosed) job.cerrada = true;
  if (d.title && !GATE_TITLES.test(d.title)) job.title = d.title; else if (d.title) job.gated = true;
  if (d.url) job.url = d.url;
  const partes = [d.description, free && free.deliverables, free && free.candidateInfo, free && free.designStyle, free && free.additionalDetails]
    .filter((x) => x && x !== '####').map(htmlATexto);
  job.description = partes.join('\n').trim();
  const sol = full ? (full.publicApplicantCount ?? full.applicationsCount) : free.applicantCount;
  if (sol != null) job.solicitantes = sol;
  const cierre = full ? full.expiresOn : free.expirationDate;
  if (cierre) job.cierraEnDias = Math.max(0, Math.round((cierre * 1000 - Date.now()) / 86400000));
  // Fecha de publicación: el empleo trae postedOn; el freelance caduca a los 14 días.
  if (full && full.postedOn) job.publicadaTs = full.postedOn * 1000;
  else if (free && free.expirationDate) job.publicadaTs = (free.expirationDate - 14 * 86400) * 1000;
  if (full && full.locationDisplay && !job.ubicacion) job.ubicacion = full.locationDisplay;
  if (full && full.remoteStatus) job.remoto = full.remoteStatus === 'REMOTE' ? true : (full.remoteStatus === 'ONSITE' ? false : job.remoto);
  if (free && job.remoto == null) job.remoto = true;
  if (full && full.company && full.company.name && !job.empresa) job.empresa = full.company.name;
  if (free && free.company && !job.empresa) job.empresa = String(free.company).trim();
  const contacto = (full && full.creator && full.creator.displayName) || (free && free.hiringContact && free.hiringContact.displayName);
  if (contacto && !job.contacto) job.contacto = contacto;
  if (full && full.allowedApplyPlace) job.dondeSolicitar = full.allowedApplyPlace === 'BEHANCE' ? 'Behance' : 'web externa';
  if (full && full.jobType) { job.tipoBase = String(full.jobType).toUpperCase(); job.type = job.tipoBase; }
  if (free) { job.tipoBase = 'FREELANCE'; job.type = 'FREELANCE'; }
  const cats = [...((full && full.creativeFields) || []), ...((free && free.categories) || [])].map((c) => c && c.name).filter(Boolean);
  if (cats.length) job.categorias = cats;
  if (!job.budget && free && (free.budgetMin != null || free.budgetMax != null)) {
    job.budget = formatoDinero(centimos(free.budgetMin), centimos(free.budgetMax), free.currency);
    job.moneda = free.currency || '';
    if (free.currency === 'USD') job.presupuestoMaxUSD = centimos(free.budgetMax);
  }
  if (!job.budget && full && (full.salaryMin != null || full.salaryMax != null)) {
    job.budget = formatoDinero(full.salaryMin, full.salaryMax, full.salaryCurrency, full.salaryTimeframe);
    job.moneda = full.salaryCurrency || '';
  }
  return true;
}

// Abre la ficha de la oferta (directa) y la completa. Si no hay estado JSON, usa
// el método antiguo por expresiones regulares.
async function enrichBehance(job) {
  try {
    const { body: html } = await fetchFicha(job.url);
    if (!html) return job;
    if (aplicarFicha(job, behanceEstado(html))) return job;
    const t = html.match(/"title":"((?:[^"\\]|\\.){5,200}?)"/);
    if (t) {
      const title = unescapeJson(t[1]).trim();
      if (GATE_TITLES.test(title)) job.gated = true; else if (!job.title || /^Oferta \d+$/.test(job.title)) job.title = title;
    }
    const d = html.match(/"description":"((?:[^"\\]|\\.){60,})?"/);
    if (d && d[1] && !job.gated) job.description = htmlATexto(unescapeJson(d[1]));
  } catch (e) { /* seguimos con lo que tengamos */ }
  return job;
}

// ── Sonda de IDs ──
// Resultado de probar un ID: 'oferta' (con el job ya completado), 'no' (redirección
// o 404: no existe o es un borrador) o 'error' (bloqueo, 5xx, red).
async function probarId(tipo, id) {
  // Con un slug cualquiera («x»): sin slug, Behance redirige a la URL canónica y
  // se confundiría con un ID inexistente (que también redirige).
  const url = `https://www.behance.net/joblist/${tipo.ruta}/${id}/x`;
  try {
    const res = await fetch(url, { redirect: 'manual', headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(15000) });
    if (res.status >= 300 && res.status < 400) return { r: 'no' };
    if (res.status === 404 || res.status === 410) return { r: 'no' };
    if (res.status !== 200) return { r: 'error', via: `HTTP ${res.status}` };
    const html = await res.text();
    const job = { id: `behance:${id}`, sourceKey: 'behance', source: 'Behance', type: tipo.clave === 'freelance' ? 'FREELANCE' : 'FULLTIME', tipoBase: tipo.clave === 'freelance' ? 'FREELANCE' : 'FULLTIME', title: `Oferta ${id}`, url, enrich: false, porSonda: true };
    if (!aplicarFicha(job, behanceEstado(html))) return { r: 'no' };
    if (job.cerrada) return { r: 'no' };
    return { r: 'oferta', job };
  } catch (e) {
    return { r: 'error', via: e.name === 'TimeoutError' ? 'tiempo agotado' : e.message };
  }
}

async function enParalelo(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  const trabajadores = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  });
  await Promise.all(trabajadores);
  return out;
}

const impar = (n) => (n % 2 === 0 ? n + 1 : n);

// Una pasada de la sonda para todos los tipos. Devuelve { jobs, ok, errores, probados }.
async function sondaBehance(state) {
  state.sonda = state.sonda || {};
  const jobs = [];
  let ok = 0;
  let errores = 0;
  let probados = 0;
  const detalles = [];
  for (const tipo of SONDA_TIPOS) {
    let st = state.sonda[tipo.clave];
    const estreno = !st;
    if (!st) {
      // Punto de partida: el ID más alto ya visto de este tipo (o el suelo fijo).
      const vistos = [...state.seen].filter((x) => String(x).startsWith('behance:')).map((x) => Number(String(x).split(':')[1])).filter((n) => n && tipo.rango(n));
      st = state.sonda[tipo.clave] = { max: impar(Math.max(tipo.suelo, ...vistos)), lejos: 0, huecos: 0 };
    }
    const ids = new Set();
    const huecos = new Set();
    if (estreno) {
      // Estreno: recorre hacia delante hasta encontrar el frente (o el tope).
      for (let k = 1; k <= SONDA_ESTRENO_MAX; k++) ids.add(st.max + 2 * k);
    } else {
      for (let k = 1; k <= SONDA_CERCA; k++) ids.add(st.max + 2 * k);
      for (let k = 0; k < SONDA_LEJOS; k++) ids.add(st.max + 2 * (SONDA_CERCA + 1 + ((st.lejos + k) % SONDA_VENTANA_LEJOS)));
      st.lejos = (st.lejos + SONDA_LEJOS) % SONDA_VENTANA_LEJOS;
      for (let k = 0; k < SONDA_HUECOS; k++) {
        const id = st.max - 2 * (1 + ((st.huecos + k) % SONDA_VENTANA_HUECOS));
        if (!state.seen.has(`behance:${id}`)) { ids.add(id); huecos.add(id); }
      }
      st.huecos = (st.huecos + SONDA_HUECOS) % SONDA_VENTANA_HUECOS;
    }
    const lista = [...ids].filter((id) => id > 0);
    const res = await enParalelo(lista, SONDA_CONCURRENCIA, (id) => probarId(tipo, id));
    probados += lista.length;
    let encontrados = 0;
    res.forEach((x, k) => {
      if (x.r === 'error') { errores++; if (detalles.length < 3) detalles.push(`${tipo.ruta}/${lista[k]} ${x.via}`); return; }
      ok++;
      if (x.r === 'oferta') {
        encontrados++;
        if (estreno) x.job.estrenoSonda = true;
        if (huecos.has(lista[k])) x.job.porHueco = true;
        jobs.push(x.job);
        if (lista[k] > st.max) st.max = lista[k];
      }
    });
    console.log(`  Sonda ${tipo.clave}: ${lista.length} IDs probados, ${encontrados} oferta(s), máximo ${st.max}${estreno ? ' (estreno)' : ''}.`);
  }
  return { jobs, ok, errores, probados, detalles };
}

function unescapeJson(str) {
  try { return JSON.parse(`"${str}"`); } catch { return str; }
}

async function sourceBehance(state) {
  const all = new Map();
  const fails = [];
  const vias = [];
  // 1) Sonda de IDs (directa). Si Behance la bloquea entera (todo 403), se pausa
  //    sola (5 min doblando hasta 1 h) para no insistir cada minuto.
  let sonda = { jobs: [], ok: 0, errores: 0, probados: 0, detalles: [] };
  if ((state.sondaPausaHasta || 0) <= Date.now()) {
    sonda = await sondaBehance(state);
    if (sonda.probados && !sonda.ok) {
      state.sondaFallos = (state.sondaFallos || 0) + 1;
      const espera = Math.min(5 * 60000 * 2 ** (state.sondaFallos - 1), 60 * 60000);
      state.sondaPausaHasta = Date.now() + espera;
      fails.push(`sonda bloqueada, en pausa ${Math.round(espera / 60000)} min`);
    } else if (sonda.ok) { state.sondaFallos = 0; state.sondaPausaHasta = 0; }
  }
  for (const job of sonda.jobs) all.set(job.id, job);
  if (sonda.ok) vias.push(`sonda ${sonda.probados} IDs`);
  if (sonda.errores) fails.push(`sonda: ${sonda.errores} errores (${sonda.detalles.join('; ')})`);
  // 2) Listas «más recientes» por proxy: cada LISTAS_CADA pasadas, con su propia pausa.
  const tocaListas = (state.pasada || 0) % LISTAS_CADA === 1 || !state.migradoV3;
  if (tocaListas && (state.listasPausaHasta || 0) <= Date.now()) {
    const urls = [...BEHANCE_LISTAS];
    if ((state.pasada || 0) % BEHANCE_PAGINA2_CADA === 1 || !state.migradoV3) urls.push(...BEHANCE_LISTAS.map((u) => `${u}&page=2`));
    let algunaLista = false;
    for (const url of urls) {
      const r = await fetchBehancePage(url);
      if (r.fails.length) fails.push(...r.fails.map((f) => `lista: ${f}`));
      const found = [...extractBehanceJobs(r.body).values()];
      if (found.length) { algunaLista = true; vias.push(`lista vía ${r.via}`); }
      for (const job of found) {
        if (!all.has(job.id)) all.set(job.id, job);
        // Resincroniza la sonda con lo que digan las listas.
        const n = Number(String(job.id).split(':')[1]);
        const tipo = SONDA_TIPOS.find((t) => t.rango(n));
        if (tipo && state.sonda && state.sonda[tipo.clave] && n > state.sonda[tipo.clave].max) state.sonda[tipo.clave].max = n;
      }
      if (!found.length && !algunaLista) break; // si la primera falla, no insistir en esta pasada
    }
    if (algunaLista) { state.listasFallos = 0; state.listasPausaHasta = 0; }
    else {
      state.listasFallos = (state.listasFallos || 0) + 1;
      const espera = Math.min(5 * 60000 * 2 ** (state.listasFallos - 1), 60 * 60000);
      state.listasPausaHasta = Date.now() + espera;
      fails.push(`listas en pausa ${Math.round(espera / 60000)} min`);
    }
  }
  // 3) Buzón del navegador de Leo (v3.4): cada pasada.
  const buzon = await leerBuzon(state);
  if (buzon.ok) {
    vias.push(`buzón (${buzon.jobs.length} nuevas, latido ${state.buzonLatido ? Math.round((Date.now() - state.buzonLatido) / 60000) + ' min' : '—'})`);
    // v3.6: la ficha del buzón trae la descripción completa; si la misma oferta llegó
    // en esta pasada solo con el título de la lista, gana la del buzón.
    for (const job of buzon.jobs) {
      const previa = all.get(job.id);
      if (!previa || !String(previa.description || '').trim()) all.set(job.id, job);
    }
  } else if (buzonUrl(state)) fails.push(`buzón: ${buzon.motivo}`);
  // Salud de Behance: hay datos si la sonda o las listas responden, o si el vigía del
  // navegador ha latido hace poco. Si no los hay en 1 h, avisa UNA vez por Telegram.
  const latidoOk = state.buzonLatido && Date.now() - state.buzonLatido < BUZON_LATIDO_OK_MS;
  if (sonda.ok > 0 || all.size > 0 || latidoOk) state.behanceOkTs = Date.now();
  await saludBehance(state, latidoOk);
  return { jobs: [...all.values()], via: vias.join(' + ') || 'ninguno', fails, ok: sonda.ok > 0 || all.size > 0 || buzon.ok };
}

// Lee las fichas que el vigía del navegador dejó en el buzón desde la última vez.
async function leerBuzon(state) {
  await leerConfig(state);
  const url = buzonUrl(state);
  if (!url) return { ok: false, jobs: [], motivo: 'sin buzón configurado' };
  try {
    const res = await fetch(`${url}?desde=${state.buzonDesde || 0}`, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { ok: false, jobs: [], motivo: `HTTP ${res.status}` };
    const d = await res.json();
    if (!d || !d.ok) return { ok: false, jobs: [], motivo: 'respuesta no válida' };
    if (d.latido && d.latido.ts) state.buzonLatido = d.latido.ts;
    const jobs = [];
    for (const o of d.ofertas || []) {
      if (o.recibida > (state.buzonDesde || 0)) state.buzonDesde = o.recibida;
      const id = String(o.id || '').replace(/\D/g, '');
      if (!id) continue;
      const free = o.ruta === 'freelance';
      const job = {
        id: `behance:${id}`, sourceKey: 'behance', source: 'Behance', type: free ? 'FREELANCE' : 'FULLTIME', tipoBase: free ? 'FREELANCE' : 'FULLTIME',
        title: `Oferta ${id}`, url: `https://www.behance.net/joblist/${free ? 'freelance' : 'fulltime'}/${id}/x`, enrich: false, porBuzon: true,
      };
      if (!aplicarFicha(job, { jobDetails: o.jd || {} }) || job.cerrada) continue;
      if (job.publicadaTs && Date.now() - job.publicadaTs > BUZON_EDAD_MAX_MS) job.viejaBuzon = true;
      jobs.push(job);
    }
    return { ok: true, jobs };
  } catch (e) {
    return { ok: false, jobs: [], motivo: e.name === 'TimeoutError' ? 'tiempo agotado' : e.message };
  }
}

// Aviso por Telegram cuando Behance lleva 1 h sin datos (y de la vuelta). Antes solo
// había aviso si fallaban TODAS las fuentes: con Behance caída y las webs mundiales
// bien, el 17–19/11 nadie se enteró en 2 días.
async function saludBehance(state, latidoOk) {
  if (!state.behanceOkTs) state.behanceOkTs = Date.now();
  const sinDatos = Date.now() - state.behanceOkTs;
  const hora = (ts) => (ts ? new Date(ts).toLocaleString('es-ES', { timeZone: 'Europe/Amsterdam', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
  if (sinDatos >= BEHANCE_SIN_DATOS_AVISO_MS && !state.behanceAvisado) {
    const texto = buzonUrl(state)
      ? `⚠️ Behance: no entran ofertas desde ${hora(state.behanceOkTs)}.\n\nBehance bloquea a GitHub y el vigía de tu navegador no manda nada (último latido: ${hora(state.buzonLatido)}). ¿Ordenador apagado o app de Claude cerrada? La tarea de las :23 lo vuelve a poner en marcha cuando el ordenador esté encendido.`
      : `⚠️ Behance: no entran ofertas desde ${hora(state.behanceOkTs)} (Behance bloquea a GitHub). Las webs mundiales siguen funcionando.`;
    const ok = await sendTelegram(texto);
    state.behanceAvisado = true;
    console.log(`  Aviso de Behance sin datos ${ok ? 'enviado' : 'NO enviado'}.`);
  } else if (sinDatos < BEHANCE_SIN_DATOS_AVISO_MS && state.behanceAvisado) {
    await sendTelegram(`✅ Behance vuelve a entrar${latidoOk ? ' (por el vigía de tu navegador)' : ''}. Se reanudan los avisos.`);
    state.behanceAvisado = false;
  }
}

// ──────────────────── Fuente: We Work Remotely (RSS) ────────────────────
function stripCdata(s) { return (s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim(); }
function decodeEntities(s) {
  return (s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}
function rssTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeEntities(stripCdata(m[1])) : '';
}

async function sourceWeWorkRemotely() {
  const url = 'https://weworkremotely.com/categories/remote-design-jobs.rss';
  const validate = (b) => b.includes('<item>') || b.includes('<item ');
  const { body, via, fails } = await fetchVia(url, [
    [url, 'directo', { validate }],
    [`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`, 'allorigins', { validate }],
    [`https://api.codetabs.com/v1/proxy/?quest=${encodeURIComponent(url)}`, 'codetabs', { validate }],
  ]);
  const jobs = [];
  const items = body.match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const item of items) {
    const link = rssTag(item, 'link') || rssTag(item, 'guid');
    if (!link) continue;
    const slug = (link.split('/').filter(Boolean).pop() || link).slice(0, 120);
    const rawTitle = rssTag(item, 'title');                 // formato: "Empresa: Puesto"
    const title = rawTitle.replace(/\s*:\s*/, ' — ');
    const category = rssTag(item, 'category');
    const region = rssTag(item, 'region');
    const description = rssTag(item, 'description').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    jobs.push({
      id: `wwr:${slug}`, sourceKey: 'wwr', source: 'We Work Remotely', type: (category || 'REMOTE').toUpperCase(),
      title: title || slug.replace(/-/g, ' '), url: link, description, ubicacion: region, remoto: true,
      textoEncaje: `${title} ${category}`, filtrarUbicacion: true,
    });
  }
  return { jobs, via, fails };
}

// ─────────────────────── Fuente: Remote OK (API JSON) ───────────────────────
async function sourceRemoteOK() {
  const url = 'https://remoteok.com/api';
  const validate = (b) => b.trim().startsWith('[');
  const { body, via, fails } = await fetchVia(url, [
    [url, 'directo', { validate }],
    [`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`, 'allorigins', { validate }],
  ]);
  const jobs = [];
  let data = [];
  try { data = JSON.parse(body); } catch { return { jobs, via: `${via} (json inválido)`, fails }; }
  for (const it of data) {
    if (!it || !it.id || !it.position) continue;            // el primer elemento es un aviso legal
    const description = String(it.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    let budget = '';
    if (it.salary_min && it.salary_max) {
      budget = `${Number(it.salary_min).toLocaleString('es-ES')}–${Number(it.salary_max).toLocaleString('es-ES')} USD/año`;
    }
    jobs.push({
      id: `rok:${it.id}`, sourceKey: 'remoteok', source: 'Remote OK', type: 'REMOTE',
      title: it.company ? `${it.company} — ${it.position}` : it.position,
      url: it.url || `https://remoteok.com/remote-jobs/${it.id}`,
      description: `${(it.tags || []).join(' ')} ${description}`.trim(), budget, ubicacion: it.location || '', remoto: true,
      empresa: it.company || '', textoEncaje: it.position, filtrarUbicacion: true,
    });
  }
  return { jobs, via, fails };
}


// ───────────── Webs de empleo remoto mundial (v3.1): Remotive, Jobicy, Himalayas ─────────────
// APIs públicas sin clave. Normas: enlazar a la oferta original y citar la web
// (el aviso lleva el nombre de la fuente y su enlace), y no consultar más de la
// cuenta (ver *_CADA_MS). Si la petición directa falla, se prueba un proxy.
const PERIODO = { year: 'ANNUAL', yearly: 'ANNUAL', annual: 'ANNUAL', annually: 'ANNUAL', month: 'MONTHLY', monthly: 'MONTHLY', hour: 'HOURLY', hourly: 'HOURLY', week: 'WEEKLY', weekly: 'WEEKLY', day: 'DAILY', daily: 'DAILY' };
const jsonValido = (b) => { const t = b.trim(); return t.startsWith('{') || t.startsWith('['); };
async function fetchJson(url, timeout = 30000) {
  const opts = { validate: jsonValido, timeout, headers: { Accept: 'application/json' } };
  const { body, via, fails } = await fetchVia(url, [
    [url, 'directo', opts],
    [`https://api.codetabs.com/v1/proxy/?quest=${encodeURIComponent(url)}`, 'codetabs', opts],
    [`https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`, 'allorigins', opts],
  ]);
  let data = null;
  try { data = body ? JSON.parse(body) : null; } catch { return { data: null, via: `${via} (json inválido)`, fails }; }
  return { data, via, fails };
}
const listaDe = (data, ...claves) => {
  if (Array.isArray(data)) return data;
  for (const k of claves) if (data && Array.isArray(data[k])) return data[k];
  return [];
};
const tieneLista = (data, ...claves) => Array.isArray(data) || claves.some((k) => data && Array.isArray(data[k]));
const aTs = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;   // segundos o milisegundos
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

// Remotive: una sola consulta con las ~400 más recientes (la API las da con 24 h de retraso).
async function sourceRemotive() {
  const { data, via, fails } = await fetchJson('https://remotive.com/api/remote-jobs?limit=400', 60000);
  const jobs = [];
  for (const it of listaDe(data, 'jobs')) {
    if (!it || it.id == null || !it.title) continue;
    const ubic = it.candidate_required_location || '';
    jobs.push({
      id: `rmt:${it.id}`, sourceKey: 'remotive', source: 'Remotive', type: String(it.job_type || 'REMOTE').toUpperCase().replace(/-/g, '_'),
      title: it.title, url: it.url || `https://remotive.com/remote-jobs/${it.id}`,
      description: htmlATexto(it.description).slice(0, 4000), budget: it.salary || '', empresa: it.company_name || '',
      ubicacion: ubic, remoto: true, publicadaTs: aTs(it.publication_date), categorias: [it.category].filter(Boolean),
      textoEncaje: `${it.title} ${it.category || ''}`, filtrarUbicacion: true,
    });
  }
  return { jobs, via, fails, ok: tieneLista(data, 'jobs') && jobs.length > 0 };
}

// Jobicy: una consulta por hora con las 100 más recientes (de todas las categorías).
async function sourceJobicy() {
  const { data, via, fails } = await fetchJson('https://jobicy.com/api/v2/remote-jobs?count=100');
  const jobs = [];
  for (const it of listaDe(data, 'jobs')) {
    if (!it || it.id == null || !it.jobTitle) continue;
    const industrias = [].concat(it.jobIndustry || []).map((x) => htmlATexto(x));
    const tipos = [].concat(it.jobType || []);
    const budget = formatoDinero(it.salaryMin ?? null, it.salaryMax ?? null, it.salaryCurrency || 'USD', PERIODO[String(it.salaryPeriod || '').toLowerCase()]);
    jobs.push({
      id: `jcy:${it.id}`, sourceKey: 'jobicy', source: 'Jobicy', type: String(tipos[0] || 'REMOTE').toUpperCase().replace(/-/g, '_'),
      title: htmlATexto(it.jobTitle), url: it.url || `https://jobicy.com/jobs/${it.jobSlug || it.id}`,
      description: htmlATexto(it.jobDescription || it.jobExcerpt).slice(0, 4000), budget, empresa: it.companyName || '',
      ubicacion: it.jobGeo || '', remoto: true, publicadaTs: aTs(it.pubDate), categorias: industrias,
      textoEncaje: `${htmlATexto(it.jobTitle)} ${industrias.join(' ')} ${it.jobLevel && it.jobLevel !== 'Any' ? it.jobLevel : ''}`, filtrarUbicacion: true,
    });
  }
  return { jobs, via, fails, ok: tieneLista(data, 'jobs') };
}

// Himalayas: 3 búsquedas por consulta (las palabras van rotando), las más recientes primero.
function himalayasOferta(it) {
  const enlace = it.applicationLink || it.guid || it.url || '';
  const slug = String(it.guid || enlace || it.id || '').replace(/\/+$/, '').split('/').slice(-3).join('/');
  if (!slug || !it.title) return null;
  const ubic = [].concat(it.locationRestrictions || []).map((u) => (u && typeof u === 'object' ? (u.name || u.label || u.country || '') : u)).filter(Boolean);
  const cats = [].concat(it.categories || [], it.parentCategories || []).map((c) => (c && typeof c === 'object' ? (c.name || c.title || '') : String(c).replace(/-/g, ' '))).filter(Boolean);
  const periodo = PERIODO[String(it.salaryPeriod || '').toLowerCase()];
  return {
    id: `hml:${slug.slice(0, 160)}`, sourceKey: 'himalayas', source: 'Himalayas', type: String(it.employmentType || 'REMOTE').toUpperCase().replace(/[- ]/g, '_'),
    title: it.title, url: enlace || `https://himalayas.app/jobs`,
    description: htmlATexto(it.description || it.excerpt).slice(0, 4000), empresa: it.companyName || '',
    budget: formatoDinero(it.minSalary ?? null, it.maxSalary ?? null, it.currency || 'USD', periodo),
    ubicacion: ubic.length ? ubic : '', remoto: true, publicadaTs: aTs(it.pubDate || it.publishedAt), categorias: cats,
    textoEncaje: `${it.title} ${cats.join(' ')} ${it.seniority ? [].concat(it.seniority).join(' ') : ''}`, filtrarUbicacion: true,
  };
}
async function sourceHimalayas(state) {
  state.turnos = state.turnos || {};
  const turno = state.turnos.himalayas || 0;
  const palabras = Array.from({ length: HIMALAYAS_BUSQUEDAS_POR_CONSULTA }, (_, k) => HIMALAYAS_PALABRAS[(turno + k) % HIMALAYAS_PALABRAS.length]);
  state.turnos.himalayas = (turno + HIMALAYAS_BUSQUEDAS_POR_CONSULTA) % HIMALAYAS_PALABRAS.length;
  const jobs = new Map();
  const vias = [];
  const fails = [];
  let algunaOk = false;
  // Las palabras van rotando: la primera vez que se usa una, sus resultados son
  // «línea base» (se registran sin avisar), como una fuente nueva.
  state.turnos.himalayasEstrenadas = state.turnos.himalayasEstrenadas || [];
  for (const p of palabras) {
    // El parámetro de búsqueda es «q»: con «keyword» Himalayas lo ignora y devuelve
    // siempre la misma lista general (bug visto el 11/11/2026: nada útil desde el 4/11).
    const url = `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(p)}&sort=recent&page=1`;
    const r = await fetchJson(url);
    vias.push(`${p}: ${r.via}`);
    fails.push(...r.fails);
    const lista = listaDe(r.data, 'jobs', 'data', 'results');
    const estreno = !state.turnos.himalayasEstrenadas.includes(p);
    if (tieneLista(r.data, 'jobs', 'data', 'results')) {
      algunaOk = true;
      if (estreno) state.turnos.himalayasEstrenadas.push(p);
    }
    for (const it of lista) {
      const j = it && himalayasOferta(it);
      if (!j) continue;
      if (estreno && !jobs.has(j.id)) j.lineaBase = true;
      if (!estreno && jobs.has(j.id)) jobs.get(j.id).lineaBase = false;
      if (!jobs.has(j.id) || !estreno) jobs.set(j.id, j);
    }
  }
  return { jobs: [...jobs.values()], via: vias.join(' · '), fails, ok: algunaOk };
}

// cadaMs: además de cada N pasadas, como mucho una consulta cada X ms (normas de cada web).
const SOURCES = [
  { key: 'behance', name: 'Behance', fetch: sourceBehance, cada: 1 },
  { key: 'wwr', name: 'We Work Remotely', fetch: sourceWeWorkRemotely, cada: OTRAS_FUENTES_CADA },
  { key: 'remoteok', name: 'Remote OK', fetch: sourceRemoteOK, cada: OTRAS_FUENTES_CADA },
  { key: 'remotive', name: 'Remotive', fetch: sourceRemotive, cada: OTRAS_FUENTES_CADA, cadaMs: REMOTIVE_CADA_MS },
  { key: 'jobicy', name: 'Jobicy', fetch: sourceJobicy, cada: OTRAS_FUENTES_CADA, cadaMs: JOBICY_CADA_MS },
  { key: 'himalayas', name: 'Himalayas', fetch: sourceHimalayas, cada: OTRAS_FUENTES_CADA, cadaMs: HIMALAYAS_CADA_MS },
];

// ─────────────────────────────── Telegram ───────────────────────────────
async function sendTelegram(text, { silencioso = false, html = false } = {}) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: process.env.TELEGRAM_CHAT_ID,
        text: text.slice(0, 4000),
        disable_web_page_preview: true,
        disable_notification: silencioso,
        ...(html ? { parse_mode: 'HTML' } : {}),
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      console.log(`  Telegram respondió ${res.status}: ${(await res.text()).slice(0, 300)}`);
      // Si el HTML no le gusta a Telegram, se reintenta una vez en texto plano.
      if (html && res.status === 400) return sendTelegram(text.replace(/<\/?(b|i|code)>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), { silencioso });
    }
    return res.ok;
  } catch (e) {
    console.log(`  Telegram: ${e.message}`);
    return false;
  }
}

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ETIQUETA = {
  alto: '🔥 ENCAJA',
  medio: '✅ PUEDE ENCAJAR',
  bajo: '⚪ POCO ENCAJE',
  no: '⛔ NO ENCAJA',
};

function mensajeTelegram(job, enc, lineaRevision) {
  const datos = [
    job.budget && `💰 ${esc(job.budget)}`,
    job.remoto === true ? `🌍 Remoto${job.filtrarUbicacion && job.ubicacion && String(job.ubicacion).trim() ? ' · ' + esc([].concat(job.ubicacion).join(', ')) : ''}` : job.remoto === false ? `📍 Presencial${job.ubicacion ? ' · ' + esc(job.ubicacion) : ''}` : (job.ubicacion ? `📍 ${esc(job.ubicacion)}` : ''),
    job.solicitantes != null && `👥 ${job.solicitantes} solicitantes`,
    job.cierraEnDias != null && `⏳ cierra en ${job.cierraEnDias} d`,
  ].filter(Boolean).join(' · ');
  const quien = [job.empresa, job.contacto].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).map(esc).join(' · ');
  const motivos = enc.motivos && enc.motivos.length ? ` (${esc(enc.motivos.join(', '))})` : '';
  const cabecera = `${ETIQUETA[enc.nivel]}${motivos} · ${esc(job.source)} ${esc(job.type)}`;
  const partes = [cabecera, `<b>${esc(job.title)}</b>`];
  if (datos) partes.push(datos);
  if (quien) partes.push(`🏢 ${quien}`);
  if (job.dondeSolicitar === 'web externa') partes.push('↗️ Se solicita en la web de la empresa');
  partes.push(esc(job.url));
  if (lineaRevision) partes.push(lineaRevision);
  const c = job.carta;
  if (c && !c.error) {
    const icono = { enviar: '🟢', dudosa: '🟡', espera: '⏳', descartar: '⛔' }[c.decision] || '•';
    const precio = c.precioUSD != null ? ` · ${c.precioUSD} USD, ${c.anticipoPct} % por adelantado${c.plazo ? ', ' + c.plazo : ''}` : '';
    partes.push('', `${icono} ${c.filtro ? 'Filtro (sin API)' : 'Revisión IA'}: <b>${esc(c.decision.toUpperCase())}</b>${esc(precio)} — ${esc(c.motivo)}`);
    if (c.pregunta) partes.push(`❓ ${esc(c.pregunta)}`);
    if (c.avisos && c.avisos.length) partes.push(`⚠️ Revisar: ${esc(c.avisos.join(', '))}`);
    if (c.texto) partes.push('', '— Carta lista —', esc(c.texto));
  } else if (c && c.sinDescripcion) {
    partes.push('', '📝 Llegó sin descripción: la carta se escribe al abrir la ficha en tu navegador.');
  } else if (enc.nivel === 'alto' || enc.nivel === 'medio') {
    if (c && c.error) partes.push('', `⚠️ No se pudo escribir la carta con la API (${esc(c.error.slice(0, 120))}).`);
    const lang = idioma(`${job.title} ${job.description || ''}`);
    partes.push('', '— Propuesta para copiar —', esc(buildProposal(job, lang)));
  }
  return partes.join('\n');
}

// ───────────── Cola de ofertas y estado en la rama «cola» (API de contenidos) ─────────────
async function ghApi(pathname, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${pathname}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'behance-vigilante',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* respuesta no JSON */ }
  return { status: res.status, json, text };
}

// Crea la rama «cola» a partir de main si todavía no existe.
async function asegurarRamaCola() {
  const r = await ghApi(`/git/ref/heads/${COLA_RAMA}`);
  if (r.status === 200) return true;
  const main = await ghApi('/git/ref/heads/main');
  if (main.status !== 200) { console.log(`  Cola: no se pudo leer main (${main.status}).`); return false; }
  const c = await ghApi('/git/refs', { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${COLA_RAMA}`, sha: main.json.object.sha }) });
  if (c.status !== 201 && c.status !== 422) { console.log(`  Cola: no se pudo crear la rama (${c.status}).`); return false; }
  return true;
}

// Lee un JSON de la rama «cola», lo transforma y lo guarda (reintenta una vez si choca).
async function actualizarArchivoCola(archivo, transformar, mensaje) {
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) return 'sin-config';
  try {
    if (!(await asegurarRamaCola())) return 'error-rama';
    for (let intento = 1; intento <= 2; intento++) {
      const actual = await ghApi(`/contents/${archivo}?ref=${COLA_RAMA}`);
      let previo = null;
      let sha;
      if (actual.status === 200) {
        sha = actual.json.sha;
        try { previo = JSON.parse(Buffer.from(actual.json.content, 'base64').toString('utf8')); } catch { previo = null; }
      } else if (actual.status !== 404) {
        console.log(`  ${archivo}: no se pudo leer (${actual.status}).`);
        return `error-${actual.status}`;
      }
      const nuevo = transformar(previo);
      if (nuevo === null) return 'sin-cambios';
      const put = await ghApi(`/contents/${archivo}`, {
        method: 'PUT',
        body: JSON.stringify({
          message: mensaje,
          content: Buffer.from(JSON.stringify(nuevo, null, 2), 'utf8').toString('base64'),
          branch: COLA_RAMA,
          ...(sha ? { sha } : {}),
        }),
      });
      if (put.status === 200 || put.status === 201) return 'ok';
      if (put.status !== 409 && put.status !== 422) {
        console.log(`  ${archivo}: error al guardar (${put.status}): ${put.text.slice(0, 200)}`);
        return `error-${put.status}`;
      }
    }
    return 'error-conflicto';
  } catch (e) {
    console.log(`  ${archivo}: ${e.message}`);
    return 'error-red';
  }
}

function ofertaParaCola(job, enc) {
  return {
    id: String(job.id).split(':').pop(),
    tipo: job.type,
    titulo: job.title,
    presupuesto: job.budget || '',
    enlace: job.url,
    encaje: enc ? enc.nivel : '',
    remoto: job.remoto,
    ubicacion: job.ubicacion || '',
    empresa: job.empresa || '',
    contacto: job.contacto || '',
    solicitantes: job.solicitantes ?? null,
    cierraEnDias: job.cierraEnDias ?? null,
    dondeSolicitar: job.dondeSolicitar || '',
    descripcion: (job.description || '').slice(0, COLA_DESC_MAX),
    vista: new Date().toISOString(),
    ...(job.carta ? { carta: job.carta } : {}),
  };
}

// Añade las ofertas a ofertas.json (las nuevas arriba). Un fallo aquí no tumba
// el vigilante: se registra en el log y Telegram sigue funcionando igual.
async function publicarCola(items) {
  if (!items.length) return 'vacia';
  let n = 0;
  const r = await actualizarArchivoCola(COLA_ARCHIVO, (previo) => {
    const previas = (previo && previo.ofertas) || [];
    const nuevas = items.map(({ job, enc }) => ofertaParaCola(job, enc)).filter((o) => !previas.some((p) => p.id === o.id));
    n = nuevas.length;
    if (!n) return null;
    return { actualizado: new Date().toISOString(), ofertas: [...nuevas, ...previas].slice(0, COLA_MAX) };
  }, `cola: ${items.length} oferta(s) nueva(s) de Behance`);
  return r === 'ok' ? `publicada-${n}` : r === 'sin-cambios' ? 'ya-estaban' : r;
}

// v3.6: una oferta de Behance que entró en la cola solo con el título (lista por
// jina, ficha bloqueada) y cuya ficha completa trae después el vigía del navegador.
// Se escribe la carta con la descripción real, se actualiza su entrada en
// ofertas.json (sin moverla ni tocar «vista») y se avisa por Telegram.
async function completarConFicha(jobs, state) {
  const items = [];
  for (const job of jobs) {
    const enc = encaje(job);
    const filtro = filtroPrevio(job);
    const carta = filtro ? cartaDeFiltro(filtro) : await redactarCarta(job, state);
    if (!carta || carta.sinDescripcion) continue;
    job.carta = carta;
    contar(state, 'cartasCompletadas');
    if (carta.costeUSD) state.stats.costeCartasUSD = Math.round(((state.stats.costeCartasUSD || 0) + carta.costeUSD) * 1e4) / 1e4;
    items.push({ job, enc });
    console.log(`  Ficha recibida, carta completada: ${carta.error ? 'ERROR ' + carta.error : carta.decision} — ${job.title}`);
    if (filtro && filtro.tipo === 'trampa') continue;
    const silencioso = enc.nivel === 'bajo' || enc.nivel === 'no' || carta.decision === 'descartar';
    await sendTelegram(mensajeTelegram(job, enc, '📝 Ha llegado la ficha completa por tu navegador: esta es la carta con la descripción real.'), { silencioso, html: true });
  }
  if (items.length) console.log(`Cola de revisión (cartas completadas): ${await completarCola(items)}.`);
}

// Sustituye en ofertas.json las entradas de esas ofertas por la versión con ficha
// y carta. Conserva «vista», su posición y cualquier campo que haya añadido la tarea.
async function completarCola(items) {
  let n = 0;
  const r = await actualizarArchivoCola(COLA_ARCHIVO, (previo) => {
    const previas = (previo && previo.ofertas) || [];
    const nuevas = new Map(items.map(({ job, enc }) => [String(job.id).split(':').pop(), ofertaParaCola(job, enc)]));
    n = 0;
    const ofertas = previas.map((p) => {
      const o = nuevas.get(p.id);
      if (!o) return p;
      n++;
      return { ...p, ...o, vista: p.vista, cartaCompletada: new Date().toISOString() };
    });
    if (!n) return null;
    return { actualizado: new Date().toISOString(), ofertas };
  }, `cola: ${items.length} carta(s) completada(s) con la ficha del navegador`);
  return r === 'ok' ? `actualizada-${n}` : r === 'sin-cambios' ? 'no-estaban' : r;
}

// Ofertas que encajan de las webs que NO son Behance → mundo.json (mismo esquema
// que ofertas.json + «fuente»). La lee la tarea «Revisión de empleo LinkedIn (cada hora)».
// ofertas.json no se toca: las tareas de Behance dependen de él.
function ofertaParaMundo(job, enc) {
  const o = ofertaParaCola(job, enc);
  return { ...o, ubicacion: [].concat(job.ubicacion || []).join(', '), descripcion: o.descripcion.slice(0, MUNDO_DESC_MAX), fuente: job.sourceKey };
}
async function publicarMundo(items) {
  if (!items.length) return 'vacia';
  let n = 0;
  const r = await actualizarArchivoCola(MUNDO_ARCHIVO, (previo) => {
    const previas = (previo && previo.ofertas) || [];
    const nuevas = items.map(({ job, enc }) => ofertaParaMundo(job, enc)).filter((o) => !previas.some((p) => p.id === o.id && p.fuente === o.fuente));
    n = nuevas.length;
    if (!n) return null;
    return { actualizado: new Date().toISOString(), ofertas: [...nuevas, ...previas].slice(0, COLA_MAX) };
  }, `mundo: ${items.length} oferta(s) nueva(s) de webs de empleo remoto`);
  return r === 'ok' ? `publicada-${n}` : r === 'sin-cambios' ? 'ya-estaban' : r;
}

// Salud del vigilante para la tarea de Claude (y para diagnosticar sin logs).
async function publicarEstado(state, extra = {}) {
  const hoy = new Date().toISOString().slice(0, 10);
  const r = await actualizarArchivoCola(ESTADO_ARCHIVO, () => ({
    version: VERSION,
    actualizado: new Date().toISOString(),
    ultimaPasadaConDatos: state.ultimaPasadaConDatos ? new Date(state.ultimaPasadaConDatos).toISOString() : null,
    ciegoDesde: state.blindSince ? new Date(state.blindSince).toISOString() : null,
    proxyBehance: state.proxyBehance || null,
    pasadas: state.pasada || 0,
    hoy: { fecha: hoy, ...(state.stats && state.stats.fecha === hoy ? state.stats : {}) },
    behance: {
      buzon: buzonUrl(state) ? 'configurado' : 'sin configurar',
      ultimoLatidoVigia: state.buzonLatido ? new Date(state.buzonLatido).toISOString() : null,
      ultimoDato: state.behanceOkTs ? new Date(state.behanceOkTs).toISOString() : null,
      sondaPausadaHasta: state.sondaPausaHasta ? new Date(state.sondaPausaHasta).toISOString() : null,
      avisoEnviado: !!state.behanceAvisado,
    },
    fuentes: Object.fromEntries(SOURCES.map((s) => [s.key, { fallosSeguidos: state.sourceFails[s.key] || 0, pausadaHasta: state.sourceSkip[s.key] ? new Date(state.sourceSkip[s.key]).toISOString() : null, ultimaConsulta: state.ultimaConsulta && state.ultimaConsulta[s.key] ? new Date(state.ultimaConsulta[s.key]).toISOString() : null }])),
    ...extra,
  }), 'estado: salud del vigilante');
  if (r === 'ok') state.estadoPublicado = Date.now();
  return r;
}

// ───────────── Lanzamiento al instante de la tarea de Claude (opcional) ─────────────
// Texto que recibe la tarea de Claude. El formato «OFERTA DEL BOT» es el que
// espera su prompt: no lo cambies sin cambiar también la tarea.
function routineText(job) {
  const desc = (job.description || '').slice(0, ROUTINE_DESC_MAX);
  return [
    'OFERTA DEL BOT (behance-vigilante)',
    `ID: ${String(job.id).split(':').pop()}`,
    `Fuente: ${job.source}`,
    `Tipo: ${job.type}`,
    `Título: ${job.title}`,
    `Presupuesto: ${job.budget || 'no indicado'}`,
    `Enlace: ${job.url}`,
    'Descripción:',
    desc || '(el bot no pudo leer la descripción: ábrela en el enlace)',
  ].join('\n');
}

// Sin reintentos: cada llamada correcta crea una sesión nueva (no hay clave de
// idempotencia), así que reintentar a ciegas duplicaría revisiones.
async function fireRoutine(job, state) {
  const token = process.env.CLAUDE_ROUTINE_TOKEN;
  const id = process.env.CLAUDE_ROUTINE_ID;
  if (!token || !id) return 'sin-config';
  if (!ROUTINE_SOURCES.includes(job.sourceKey) || job.gated) return 'no-aplica';
  const haceUnaHora = Date.now() - 60 * 60 * 1000;
  state.routineFires = (state.routineFires || []).filter((t) => t > haceUnaHora);
  if (state.routineFires.length >= ROUTINE_MAX_POR_HORA) return 'limite-hora';
  try {
    const res = await fetch(`https://api.anthropic.com/v1/claude_code/routines/${id}/fire`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: routineText(job) }),
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) { state.routineFires.push(Date.now()); return 'lanzada'; }
    console.log(`  Tarea de revisión respondió ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return `error-${res.status}`;
  } catch (e) {
    console.log(`  Tarea de revisión: ${e.message}`);
    return 'error-red';
  }
}

// ───────────── Carta con la API de Anthropic (v3.2, 07/11/2026) ─────────────
// En cuanto se detecta una oferta de Behance que encaja, la API la revisa y
// escribe la carta (y el precio, si es freelance). El resultado va a Telegram y a
// ofertas.json (campo «carta»), para que la tarea de Claude solo tenga que abrir
// la oferta y pegarla. Sin ANTHROPIC_API_KEY no hace nada (todo sigue como antes).
// Precios oficiales (platform.claude.com/docs/en/about-claude/pricing, 07/11/2026),
// en USD por millón de tokens: Sonnet 5.5 = 2 entrada / 10 salida / 0,10 caché
// leída / 2,50 caché escrita · Haiku 5.5 = 0,10 / 0,50 / 0,01 / 0,125.
const CARTA_MODELO = process.env.ANTHROPIC_MODEL || 'claude-opus-5-5';
// Esfuerzo (Opus/Sonnet 5.5 piensan siempre; el esfuerzo regula cuánto). Leo eligió «medium» (10/11/2026).
const CARTA_ESFUERZO = process.env.ANTHROPIC_EFFORT || 'medium';
const CARTA_PRECIOS = {
  'claude-sonnet-5-5': { in: 2, out: 10, cacheR: 0.10, cacheW: 2.5 },
  'claude-haiku-5-5': { in: 0.10, out: 0.50, cacheR: 0.01, cacheW: 0.125 },
  'claude-opus-5-5': { in: 4, out: 20, cacheR: 0.20, cacheW: 5 },
};
const CARTA_FUENTES = ['behance', 'wwr', 'remoteok', 'remotive', 'jobicy', 'himalayas'];
const CARTA_MAX_POR_HORA = 30;   // freno por si llega una avalancha (protege los créditos)
const CARTA_MAX_POR_DIA = 150;
const CARTA_DESC_MAX = 6000;
const CARTA_TIMEOUT_MS = 60000;

// Lo que la API puede decir de Leo. SOLO hechos confirmados por él (Seguimiento_Empleo
// → «Datos fijos» y decisiones del 28–31/10/2026). Si cambian, se cambian aquí.
const CARTA_SISTEMA = `Eres quien revisa y contesta las ofertas de empleo y encargos de Leo Gómez (LeoVisual.nl), de Behance y de webs de empleo remoto. Recibes UNA oferta y devuelves, con la herramienta responder_oferta, si se envía y la carta lista para pegar. Responde SIEMPRE llamando a responder_oferta (una vez), nunca con texto suelto; los campos que no apliquen van vacíos. Nadie la revisa antes de enviarla: tiene que estar perfecta y ser 100 % honesta.

QUIÉN ES LEO (solo puedes usar estos hechos)
- Leo Gómez, director creativo de LeoVisual.nl («creative director at LeoVisual.nl»), en Ámsterdam (Países Bajos). Ciudadano de la UE (nacionalidad española). Trabaja con IA como herramienta, pero la IA no es su identidad (ver PRESENTACIÓN).
- Perfil: behance.net/leostudiocreative · leovisual.nl · contact@leovisual.nl
- Trabajos reales que puedes citar (elige como mucho 2, los que más se parezcan a la oferta):
  · ORBE y SILENCIO: anuncios cinematográficos (idea, generación, montaje y sonido).
  · LUMEN, FORJA y MORVAIN: webs 3D con scroll, hechas en código (three.js + GSAP).
  · Showcases y oficinas de sistemas de agentes de IA (un agente por departamento, informes diarios, agentes de WhatsApp/Telegram, n8n/Make).
  · Para una marca de hogar que vende en Amazon en varios países de Europa (bajo NDA: NUNCA la nombres): agentes de IA, muchas imágenes y vídeos de listing, contenido A+ y web.
- Herramientas que ha usado de verdad: Kling y Seedance (vídeo con IA), GPT Image y Nano Banana Pro (imagen, en trabajos pagados), Premiere, After Effects y Adobe; motion graphics, diseño gráfico y 3D. Flujo con IA: webs en código (HTML/CSS/JS, three.js + GSAP), WordPress, Figma y CapCut — nunca digas «expert», «advanced» ni años con ellos.
- Idiomas: español nativo; inglés de trabajo B1 (nunca «fluent» ni «native»); neerlandés básico.
- Hace agentes de IA para empresas y para vendedores de Amazon. NUNCA digas que Leo vende o ha vendido en Amazon.
- Experiencia: edición de vídeo menos de 2 años; anuncios cortos de rendimiento 2 años (solo si la oferta pide un número). No menciones estudios.
- Tarifa por hora: 25 USD/h. Sueldo esperado (solo si la oferta lo pide): 3.000 €/mes brutos.
- Acepta pruebas. NO están confirmados (no los pongas): DaVinci Resolve, gestión de Meta Ads.
- PROHIBIDO: premios, años, cifras, clientes o proyectos inventados; «exactamente lo que hago»; nombrar «Claude» o «Anthropic»; prometer resultados.

PROYECTOS DE BEHANCE (enlace directo al más parecido; nunca inventes otro enlace)
- Webs y landings: https://www.behance.net/gallery/257281965/3D-Scroll-Websites-11-Worlds-You-Scroll-Through
- Inmobiliaria o arquitectura: https://www.behance.net/gallery/258576079/See-It-Before-Its-Built-Interactive-Off-Plan-Website
- Moda, fotos o vídeo de ropa con modelo: https://www.behance.net/gallery/255880675/MASTER-AVATAR-AI-Swimwear-2026
- Anuncio, producto o campaña: https://www.behance.net/gallery/254580183/Cinematic-AI-Eyewear-Campaign-LeoVisualnl
- Cine, videoclip o historia: https://www.behance.net/gallery/254527569/Where-Imagination-Becomes-Real-AI-Cinematic-Short
- Motion o arte visual: https://www.behance.net/gallery/254628055/Generative-MotionAI-Visual-Art-Cinematic-Storytelling
- Amazon, listing o e-commerce: https://www.behance.net/gallery/251447375/Premium-Amazon-Listing-Design-for-Living-Logic
- Agentes de IA y automatización: https://www.behance.net/gallery/257253261/AI-Agent-Offices-A-Day-Inside-Three-Businesses
- Branding, identidad visual, packaging o etiquetas (sobre todo bebidas y productos de consumo): https://www.behance.net/gallery/258755737/Sun-Tea-Brand-Identity-Packaging-SESTEO-(Concept) — es un «concept project» (marca inventada por Leo): preséntalo como concepto («a concept identity I designed»), nunca como cliente real.
- Ilustración, diseño de prendas o estampados, redes sociales o editorial: todavía NO hay proyecto. No pongas enlace de proyecto: ofrece la muestra (ver CARTA) y el perfil.

DECISIÓN
- "enviar": encaja con sus servicios — vídeo o cine con IA, anuncios y UGC con IA, edición de vídeo, motion graphics, imágenes y vídeo de producto, listings y A+ de Amazon, diseño gráfico de anuncios y redes, contenido para Instagram/TikTok/YouTube, webs y landings (también 3D), diseño web, automatización y agentes de IA para empresas y para vendedores de Amazon, implementación o consultoría de IA y automatización (n8n/Make/Zapier, chatbots, asistentes), sin ser programador senior.
- "dudosa": se envía igual, con carta honesta que ofrece una muestra corta en lugar de prometer lo que no hay en el portfolio — logo, branding o identidad, packaging, presentaciones, ilustración o concept art con IA, VFX/rotoscopia/composición, diseño de producto con IA, gestión de cuentas o del marketplace de Amazon (Amazon account manager / specialist; si pide PPC o Meta Ads avanzado como requisito duro, dilo con honestidad) y todo lo que Leo pueda entregar con IA aunque no tenga una pieza igual.
- "descartar": exige una especialidad que Leo no puede entregar (joyería o moda para taller, arquitectura/interiores, CAD técnico, ilustración infantil a mano, tatuajes, lettering a mano, arte final de imprenta muy técnico como requisito principal), presencial o híbrido, residencia en un país concreto que no sea España ni Países Bajos (p. ej. «solo Brasil», «designer in India»), recibir o manipular producto físico, idioma que no sea español o inglés como requisito, inglés C1/C2 o nativo obligatorio, reuniones diarias en horario de EE. UU., pago en INR o muy bajo (100 USD o menos por un proyecto entero, o menos de 8 USD/h), programación pura, ventas, contenido para adultos, la oferta dice que no quiere IA («no AI», «without AI», «organic only», «hand-drawn only»), parece una trampa (enlace externo para aceptar o verificar, «Follow the link», «Accept order», «Verification», «Hi dear»), o pide «X+ años» muy por encima de lo que tiene como requisito duro de una herramienta.
- "espera": encaja, pero la oferta pide algo que no está en estos hechos y sin lo cual no se puede enviar (un dato, un número de años exacto, un archivo concreto). Escribe igualmente la carta y pon en pregunta_para_leo la pregunta exacta y corta.

PRESENTACIÓN
- Leo se presenta como «creative director at LeoVisual.nl» / «director creativo de LeoVisual.nl».
- Si la oferta NO habla de IA (el usuario te lo dice en «¿La oferta habla de IA?»), la carta no menciona la IA en ningún sitio: nada de «AI studio», «AI creative studio», «AI-driven», «studio that works with AI», «created with AI», «con IA». Los enlaces de proyectos sí pueden llevar «AI» en la dirección.
- Si la oferta SÍ habla de IA, puedes decir que trabaja con IA y cómo la usaría.

CARTA (si no es "descartar")
- Idioma: español si la oferta está escrita en español; en cualquier otro caso (inglés, portugués, italiano, alemán, chino…), inglés. Nunca otro idioma.
- 8 a 12 líneas, texto plano, sin markdown, sin emojis, sin asunto, sin texto de plantilla («[…]», «PEGA AQUÍ»).
- Usa solo datos de ESTA oferta (sector, producto, nombres): no metas otro sector, otro producto ni otro nombre.
- Saluda por el nombre de pila si el contacto es una persona; si no, «Hi!» / «¡Hola!».
- Primera frase sobre SU necesidad, con un detalle concreto de su brief (no sobre Leo).
- Después, la prueba más parecida: su enlace de PROYECTOS DE BEHANCE en una línea propia (uno; como mucho dos) y cómo lo haría (pasos concretos y breves).
- NUNCA reconozcas una carencia. Prohibido: «I don't have … in my portfolio (yet)», «my portfolio doesn't include…», «To be honest / to be transparent…», «I haven't done … before», «no tengo todavía…», «aún no he hecho…», «I understand if that is a deal-breaker». Si no hay una pieza igual, en su lugar ofrece en UNA frase una muestra corta y concreta antes de que pague, ligada a su brief (p. ej. «Before you pay anything, I'll send you one logo direction mocked up on your hoodie and cap.» / «Antes de que pagues nada, te envío una dirección de logo aplicada a tu bolsa de café.»). Nunca inventes experiencia, clientes, años ni proyectos. Si el cliente pregunta después por experiencia, Leo responderá la verdad.
- Si es FREELANCE: el precio que te dé el usuario (no lo cambies), 50 % por adelantado, el plazo según el tamaño del encargo y 2 rondas de cambios. Devuelve ese plazo en el campo plazo.
- Plazo según el tamaño: pieza suelta (un logo, un cartel o flyer, una miniatura, un banner, una ilustración, un vídeo corto) 2–5 días; identidad visual, packaging, web o un lote de varias piezas 7–10 días; proyecto grande (campaña, serie de vídeos, web compleja, trabajo continuo) el plazo que pida el cliente o uno realista (p. ej. 2–4 semanas). Si el cliente da un plazo, respétalo si es posible.
- En FREELANCE la carta va en el mensaje de Behance, que admite como mucho 1.000 caracteres: no pases de 900 caracteres en total, contando enlaces y firma.
- Termina con una pregunta concreta sobre el proyecto y, en líneas aparte, el perfil (behance.net/leostudiocreative · leovisual.nl) y la firma exacta «Leo Gómez · LeoVisual.nl». Nunca «Leonry».

motivo: una frase corta en español para Leo (por qué se envía o se descarta).`;

const CARTA_HERRAMIENTA = {
  name: 'responder_oferta',
  description: 'Decisión sobre la oferta y carta lista para pegar en Behance. Llámala SIEMPRE, una sola vez, con tu respuesta.',
  // Los modelos 5.5 no admiten forzar la herramienta (tool_choice «tool»): se usa
  // «auto» + strict, que garantiza que la entrada cumple el esquema.
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      decision: { type: 'string', enum: ['enviar', 'dudosa', 'espera', 'descartar'] },
      motivo: { type: 'string', description: 'Una frase corta en español.' },
      categoria: { type: 'string', enum: ['CREATIVO', 'WEB', 'AGENTES', 'OTRO'] },
      idioma: { type: 'string', enum: ['es', 'en'] },
      carga: { type: 'string', enum: ['baja', 'media', 'alta'], description: 'Cuánto trabajo piden (piezas, duración, complejidad).' },
      carta: { type: 'string', description: 'La carta completa. Vacía si la decisión es "descartar".' },
      pregunta_para_leo: { type: 'string', description: 'Solo si la decisión es "espera"; si no, vacía.' },
      precio_cliente: { type: 'number', description: 'Cifra concreta en USD que el cliente dice que pagará en la descripción; 0 si no dice ninguna o no es freelance.' },
      plazo: { type: 'string', description: 'Plazo de entrega que pones en la carta (p. ej. «2–5 días», «7–10 días», «3 semanas»), en español. Vacío si no es freelance.' },
    },
    required: ['decision', 'motivo', 'categoria', 'idioma', 'carga', 'carta', 'pregunta_para_leo', 'precio_cliente', 'plazo'],
    additionalProperties: false,
  },
};

// «1000–2500 USD», «1.000–2.500 USD», «250 USD» → { min, max } (solo USD y sin periodo).
function rangoUSD(job) {
  const b = String(job.budget || '');
  if (!/\bUSD\b/.test(b) || /\/(h|mes|año|semana|día)\b/.test(b)) return null;
  const nums = (b.match(/\d[\d.]*/g) || []).map((n) => Number(n.replace(/\./g, ''))).filter((n) => n > 0);
  if (!nums.length) return null;
  return { min: Math.min(...nums), max: Math.max(...nums) };
}

// Regla de precio de Leo (10/11/2026), aplicada aquí y no por el modelo:
// si el cliente dice una cifra concreta en el texto, esa cifra; si no, el MÁXIMO de
// su rango. Siempre dentro del rango del cliente. Sin presupuesto en USD → null.
function precioFreelance(job, precioCliente) {
  const r = rangoUSD(job);
  if (!r) return null;
  const c = Number(precioCliente);
  if (!c || !Number.isFinite(c)) return r.max;
  return Math.min(r.max, Math.max(r.min, Math.round(c)));
}

function opcionesPrecio(job) {
  return rangoUSD(job);
}

// ¿La oferta habla de IA? Lo decide el código (no el modelo) para la regla de la
// presentación: si no la menciona, la carta tampoco (v3.3).
const HABLA_DE_IA = /\b(ai|a\.i\.|ia|genai)\b|artificial intelligence|inteligencia artificial|intelig[eê]ncia artificial|generative|generativ[ao]|midjourney|\bkling\b|\brunway\b|\bveo\b|\bsora\b|stable diffusion|chatgpt|\bgpt\b|\bllms?\b|machine learning|seedance|higgsfield|nano banana|\bflux\b|dall-?e|heygen|elevenlabs/i;
function hablaDeIA(job) {
  return HABLA_DE_IA.test(`${job.title || ''}\n${job.description || ''}\n${(job.categorias || []).join(' ')}`);
}

function textoOfertaParaCarta(job, precios) {
  const esFreelance = job.tipoBase === 'FREELANCE' || job.type === 'FREELANCE';
  const lineas = [
    `Tipo: ${esFreelance ? 'FREELANCE (encargo)' : job.type || 'EMPLEO'}`,
    `Título: ${job.title}`,
    `Empresa: ${job.empresa || 'no indicada'}`,
    `Contacto: ${job.contacto || 'no indicado'}`,
    `Presupuesto o sueldo: ${job.budget || 'no indicado'}`,
    `Remoto: ${job.remoto === true ? 'sí' : job.remoto === false ? 'no' : 'no indicado'}${job.ubicacion ? ' · ' + [].concat(job.ubicacion).join(', ') : ''}`,
    `Solicitantes: ${job.solicitantes ?? 'no indicado'} · Cierra en: ${job.cierraEnDias != null ? job.cierraEnDias + ' días' : 'no indicado'}`,
    job.categorias && job.categorias.length ? `Categorías: ${job.categorias.join(', ')}` : '',
    `¿La oferta habla de IA?: ${hablaDeIA(job) ? 'SÍ (puedes decir que Leo trabaja con IA)' : 'NO (la carta no menciona la IA en ningún sitio)'}`,
    '',
    'Descripción:',
    (job.description || '(sin descripción)').slice(0, CARTA_DESC_MAX),
    '',
  ];
  if (esFreelance) {
    lineas.push(!precios
      ? 'Sin presupuesto en USD: propón un piloto de anuncio vertical de 30–45 s por 1.200 € o piezas sueltas desde 300 USD, lo que encaje.'
      : `PRECIO A PONER EN LA CARTA (regla de Leo): si en la descripción el cliente dice una cifra concreta que piensa pagar, pon ESA cifra (sin salirte de ${precios.min}–${precios.max} USD) y devuélvela en precio_cliente; si no dice ninguna, pon ${precios.max} USD y devuelve precio_cliente = 0. No pongas ningún otro número de precio.`);
  }
  return lineas.filter((l) => l !== '').join('\n').replace(/\nDescripción:/, '\n\nDescripción:');
}

// Comprobaciones de honestidad y de las reglas v2 sobre la carta ya escrita (no la
// cambian: avisan; la tarea de envío pule solo esas frases). ctx: { iaEnOferta, esFreelance }.
function avisosCarta(texto, ctx = {}) {
  const sinEnlaces = String(texto || '').replace(/https?:\/\/\S+/g, ' ');
  const extra = [];
  if (/don'?t (yet )?have[^.\n]{0,80}portfolio|not (yet )?in my portfolio|portfolio (doesn'?t|does not|isn'?t)|to be (honest|transparent)|haven'?t (yet )?(done|worked on|designed|made)|no tengo (todav[ií]a|a[uú]n)|a[uú]n no (tengo|he)|todav[ií]a no (tengo|he)|deal[- ]?breaker/i.test(sinEnlaces)) extra.push('reconoce una carencia');
  if (ctx.iaEnOferta === false && /\b(ai|a\.i\.|ia)\b|artificial intelligence|inteligencia artificial|\bgenerative\b/i.test(sinEnlaces)) extra.push('habla de IA y la oferta no');
  if (/\bleonry\b/i.test(texto)) extra.push('firma «Leonry»');
  if (/\[[^\]]*\]|pega aqu[ií]|paste here/i.test(texto)) extra.push('texto de plantilla');
  if (texto && !/Leo G[oó]mez · LeoVisual\.nl/.test(texto)) extra.push('falta la firma «Leo Gómez · LeoVisual.nl»');
  if (ctx.esFreelance && texto && texto.length > 1000) extra.push(`${texto.length} caracteres (máx. 1.000 en el mensaje)`);
  // Años: solo avisa si la cifra no sale de la propia oferta (p. ej. «the founder's 12+ years»).
  const anos = (sinEnlaces.match(/\b\d{1,2}\+? ?(years|años)\b/gi) || []).filter((a) => !String(ctx.textoOferta || '').toLowerCase().includes(a.toLowerCase().replace(/\s+/g, ' ')));
  if (anos.length) extra.push('menciona años');
  const reglas = [
    [/\bclaude\b|\banthropic\b/i, 'nombra la herramienta'],
    [/\bfluent\b|\bnative (english|speaker)\b|\bbiling[üu]e\b/i, 'exagera el inglés'],
    [/\bexpert\b|\badvanced\b|\bexperto\b/i, 'dice «expert/advanced»'],
    [/\baward|premio/i, 'menciona premios'],
    [/exactly what i do|exactamente lo que hago/i, 'frase prohibida'],
  ];
  return [...reglas.filter(([re]) => re.test(texto)).map(([, m]) => m), ...extra];
}

// Plazo por defecto si el modelo no devuelve ninguno (según la carga del encargo).
const PLAZO_POR_CARGA = { baja: '2–5 días', media: '7–10 días', alta: '2–4 semanas' };

function costeUSD(modelo, u) {
  const p = CARTA_PRECIOS[modelo];
  if (!p || !u) return null;
  return ((u.input_tokens || 0) * p.in + (u.output_tokens || 0) * p.out
    + (u.cache_read_input_tokens || 0) * p.cacheR + (u.cache_creation_input_tokens || 0) * p.cacheW) / 1e6;
}

async function llamarAnthropic(cuerpo) {
  let ultimo = '';
  for (let intento = 1; intento <= 2; intento++) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify(cuerpo),
        signal: AbortSignal.timeout(CARTA_TIMEOUT_MS),
      });
      const texto = await res.text();
      if (res.ok) return { ok: true, json: JSON.parse(texto) };
      ultimo = `HTTP ${res.status}: ${texto.slice(0, 200)}`;
      // Solo se reintenta lo pasajero (saturación o fallo del servidor).
      if (![429, 500, 502, 503, 504, 529].includes(res.status)) break;
      const espera = Math.min(Number(res.headers.get('retry-after')) || 5, 20) * 1000;
      await new Promise((r) => setTimeout(r, espera));
    } catch (e) {
      ultimo = e.name === 'TimeoutError' ? 'tiempo agotado' : e.message;
    }
  }
  return { ok: false, error: ultimo };
}

// Escribe la carta de una oferta. Devuelve el objeto «carta» (o uno con «error»),
// o null si no aplica (sin clave, otra fuente, límite).
async function redactarCarta(job, state) {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!CARTA_FUENTES.includes(job.sourceKey) || job.gated) return null;
  // v3.5: sin descripción (Behance no deja leer la ficha desde GitHub y la oferta
  // llega solo con el título de la lista) la API escribiría una carta a ciegas, sin
  // precio. No se gasta: la tarea de envío abre la ficha real y escribe la carta.
  if (job.sourceKey === 'behance' && !String(job.description || '').trim()) {
    return { error: 'sin descripción (no se pudo leer la ficha): la carta se escribe con la ficha real', sinDescripcion: true };
  }
  const ahora = Date.now();
  state.cartas = (state.cartas || []).filter((t) => t > ahora - 24 * 3600000);
  if (state.cartas.length >= CARTA_MAX_POR_DIA || state.cartas.filter((t) => t > ahora - 3600000).length >= CARTA_MAX_POR_HORA) {
    return { error: 'límite de cartas (hora o día) alcanzado' };
  }
  state.cartas.push(ahora);
  const esFreelance = job.tipoBase === 'FREELANCE' || job.type === 'FREELANCE';
  const precios = esFreelance ? opcionesPrecio(job) : null;
  const r = await llamarAnthropic({
    model: CARTA_MODELO,
    max_tokens: 6000, // incluye el pensamiento adaptativo
    system: [{ type: 'text', text: CARTA_SISTEMA, cache_control: { type: 'ephemeral' } }],
    tools: [CARTA_HERRAMIENTA],
    tool_choice: { type: 'auto' },
    output_config: { effort: CARTA_ESFUERZO },
    messages: [{ role: 'user', content: textoOfertaParaCarta(job, precios) }],
  });
  if (!r.ok) return { error: r.error, modelo: CARTA_MODELO, generada: new Date().toISOString() };
  const bloque = (r.json.content || []).find((c) => c.type === 'tool_use');
  const x = bloque && bloque.input;
  if (!x || !x.decision) return { error: `respuesta sin decisión (stop_reason: ${r.json.stop_reason})`, modelo: CARTA_MODELO, generada: new Date().toISOString() };
  let texto = String(x.carta || '').trim();
  const precio = precios ? precioFreelance(job, x.precio_cliente) : null;
  const avisos = [];
  if (precio != null && x.decision !== 'descartar') {
    // La carta tiene que llevar el precio de la regla. Si lleva la cifra del cliente o el
    // máximo cuando tocaba el otro, se corrige; si no lleva ninguno, se avisa.
    const conMiles = (n) => [String(n), n.toLocaleString('es-ES'), n.toLocaleString('en-US')];
    const lleva = (n) => conMiles(n).some((s) => new RegExp(`(^|[^\\d.,])${s.replace(/[.,]/g, '[.,]')}(?![\\d])`).test(texto));
    if (!lleva(precio)) {
      const otro = [precios.max, Math.round(Number(x.precio_cliente) || 0)].find((n) => n && n !== precio && lleva(n));
      if (otro != null) for (const s of conMiles(otro)) texto = texto.split(s).join(String(precio));
      else avisos.push('la carta no lleva el precio');
    }
  }
  const u = r.json.usage || {};
  return {
    decision: x.decision,
    motivo: x.motivo || '',
    categoria: x.categoria || '',
    idioma: x.idioma || '',
    carga: x.carga || '',
    texto: x.decision === 'descartar' ? '' : texto,
    precioUSD: precio,
    anticipoPct: esFreelance ? 50 : null,
    plazo: esFreelance ? (String(x.plazo || '').trim() || PLAZO_POR_CARGA[x.carga] || '7–10 días') : '',
    pregunta: x.pregunta_para_leo || '',
    avisos: x.decision === 'descartar' ? avisos : [...avisos, ...avisosCarta(texto, { iaEnOferta: hablaDeIA(job), esFreelance, textoOferta: `${job.title || ''} ${job.description || ''}` })],
    modelo: CARTA_MODELO,
    tokens: { entrada: u.input_tokens || 0, salida: u.output_tokens || 0, cacheLeida: u.cache_read_input_tokens || 0, cacheEscrita: u.cache_creation_input_tokens || 0 },
    costeUSD: costeUSD(CARTA_MODELO, u),
    generada: new Date().toISOString(),
  };
}

// Modo de prueba: PRUEBA_CARTA=N node vigilante.js → escribe las cartas de las N
// ofertas más nuevas de ofertas.json, las muestra en el log, las manda a Telegram
// marcadas «PRUEBA» (si hay token) y las guarda en prueba-cartas.json (rama cola).
// No toca ofertas.json ni el estado, y no se envía nada a ningún cliente.
async function pruebaCarta() {
  const n = Number(process.env.PRUEBA_CARTA) || 3;
  const ids = (process.env.PRUEBA_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const res = await fetch(`https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY || 'LEONIDES600/behance-vigilante'}/${COLA_RAMA}/${COLA_ARCHIVO}`, { signal: AbortSignal.timeout(30000) });
  const ofertas = ((await res.json()).ofertas || []).filter((o) => !ids.length || ids.includes(String(o.id))).slice(0, ids.length || n);
  const estado = { cartas: [] };
  const resultados = [];
  let total = 0;
  for (const o of ofertas) {
    const job = {
      id: `behance:${o.id}`, sourceKey: 'behance', source: 'Behance', type: o.tipo, tipoBase: o.tipo, title: o.titulo, url: o.enlace,
      budget: o.presupuesto, remoto: o.remoto, ubicacion: o.ubicacion, empresa: o.empresa, contacto: o.contacto,
      solicitantes: o.solicitantes, cierraEnDias: o.cierraEnDias, description: o.descripcion,
    };
    const filtro = filtroPrevio(job);
    const c = filtro ? cartaDeFiltro(filtro) : await redactarCarta(job, estado);
    total += (c && c.costeUSD) || 0;
    console.log(`\n══ ${o.id} · ${o.titulo} · ${o.presupuesto}`);
    console.log(JSON.stringify({ ...c, texto: undefined }, null, 1));
    if (c && c.texto) console.log(`── carta ──\n${c.texto}`);
    resultados.push({ id: o.id, titulo: o.titulo, presupuesto: o.presupuesto, enlace: o.enlace, carta: c });
    // A Telegram, para que Leo vea cada carta en el móvil (en silencio).
    if (process.env.TELEGRAM_BOT_TOKEN && c && !(filtro && filtro.tipo === 'trampa')) {
      const cab = `🧪 PRUEBA de carta (${esc(CARTA_MODELO)}) · no se ha enviado nada\n<b>${esc(o.titulo)}</b>\n💰 ${esc(o.presupuesto || '—')} · ${esc(o.enlace)}`;
      const cuerpo = c.error ? `⚠️ Error: ${esc(c.error)}`
        : `${c.filtro ? 'Filtro (sin API)' : 'Decisión'}: <b>${esc(c.decision.toUpperCase())}</b>${c.precioUSD != null ? ' · ' + c.precioUSD + ' USD' + (c.plazo ? ', ' + esc(c.plazo) : '') : ''} — ${esc(c.motivo)}${c.avisos.length ? '\n⚠️ ' + esc(c.avisos.join(', ')) : ''}${c.texto ? '\n\n' + esc(c.texto) : ''}`;
      await sendTelegram(`${cab}\n\n${cuerpo}`, { silencioso: true, html: true });
    }
  }
  console.log(`\nCoste total de la prueba: ${total.toFixed(4)} USD (${CARTA_MODELO}).`);
  const pub = await actualizarArchivoCola('prueba-cartas.json', () => ({ fecha: new Date().toISOString(), modelo: CARTA_MODELO, costeTotalUSD: Math.round(total * 1e4) / 1e4, resultados }), 'prueba de cartas con la API');
  console.log(`Resultado guardado en la rama cola (prueba-cartas.json): ${pub}`);
}

// Prueba EN SECO de los filtros previos (v3.3): PRUEBA_FILTROS=1 node vigilante.js
// Pasa los filtros por las ofertas de ofertas.json y mundo.json de la rama «cola»
// (o de los archivos locales de PRUEBA_ARCHIVOS, separados por comas) y lo muestra
// en el log. No llama a la API, no avisa por Telegram y no escribe nada.
async function pruebaFiltros() {
  const locales = (process.env.PRUEBA_ARCHIVOS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const fuentes = locales.length ? locales : [COLA_ARCHIVO, MUNDO_ARCHIVO];
  const resumen = { total: 0, trampa: 0, ubicacion: 0, 'sin-ia': 0, pasan: 0, apiDecia: {} };
  for (const f of fuentes) {
    let datos;
    if (locales.length) datos = JSON.parse(fs.readFileSync(f, 'utf8'));
    else {
      const res = await fetch(`https://raw.githubusercontent.com/${process.env.GITHUB_REPOSITORY || 'LEONIDES600/behance-vigilante'}/${COLA_RAMA}/${f}`, { signal: AbortSignal.timeout(30000) });
      datos = await res.json();
    }
    console.log(`\n══ ${f}: ${(datos.ofertas || []).length} ofertas`);
    for (const o of datos.ofertas || []) {
      const job = { title: o.titulo, empresa: o.empresa, contacto: o.contacto, description: o.descripcion };
      const r = filtroPrevio(job);
      resumen.total++;
      const antes = (o.carta && (o.carta.decision || (o.carta.error ? 'error' : ''))) || '—';
      if (r) {
        resumen[r.tipo]++;
        resumen.apiDecia[antes] = (resumen.apiDecia[antes] || 0) + 1;
        console.log(`  ⛔ ${String(o.id).padEnd(8)} [${r.tipo}] ${r.motivo} · antes: ${antes} · ${String(o.titulo).slice(0, 60)} | ${String(o.empresa || '').slice(0, 30)}`);
      } else resumen.pasan++;
    }
  }
  console.log(`\nResumen: ${JSON.stringify(resumen)}`);
  return resumen;
}

// ───────────────────────────────── Estado ─────────────────────────────────
// Estado: { v:2, seen:[ids], initialized:[fuentes], blindSince, blindNotified, … }.
// Compatibilidad: si seen.json es un array antiguo, son ids de Behance ya vistos.
function estadoVacio() {
  return { seen: new Set(), initialized: new Set(), blindSince: 0, blindNotified: false, sourceFails: {}, sourceSkip: {}, routineFires: [], pasada: 0, proxyBehance: null, ultimaPasadaConDatos: 0, estadoPublicado: 0, stats: null, migradoV3: false, sonda: null, listasFallos: 0, listasPausaHasta: 0, ultimaConsulta: {}, turnos: {}, cartas: [], sondaFallos: 0, sondaPausaHasta: 0, buzonDesde: 0, buzonLatido: 0, behanceOkTs: 0, behanceAvisado: false, sinFicha: {}, config: null, configTs: 0 };
}
function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      const seen = raw.map((id) => (String(id).includes(':') ? id : `behance:${id}`));
      return { ...estadoVacio(), seen: new Set(seen), initialized: new Set(['behance']) };
    }
    return {
      ...estadoVacio(),
      seen: new Set(raw.seen || []),
      initialized: new Set(raw.initialized || []),
      blindSince: raw.blindSince || 0,
      blindNotified: !!raw.blindNotified,
      sourceFails: raw.sourceFails || {},
      sourceSkip: raw.sourceSkip || {},
      routineFires: raw.routineFires || [],
      pasada: raw.pasada || 0,
      proxyBehance: raw.proxyBehance || null,
      ultimaPasadaConDatos: raw.ultimaPasadaConDatos || 0,
      estadoPublicado: raw.estadoPublicado || 0,
      stats: raw.stats || null,
      migradoV3: !!raw.migradoV3,
      sonda: raw.sonda || null,
      listasFallos: raw.listasFallos || 0,
      listasPausaHasta: raw.listasPausaHasta || 0,
      ultimaConsulta: raw.ultimaConsulta || {},
      turnos: raw.turnos || {},
      cartas: raw.cartas || [],
      sondaFallos: raw.sondaFallos || 0,
      sondaPausaHasta: raw.sondaPausaHasta || 0,
      buzonDesde: raw.buzonDesde || 0,
      buzonLatido: raw.buzonLatido || 0,
      behanceOkTs: raw.behanceOkTs || 0,
      behanceAvisado: !!raw.behanceAvisado,
      sinFicha: raw.sinFicha || {},
    };
  } catch {
    return null; // primera ejecución
  }
}

function saveState(state) {
  const seen = [...state.seen].slice(-MAX_SEEN);
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({
    v: 2,
    seen,
    initialized: [...state.initialized],
    blindSince: state.blindSince || 0,
    blindNotified: !!state.blindNotified,
    sourceFails: state.sourceFails || {},
    sourceSkip: state.sourceSkip || {},
    routineFires: state.routineFires || [],
    pasada: state.pasada || 0,
    proxyBehance: state.proxyBehance || null,
    ultimaPasadaConDatos: state.ultimaPasadaConDatos || 0,
    estadoPublicado: state.estadoPublicado || 0,
    stats: state.stats || null,
    migradoV3: !!state.migradoV3,
    sonda: state.sonda || null,
    listasFallos: state.listasFallos || 0,
    listasPausaHasta: state.listasPausaHasta || 0,
    ultimaConsulta: state.ultimaConsulta || {},
    turnos: state.turnos || {},
    cartas: state.cartas || [],
    sondaFallos: state.sondaFallos || 0,
    sondaPausaHasta: state.sondaPausaHasta || 0,
    buzonDesde: state.buzonDesde || 0,
    buzonLatido: state.buzonLatido || 0,
    behanceOkTs: state.behanceOkTs || 0,
    behanceAvisado: !!state.behanceAvisado,
    sinFicha: state.sinFicha || {},
  }));
}

function contar(state, clave) {
  const hoy = new Date().toISOString().slice(0, 10);
  if (!state.stats || state.stats.fecha !== hoy) state.stats = { fecha: hoy, nuevas: 0, alto: 0, medio: 0, bajo: 0, no: 0, enCola: 0, enMundo: 0, cartas: 0, cartasError: 0, cartasSinDescripcion: 0, cartasCompletadas: 0, costeCartasUSD: 0, filtroTrampa: 0, filtroUbicacion: 0, filtroSinIA: 0 };
  state.stats[clave] = (state.stats[clave] || 0) + 1;
}

// ─────────────────────────────── Diagnóstico ───────────────────────────────
async function diagnostico() {
  const resultados = [];
  const urls = [...BEHANCE_LISTAS, 'https://www.behance.net/joblist/freelance/561599/x'];
  for (const url of urls) {
    for (const [u, label, opts] of behanceIntentos(url)) {
      const r = await tryFetch(u, label, opts);
      let ofertas = 0;
      let conEstado = false;
      let ejemplo = '';
      if (r.ok) {
        conEstado = !!behanceEstado(r.body);
        const jobs = [...extractBehanceJobs(r.body).values()];
        ofertas = jobs.length;
        ejemplo = jobs.slice(0, 3).map((j) => `${j.id} ${j.title}`).join(' | ');
        if (/\/freelance\/561599\//.test(url)) {
          const st = behanceEstado(r.body);
          ejemplo = st && st.jobDetails ? JSON.stringify(st.jobDetails.freelanceBriefPublicInfo || st.jobDetails.job || {}).slice(0, 300) : r.body.slice(0, 200);
        }
      }
      resultados.push({ url, proxy: label, ok: r.ok, via: r.via, ms: r.ms, conEstado, ofertas, ejemplo });
      console.log(`${label.padEnd(10)} ${r.ok ? 'OK ' : 'MAL'} ${String(r.ms).padStart(5)} ms · estado ${conEstado ? 'sí' : 'no'} · ${ofertas} ofertas · ${url.slice(24, 90)} · ${r.ok ? ejemplo.slice(0, 120) : r.via}`);
    }
  }
  // Sonda de IDs directa: uno que existe y uno que no, de cada tipo.
  const sonda = [];
  for (const [tipo, id] of [[SONDA_TIPOS[0], 561603], [SONDA_TIPOS[0], 561601], [SONDA_TIPOS[1], 370207], [SONDA_TIPOS[1], 370209]]) {
    const t0 = Date.now();
    const x = await probarId(tipo, id);
    const fila = { tipo: tipo.clave, id, resultado: x.r, ms: Date.now() - t0, titulo: x.job ? x.job.title : '', via: x.via || '' };
    sonda.push(fila);
    console.log(`sonda ${tipo.clave} ${id}: ${x.r} ${fila.ms} ms ${fila.titulo || fila.via}`);
  }
  // Ráfaga corta para ver si Behance limita: 12 IDs seguidos con concurrencia normal.
  const t0 = Date.now();
  const rafaga = await enParalelo(Array.from({ length: 12 }, (_, k) => 561605 + 2 * k), SONDA_CONCURRENCIA, (id) => probarId(SONDA_TIPOS[0], id));
  const resumenRafaga = { ms: Date.now() - t0, resultados: rafaga.map((x) => x.r + (x.via ? ' ' + x.via : '')) };
  console.log('ráfaga:', JSON.stringify(resumenRafaga));
  // Webs de empleo remoto mundial: una consulta de prueba por fuente (sin avisar).
  const mundo = [];
  const estadoPrueba = { turnos: {} };
  for (const src of SOURCES.filter((x) => x.key !== 'behance')) {
    const t1 = Date.now();
    let r;
    try { r = await src.fetch(estadoPrueba); } catch (e) { r = { jobs: [], via: `excepción ${e.message}`, fails: [] }; }
    const evaluadas = r.jobs.map((j) => ({ j, e: encaje(j) }));
    const niveles = evaluadas.reduce((acc, { e }) => ({ ...acc, [e.nivel]: (acc[e.nivel] || 0) + 1 }), {});
    const fila = {
      fuente: src.key, ok: r.ok != null ? r.ok : r.jobs.length > 0, ofertas: r.jobs.length, ms: Date.now() - t1, via: String(r.via).slice(0, 300), fallos: (r.fails || []).slice(0, 6),
      niveles, ejemplos: evaluadas.filter(({ e }) => e.nivel === 'alto' || e.nivel === 'medio').slice(0, 5).map(({ j, e }) => `[${e.nivel}] ${j.title} · ${[].concat(j.ubicacion || []).join(', ')}`),
      ubicaciones: [...new Set(r.jobs.map((j) => [].concat(j.ubicacion || []).join(', ')))].slice(0, 15),
    };
    mundo.push(fila);
    console.log(`mundo ${src.key}: ${fila.ok ? 'OK' : 'MAL'} · ${fila.ofertas} ofertas · ${fila.ms} ms · ${JSON.stringify(niveles)} · ${fila.via.slice(0, 120)}`);
  }
  const pub = await actualizarArchivoCola('diagnostico.json', () => ({ version: VERSION, fecha: new Date().toISOString(), resultados, sonda, rafaga: resumenRafaga, mundo }), 'diagnóstico de proxies, sonda y webs mundiales');
  console.log(`Diagnóstico publicado en la rama cola: ${pub}`);
}

// ───────────────────────────────── Principal ─────────────────────────────────
async function main() {
  if (process.env.DIAGNOSTICO === '1') return diagnostico();
  if (process.env.PRUEBA_CARTA) return pruebaCarta();
  if (process.env.PRUEBA_FILTROS) return pruebaFiltros();
  let state = loadState();
  const firstRun = state === null;
  if (firstRun) state = estadoVacio();
  ESTADO_RED = state;
  state.pasada = (state.pasada || 0) + 1;

  const all = new Map();
  const ahora = Date.now();

  // La pausa sirve para que una fuente caída no frene a las demás. Si acabaran
  // TODAS en pausa, el vigilante se quedaría inactivo a propósito y retrasaría su
  // propia recuperación, así que en ese caso se levantan las pausas y se reintenta.
  if (SOURCES.every((s) => (state.sourceSkip[s.key] || 0) > ahora)) {
    console.log('Todas las fuentes estaban en pausa: se levantan las pausas para reintentar.');
    for (const s of SOURCES) state.sourceSkip[s.key] = 0;
  }

  let consultadas = 0;
  let algunaOk = false;
  for (const src of SOURCES) {
    // Las fuentes lentas se consultan cada N pasadas (siempre en la primera de un ciclo).
    if (src.cada > 1 && state.pasada % src.cada !== 1 && !firstRun) continue;
    state.ultimaConsulta = state.ultimaConsulta || {};
    if (src.cadaMs && !firstRun && ahora - (state.ultimaConsulta[src.key] || 0) < src.cadaMs) continue;
    if ((state.sourceSkip[src.key] || 0) > ahora) {
      const min = Math.round((state.sourceSkip[src.key] - ahora) / 60000);
      console.log(`${src.name}: en pausa ${min} min (lleva ${state.sourceFails[src.key]} fallos seguidos).`);
      continue;
    }
    consultadas++;
    let result;
    try {
      result = await src.fetch(state);
    } catch (e) {
      console.log(`${src.name}: error — ${e.message}`);
      result = { jobs: [], via: 'excepción', fails: [] };
    }
    const { jobs, via, fails } = result;
    const okFuente = result.ok != null ? result.ok : jobs.length > 0;
    if (okFuente) algunaOk = true;
    console.log(`${src.name}: ${jobs.length} ofertas (vía ${via})${fails && fails.length ? ' · fallos: ' + fails.join(' | ') : ''}`);
    // Webs con ritmo propio: si va bien, la próxima consulta toca dentro de cadaMs;
    // si falla, se reintenta a los 30 min (sin pasarse de su límite de consultas).
    if (src.cadaMs) state.ultimaConsulta[src.key] = okFuente ? ahora : ahora - src.cadaMs + Math.min(FALLO_REINTENTO_MS, src.cadaMs);
    if (okFuente) {
      state.sourceFails[src.key] = 0;
      state.sourceSkip[src.key] = 0;
    } else {
      const n = (state.sourceFails[src.key] || 0) + 1;
      state.sourceFails[src.key] = n;
      if (n >= BACKOFF_TRAS) {
        const espera = Math.min(BACKOFF_BASE_MS * 2 ** (n - BACKOFF_TRAS), BACKOFF_MAX_MS);
        state.sourceSkip[src.key] = Date.now() + espera;
        console.log(`  ${src.name} en pausa ${Math.round(espera / 60000)} min tras ${n} fallos seguidos.`);
      }
    }
    for (const job of jobs) all.set(job.id, job);
  }

  // Vigilante ciego: ninguna fuente consultada respondió bien (la sonda cuenta como
  // respuesta aunque no haya ofertas nuevas). Si dura más de BLIND_ALERT_MS, avisa
  // UNA vez por Telegram; al recuperarse, avisa de la vuelta.
  if (!algunaOk) {
    if (consultadas > 0) {
      if (!state.blindSince) state.blindSince = ahora;
      const minutos = Math.round((ahora - state.blindSince) / 60000);
      console.log(`Sin datos esta vez (todas las fuentes inaccesibles) — lleva ${minutos} min sin leer nada.`);
      if (ahora - state.blindSince >= BLIND_ALERT_MS && !state.blindNotified) {
        const ok = await sendTelegram(
          `⚠️ El vigilante lleva ${minutos} min sin poder leer NINGUNA plataforma.\n\n` +
          'Suele ser que Behance bloquea al runner y los proxies de lectura están caídos. ' +
          'Mientras tanto NO te llegan ofertas, aunque las haya. Sigue reintentando solo.\n\n' +
          'Revisa los logs en Actions → Vigilante Behance.'
        );
        state.blindNotified = true;
        console.log(`  Aviso de ceguera ${ok ? 'enviado' : 'NO enviado (error Telegram)'}.`);
        await publicarEstado(state);
      }
    }
    if (Date.now() - (state.estadoPublicado || 0) > ESTADO_CADA_MS) await publicarEstado(state);
    saveState(state);
    process.exit(0);
  }

  // Se recuperó la visión: avisa solo si antes se notificó la caída.
  if (state.blindNotified) {
    const minutos = Math.round((Date.now() - state.blindSince) / 60000);
    await sendTelegram(`✅ El vigilante vuelve a leer las plataformas (estuvo ${minutos} min sin datos). Se reanudan los avisos.`);
    console.log(`Recuperado tras ${minutos} min sin datos.`);
  }
  state.blindSince = 0;
  state.blindNotified = false;
  state.ultimaPasadaConDatos = Date.now();

  // Línea base por fuente: una fuente no inicializada (o la primera ejecución global)
  // registra sus ofertas actuales como vistas SIN avisar.
  const presentSources = new Set([...all.values()].map((j) => j.sourceKey));
  // Estreno de la v3: las listas «más recientes» traen ofertas que las búsquedas
  // antiguas nunca vieron. Se registran como vistas SIN avisar, una sola vez.
  const estrenoV3 = !state.migradoV3 && presentSources.has('behance');
  const newJobs = [];
  const completar = [];
  let baselined = 0;
  // v3.6: las ofertas que se fueron a la cola sin descripción se recuerdan unos días
  // por si el vigía del navegador trae después su ficha completa.
  state.sinFicha = Object.fromEntries(Object.entries(state.sinFicha || {}).filter(([, ts]) => ahora - ts < SIN_FICHA_MAX_MS));
  for (const job of all.values()) {
    // Las que se vuelven a ver pasan al final de la memoria, para que no se
    // «olviden» (y se avisen otra vez) mientras siguen publicadas.
    if (state.seen.has(job.id)) {
      state.seen.delete(job.id); state.seen.add(job.id);
      if (state.sinFicha[job.id] && job.porBuzon && String(job.description || '').trim()) {
        delete state.sinFicha[job.id];
        completar.push(job);
      }
      continue;
    }
    const reciente = job.publicadaTs && Date.now() - job.publicadaTs < ESTRENO_AVISAR_HORAS * 3600000;
    const enEstreno = (estrenoV3 && job.sourceKey === 'behance') || job.estrenoSonda;
    // Huecos por detrás del frente: si la oferta es de hace más de 6 h, se registra
    // sin avisar (no es nueva; solo se nos había escapado antes).
    const huecoAntiguo = job.porHueco && job.publicadaTs && Date.now() - job.publicadaTs > 6 * 3600000;
    // Webs mundiales: lo publicado hace más de 4 días o de una búsqueda que se estrena
    // no es «nuevo»: se registra sin avisar.
    const mundoViejo = job.sourceKey !== 'behance' && (job.lineaBase || (job.publicadaTs && Date.now() - job.publicadaTs > MUNDO_EDAD_MAX_MS));
    // Buzón (v3.4): lo publicado hace más de 3 días se registra sin avisar.
    const sourceReady = !firstRun && state.initialized.has(job.sourceKey) && (!enEstreno || (job.porSonda && reciente)) && !huecoAntiguo && !mundoViejo && !job.viejaBuzon;
    if (sourceReady) newJobs.push(job);
    else { state.seen.add(job.id); baselined++; }
  }
  for (const k of presentSources) state.initialized.add(k);
  if (estrenoV3) state.migradoV3 = true;
  if (baselined) console.log(`Línea base registrada para ${baselined} oferta(s) de fuentes nuevas${estrenoV3 ? ' (estreno de la v3)' : ''} (sin avisos).`);

  console.log(`${newJobs.length} oferta(s) nueva(s) de ${all.size} vigiladas (pasada ${state.pasada}, proxy ${state.proxyBehance || '—'}).`);
  const paraCola = [];
  const paraMundo = [];
  const avisosFuente = {};
  for (const job of newJobs) {
    // Se marca como vista aunque luego la descarten los filtros: si no, cada
    // pasada volvería a analizarla (y a abrir su página en Behance).
    state.seen.add(job.id);
    contar(state, 'nuevas');
    if (job.enrich) await enrichBehance(job);
    if (job.gated || !passesFilters(job.title, job.textoEncaje != null ? job.textoEncaje : job.description)) {
      console.log(`  Descartada por filtros [${job.source}]: ${job.title}`);
      continue;
    }
    const enc = encaje(job);
    contar(state, enc.nivel);
    // v3.3: trampas, ubicación fuera de la UE / producto físico y «no AI» se
    // descartan aquí, sin llamar a la API (la carta queda como «descartar»).
    const filtro = filtroPrevio(job);
    if (filtro) {
      job.carta = cartaDeFiltro(filtro);
      contar(state, FILTRO_STAT[filtro.tipo]);
      console.log(`  Filtro previo [${filtro.tipo}] ${filtro.motivo}: ${job.title}`);
    }
    const esTrampa = !!filtro && filtro.tipo === 'trampa';
    const esBehance = job.sourceKey === 'behance';
    // Webs que no son Behance: solo se avisan (y se guardan en mundo.json) las que
    // encajan; el resto se marca como vista sin mensaje, para no llenar Telegram.
    if (!esBehance && !NIVELES_A_COLA.includes(enc.nivel)) {
      console.log(`  Sin aviso [${job.source}] [${enc.nivel}${enc.motivos && enc.motivos.length ? ': ' + enc.motivos.join(', ') : ''}]: ${job.title}`);
      continue;
    }
    if (!esBehance) {
      // v3.2: también se escribe la carta de las webs mundiales que encajan
      // (salvo si ya la ha descartado un filtro previo).
      const carta = filtro ? null : await redactarCarta(job, state);
      if (carta) {
        job.carta = carta;
        contar(state, carta.sinDescripcion ? 'cartasSinDescripcion' : carta.error ? 'cartasError' : 'cartas');
        if (carta.costeUSD) state.stats.costeCartasUSD = Math.round(((state.stats.costeCartasUSD || 0) + carta.costeUSD) * 1e4) / 1e4;
      }
      paraMundo.push({ job, enc });
      contar(state, 'enMundo');
      if (esTrampa) { console.log(`  Sin aviso (oferta trampa) [${job.source}]: ${job.title}`); continue; }
      avisosFuente[job.sourceKey] = (avisosFuente[job.sourceKey] || 0) + 1;
      if (avisosFuente[job.sourceKey] > MUNDO_AVISOS_MAX_POR_FUENTE) {
        console.log(`  Solo a mundo.json (tope de ${MUNDO_AVISOS_MAX_POR_FUENTE} avisos de ${job.source} por pasada): ${job.title}`);
        continue;
      }
    }
    const aClaude = ROUTINE_SOURCES.includes(job.sourceKey) && NIVELES_A_COLA.includes(enc.nivel);
    // v3.2: la carta se escribe AHORA con la API (si hay clave), antes de avisar.
    if (aClaude && !filtro) {
      const carta = await redactarCarta(job, state);
      if (carta) {
        job.carta = carta;
        contar(state, carta.sinDescripcion ? 'cartasSinDescripcion' : carta.error ? 'cartasError' : 'cartas');
        if (carta.costeUSD) state.stats.costeCartasUSD = Math.round(((state.stats.costeCartasUSD || 0) + carta.costeUSD) * 1e4) / 1e4;
        if (carta.sinDescripcion) state.sinFicha[job.id] = Date.now();
        console.log(`  Carta API: ${carta.error ? 'ERROR ' + carta.error : `${carta.decision}${carta.precioUSD != null ? ' ' + carta.precioUSD + ' USD' : ''} (${carta.costeUSD != null ? carta.costeUSD.toFixed(4) : '?'} USD)`}`);
      }
    }
    const revision = aClaude && !filtro ? await fireRoutine(job, state) : 'no-aplica';
    if (aClaude) { paraCola.push({ job, enc }); contar(state, 'enCola'); }
    // Las trampas no se avisan por Telegram (quedan en la cola como «descartar»).
    if (esTrampa) { console.log(`  Sin aviso (oferta trampa) [${job.source}]: ${job.title}`); continue; }
    const lineaRevision = {
      lanzada: '🤖 Revisión automática en marcha: si encaja, la contesto y te aviso.',
      'limite-hora': '⏸ Revisión automática en pausa (más de 20 en 1 h): revísala tú.',
    }[revision] || (revision.startsWith('error') ? `⚠️ No se pudo lanzar la revisión automática (${revision}).` : '')
      || (aClaude ? '🤖 En cola: la reviso en la próxima hora y, si encaja, la contesto.' : '')
      || (!esBehance ? '🗂 Guardada en la lista mundial: la reviso en la próxima pasada de cada hora.' : '');
    // Las que no encajan llegan en silencio (sin sonido) para no molestar.
    const silencioso = enc.nivel === 'bajo' || enc.nivel === 'no' || (job.carta && job.carta.decision === 'descartar');
    const ok = await sendTelegram(mensajeTelegram(job, enc, lineaRevision), { silencioso, html: true });
    console.log(`  ${ok ? 'Enviada a Telegram' : 'ERROR Telegram'} [${job.source}] [${enc.nivel}] (revisión: ${revision}): ${job.title}`);
  }
  if (completar.length) await completarConFicha(completar, state);
  if (paraCola.length) console.log(`Cola de revisión: ${await publicarCola(paraCola)}.`);
  if (paraMundo.length) console.log(`Lista mundial (mundo.json): ${await publicarMundo(paraMundo)}.`);
  if (Date.now() - (state.estadoPublicado || 0) > ESTADO_CADA_MS) console.log(`Estado publicado: ${await publicarEstado(state)}.`);

  saveState(state);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { main, completarConFicha, completarCola, leerBuzon, sourceBehance, encaje, filtroPrevio, cartaDeFiltro, redactarCarta, precioFreelance, rangoUSD, opcionesPrecio, textoOfertaParaCarta, avisosCarta, CARTA_SISTEMA, idioma, buildProposal, extractBehanceJobs, behanceEstado, nodoAOferta, enrichBehance, mensajeTelegram, publicarCola, publicarEstado, publicarMundo, routineText, fireRoutine, passesFilters, formatoDinero, ubicacionPermitida, sourceRemotive, sourceJobicy, sourceHimalayas, himalayasOferta, SOURCES };
