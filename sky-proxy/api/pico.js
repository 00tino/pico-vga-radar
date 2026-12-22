// Trafico ADS-B masticado para la Pico.
//
// A diferencia de /api/sky, que devuelve el JSON crudo de adsb.fi, esto
// devuelve texto plano: una linea por avion, campos separados por "|". Dos
// razones, las dos del lado de la placa:
//
//   - No hace falta un parser de JSON en C. Se corta por "\n" y por "|" y
//     listo.
//   - La respuesta pasa de decenas de kilobytes a dos o tres. En la Pico el
//     buffer de TLS es lo mas caro que hay, asi que cada kilobyte cuenta.
//
// Ademas resuelve el origen y el destino de cada vuelo. Eso en la web son
// hasta cincuenta pedidos sueltos (ver fillRoutes en docs/radar.js): desde la
// placa seria imposible, asi que se hacen aca, en paralelo y con cache.
//
// Formato de la respuesta:
//
//   #1 <epoch utc> <tz en minutos> <fuente> <cantidad>
//   hex|vuelo|matricula|tipo|lat|lon|alt|gs|track|origen|destino|calidad|edad|fuente
//
// lat y lon van en grados por 10000 y enteros, igual que adentro del
// firmware: la placa no tiene que tocar un solo float para ubicar un avion.
// Los campos que no se saben van vacios.
// compacto=1 termina tras destino o la marca estimada, salvo horarios oficiales.

import {
  elegirFuenteExclusiva,
  guardarBloqueoFuente,
  guardarIdentidadPublica,
  leerBloqueoFuente,
  leerIdentidadPublica,
  leerPlan,
  normalizarEquipo,
  planEstaActivo,
  proveedorListo,
} from "../lib/pro.mjs";
import { obtenerVueloFr24 } from "../lib/fr24.mjs";

import { metar } from "../lib/metar.mjs";
const RUTAS = new Map();          // callsign -> "ORI|DES", mientras viva el lambda
const RUTA_COORDS = new Map();    // callsign -> coordenadas publicadas de ambos aeropuertos
const RUTAS_MAX = 4000;
const SIN_RUTA = new Map();
const REINTENTAR = new Map();
const REDES = ["https://opendata.adsb.fi/api/v2/", "https://api.adsb.lol/v2/"];
let proximoFi = 0;
const ULTIMAS = new Map();        // indicativo/matricula/hex -> ultima posicion real
const ULTIMAS_MAX = 2000;
const IDENTIDAD_REMOTA = new Map(); // consulta -> ultimo guardado persistente de esta instancia
let OPEN_SKY = { instante: 0, estados: [] };
let OPEN_SKY_PEDIDO = null;

const normalizar = (v) => limpiar(v).toUpperCase().replace(/[^A-Z0-9]/g, "");


function limpiar(v) {
  return (v == null ? "" : String(v)).trim().replace(/[|\n\r]/g, "");
}

// adsb.fi y adsb.lol no coinciden en donde ponen la altitud.
function altitud(a) {
  let v = a.alt_baro;
  if (v == null) v = a.alt;
  if (v == null) v = a.alt_geom;
  if (v === "ground") return 0;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : "";
}

function entero(v, escala = 1) {
  if (v == null || v === "") return "";
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * escala) : "";
}

// Un indicativo sirve para buscar la ruta si tiene forma de vuelo comercial:
// dos o tres letras de aerolinea y despues numeros. Una matricula (LV-S100,
// que ADS-B manda como LVS100) no sirve y solo gasta un pedido.
function claveDeRuta(vuelo) {
  const cs = vuelo.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cs.length < 4 || cs.length > 8) return null;
  return /^[A-Z]{2,3}\d{1,4}[A-Z]?$/.test(cs) ? cs : null;
}

function distanciaKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const p1 = Number(lat1) * rad, p2 = Number(lat2) * rad;
  const dp = (Number(lat2) - Number(lat1)) * rad;
  const dl = (Number(lon2) - Number(lon1)) * rad;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

function rutaCompatibleConPosicion(a, cs) {
  const c = RUTA_COORDS.get(cs);
  if (!c || !a || a.lat == null || a.lon == null) return true;
  const directa = distanciaKm(c.oriLat, c.oriLon, c.desLat, c.desLon);
  const pasandoPorAvion = distanciaKm(c.oriLat, c.oriLon, a.lat, a.lon) +
    distanciaKm(a.lat, a.lon, c.desLat, c.desLon);
  // Admite desvíos operativos grandes, pero no una ruta corta europea para
  // un avión que está cruzando el Atlántico con un número reutilizado.
  return pasandoPorAvion <= directa * 1.35 + 1000;
}

function rutaConocida(a, rutas) {
  if (!a) return "|";
  if (a._fuente === "flightradar24") return limpiar(a._origen) + "|" + limpiar(a._destino);
  if (a._origen && a._destino) return limpiar(a._origen) + "|" + limpiar(a._destino);
  const cs = claveDeRuta(limpiar(a.flight));
  const ruta = (cs && (rutas.get(cs) || RUTAS.get(cs))) || "|";
  return ruta !== "|" && rutaCompatibleConPosicion(a, cs) ? ruta : "|";
}

function vueloGratisCompleto(a, rutas) {
  const ruta = rutaConocida(a, rutas);
  return Boolean(a && a.lat != null && a.lon != null &&
    a.gs != null && a.track != null && Number.isFinite(Number(a.gs)) && Number.isFinite(Number(a.track)) &&
    (limpiar(a.flight) || limpiar(a.r)) && ruta !== "|");
}

function posicionValida(a) {
  return a && Number.isFinite(a.lat) && Math.abs(a.lat) <= 90 &&
    Number.isFinite(a.lon) && Math.abs(a.lon) <= 180 &&
    (a.seen_pos == null || (a.seen_pos >= 0 && a.seen_pos <= 45));
}

async function pedirJson(url, ms) {
  const host = new URL(url).hostname;
  if (Date.now() < REINTENTAR.get(host)) throw new Error("en pausa");
  // Reservar el turno antes del fetch, incluso si entran dos pedidos juntos.
  if (host === "avioadsb.org") REINTENTAR.set(host, Date.now() + 11000);
  if (host === "opendata.adsb.fi") {
    const espera = Math.max(0, proximoFi - Date.now());
    if (espera >= ms) throw new Error("sin turno");
    proximoFi = Date.now() + espera + 1000;
    if (espera) await new Promise(resolve => setTimeout(resolve, espera));
    ms -= espera;
  }
  const headers = { accept: "application/json", "user-agent": "pico-radar/1.0" };
  if (host === "api.adsb.lol" && process.env.ADSB_LOL_KEY)
    headers["x-api-key"] = process.env.ADSB_LOL_KEY;
  const r = await fetch(url, {
    headers, redirect: "error",
    signal: AbortSignal.timeout(ms),
  });
  if (r.status === 429 || (host === "avioadsb.org" && r.headers.get("x-ratelimit-remaining") === "0")) {
    // adsb.lol también comunica los segundos que faltan sólo con este campo.
    const valor = r.headers.get("retry-after") || r.headers.get("x-ratelimit-reset");
    const hasta = valor && /^\d+$/.test(valor) ? Date.now() + Number(valor) * 1000 : Date.parse(valor);
    REINTENTAR.set(host, Math.max(REINTENTAR.get(host) || 0, hasta > Date.now() ? hasta : Date.now() + 60000));
  }
  if (!r.ok) throw new Error("http " + r.status);
  return r.json();
}

function recordar(a, fuente, claves) {
  if (!a || a.lat == null || a.lon == null || a._calidad === "estimada") return;
  const entrada = { avion: { ...a, _calidad: "real", _fuente: fuente }, instante: Date.now() };
  for (const clave of claves.map(normalizar).filter(Boolean))
    ULTIMAS.set(clave, entrada);
  while (ULTIMAS.size > ULTIMAS_MAX) ULTIMAS.delete(ULTIMAS.keys().next().value);
}

// Proyecta la ultima señal con velocidad y rumbo constantes. Nunca se marca
// como posición real y se abandona después de media hora.
function proyectar(a, segundos) {
  const gs = Number(a.gs) || 0, rumbo = Number(a.track);
  if (!gs || !Number.isFinite(rumbo) || segundos <= 0) return { ...a };
  const distancia = gs * 1.852 * segundos / 3600 / 6371;
  const p1 = Number(a.lat) * Math.PI / 180;
  const l1 = Number(a.lon) * Math.PI / 180;
  const r = rumbo * Math.PI / 180;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(distancia) + Math.cos(p1) * Math.sin(distancia) * Math.cos(r));
  const l2 = l1 + Math.atan2(Math.sin(r) * Math.sin(distancia) * Math.cos(p1),
                            Math.cos(distancia) - Math.sin(p1) * Math.sin(p2));
  return { ...a, lat: p2 * 180 / Math.PI, lon: ((l2 * 180 / Math.PI + 540) % 360) - 180 };
}

function ultimaEstimada(clave) {
  const entrada = ULTIMAS.get(normalizar(clave));
  if (!entrada) return null;
  const edad = Math.round((Date.now() - entrada.instante) / 1000 +
    (Number(entrada.avion._edad ?? entrada.avion.seen_pos) || 0));
  if (edad < 0 || edad > 1800) return null;
  return { ...proyectar(entrada.avion, edad), _calidad: "estimada", _edad: edad, _fuente: "ultima-señal" };
}

// Con la identidad fijada basta la primera red que entregue posición.
// El selector en cambio necesita todas las alternativas de ambas redes.
async function buscarEnRedes(busquedas, coincide, todas, limite) {
  const unicos = new Map();
  for (const [tipo, valor] of busquedas) {
    for (const origen of REDES) {
      const ms = Math.min(2300, limite - Date.now());
      if (ms <= 0) return [...unicos.values()];
      try {
        const d = await pedirJson(origen + tipo + "/" + encodeURIComponent(valor), ms);
        const filas = d?.ac || d?.aircraft;
        if (!Array.isArray(filas)) continue;
        for (const a of filas) {
          if (!posicionValida(a) || !coincide(a)) continue;
          const id = normalizar(a.hex) || normalizar(a.r) || normalizar(a.flight);
          const anterior = unicos.get(id);
          if (!anterior || (a.seen_pos ?? Infinity) < (anterior.seen_pos ?? Infinity))
            unicos.set(id, { ...a, _fuente: origen.includes("adsb.fi") ? "adsb.fi" : "adsb.lol" });
        }
        if (unicos.size && !todas) return [...unicos.values()];
      } catch { /* probar la próxima red */ }
    }
    if (unicos.size && (!todas || tipo === "registration")) break;
  }
  return [...unicos.values()];
}

// ADSBdb sólo aporta identidad, nunca coordenadas.
async function identificarMatricula(registro, anterior) {
  const coincide = a => a && normalizar(a.r) === normalizar(registro) && /^[0-9a-f]{6}$/i.test(a.hex);
  if (coincide(anterior)) return anterior;
  try {
    const d = await pedirJson("https://api.adsbdb.com/v0/aircraft/" + encodeURIComponent(registro), 1800);
    const ac = d?.response?.aircraft;
    const a = { hex: limpiar(ac?.mode_s), r: limpiar(ac?.registration), t: limpiar(ac?.icao_type) };
    if (coincide(a)) return a;
  } catch { /* sin identidad comprobada */ }
  return null;
}

// Red comunitaria independiente. El acceso anónimo permite 100 consultas
// diarias por red. Sólo se usa cuando fallan los radares y el receptor.
async function buscarAvio(ruta) {
  if (process.env.AVIOADSB_ENABLED !== "1") return [];
  try {
    const d = await pedirJson("https://avioadsb.org/v1/" + ruta, 2500);
    const demora = Math.max(0, (Date.now() - d.now) / 1000);
    return d.ac.map(a => ({
      ...a, _fuente: "AvioADSB", seen_pos: demora + Number(a.seen_pos ?? a.seen ?? Infinity),
    })).filter(posicionValida);
  } catch { return []; }
}

async function receptorPropio() {
  const url = process.env.ADSB_RECEIVER_URL;
  if (!url) return [];
  try {
    const d = await pedirJson(url, 1500);
    const demora = Math.max(0, Date.now() / 1000 - Number(d.now));
    return d.aircraft.filter(a => posicionValida(a) && a.seen_pos != null &&
      demora + Number(a.seen_pos) <= 45).map(a => ({
        hex: a.hex, flight: a.flight, r: a.r, t: a.t, lat: a.lat, lon: a.lon,
        alt_baro: a.alt_baro ?? a.altitude, gs: a.gs ?? a.speed, track: a.track,
        seen_pos: Math.round(demora + Number(a.seen_pos)), _fuente: "receptor",
      }));
  } catch { return []; }
}

function avionOpenSky(s) {
  if (!Array.isArray(s) || s[5] == null || s[6] == null) return null;
  return {
    hex: limpiar(s[0]), flight: limpiar(s[1]), r: "", t: "",
    lon: Number(s[5]), lat: Number(s[6]),
    alt_baro: s[7] == null ? null : Math.round(Number(s[7]) * 3.28084),
    gs: s[9] == null ? null : Number(s[9]) * 1.94384,
    track: s[10] == null ? null : Number(s[10]),
    _contacto: Number(s[3] ?? s[4]) || 0,
  };
}

// OpenSky no permite buscar por indicativo: hay que bajar el estado mundial.
// El anónimo cuesta 4 créditos y ofrece 400 por día, por eso el resultado se
// comparte quince minutos entre todas las búsquedas de esta instancia.
async function buscarOpenSky(clave, porHex) {
  if (process.env.OPENSKY_LICENSED !== "1") return null;
  try {
    if (!OPEN_SKY.instante || Date.now() - OPEN_SKY.instante > 15 * 60 * 1000) {
      if (!OPEN_SKY_PEDIDO) {
        OPEN_SKY_PEDIDO = pedirJson("https://opensky-network.org/api/states/all", 3000)
          .then((d) => { OPEN_SKY = { instante: Date.now(), estados: Array.isArray(d && d.states) ? d.states : [] }; })
          .finally(() => { OPEN_SKY_PEDIDO = null; });
      }
      await OPEN_SKY_PEDIDO;
    }
    const estado = OPEN_SKY.estados.find(s => normalizar(s?.[porHex ? 0 : 1]) === clave);
    let a = avionOpenSky(estado);
    if (!posicionValida(a)) return null;
    const indicativo = normalizar(a.flight);
    const edad = Math.max(0, Math.round(Date.now() / 1000 - a._contacto));
    if (edad > 20 * 60) return null;
    if (edad > 45) a = { ...proyectar(a, edad), _calidad: "estimada", _edad: edad };
    else a = { ...a, _calidad: "real", _edad: edad };
    a._fuente = "opensky";
    try {
      const d = await pedirJson("https://api.adsbdb.com/v0/aircraft/" + encodeURIComponent(a.hex) +
                                "?callsign=" + encodeURIComponent(indicativo), 1500);
      const ac = d && d.response && d.response.aircraft;
      const rt = d && d.response && d.response.flightroute;
      if (ac) { a.r = limpiar(ac.registration); a.t = limpiar(ac.icao_type); }
      if (rt && rt.origin && rt.destination) {
        const ori = limpiar(rt.origin.iata_code).toUpperCase();
        const des = limpiar(rt.destination.iata_code).toUpperCase();
        if (ori.length === 3 && des.length === 3) RUTAS.set(indicativo, ori + "|" + des);
      }
    } catch (e) { /* la posición sirve aunque falten los metadatos */ }
    return a;
  } catch (e) {
    return null;
  }
}

// La base de rutas esta partida en carpetas por las dos primeras letras del
// indicativo. Devuelve "ORI|DES" en IATA, o "|" si no esta.
async function buscarRuta(cs) {
  if (RUTAS.has(cs)) return RUTAS.get(cs);
  if (Date.now() < SIN_RUTA.get(cs)) return "|";
  let par = "|";
  try {
    const d = await pedirJson(
      "https://vrs-standing-data.adsb.lol/routes/" + cs.slice(0, 2) + "/" + cs + ".json",
      1800
    );
    const iata = String(d._airport_codes_iata || "")
      .split("-")
      .map((x) => x.trim().toUpperCase())
      .filter((x) => x.length === 3);
    // Con escalas vienen tres o mas: interesan las puntas.
    if (iata.length >= 2) par = iata[0] + "|" + iata[iata.length - 1];
  } catch (e) {
    /* queda sin ruta: no es un error, hay vuelos que no estan en la base */
  }
  if (par === "|") {
    try {
      const d = await pedirJson("https://api.adsbdb.com/v0/callsign/" + encodeURIComponent(cs), 1800);
      const rt = d && d.response && d.response.flightroute;
      const ori = limpiar(rt && rt.origin && rt.origin.iata_code).toUpperCase();
      const des = limpiar(rt && rt.destination && rt.destination.iata_code).toUpperCase();
      if (ori.length === 3 && des.length === 3) {
        par = ori + "|" + des;
        const coords = {
          oriLat: Number(rt.origin.latitude), oriLon: Number(rt.origin.longitude),
          desLat: Number(rt.destination.latitude), desLon: Number(rt.destination.longitude),
        };
        if (Object.values(coords).every(Number.isFinite)) RUTA_COORDS.set(cs, coords);
      }
    } catch (e) { /* sigue sin ruta */ }
  }
  if (RUTAS.size >= RUTAS_MAX) { RUTAS.clear(); RUTA_COORDS.clear(); }
  if (par === "|") {
    if (SIN_RUTA.size >= RUTAS_MAX) SIN_RUTA.clear();
    SIN_RUTA.set(cs, Date.now() + 60000);
  } else RUTAS.set(cs, par);
  return par;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  res.setHeader("Content-Type", "text/plain; charset=utf-8");

  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  const dist = Math.min(250, Math.max(15, Math.round(Number(req.query.dist) || 80)));
  // Cuantos aviones como mucho. La placa guarda 32 (RADAR_MAX_AVIONES).
  const tope = Math.min(48, Math.max(1, Math.round(Number(req.query.n) || 32)));
  // Solo vuelos de aerolinea. Sin esto, arriba de un aeropuerto grande la
  // mitad de lo que vuela son avionetas y aviones de instruccion: ocupan
  // lugar, no tienen ruta ni horario, y sus tarjetas salen casi vacias.
  const soloAerolineas = req.query.com === "1";
  const compacto = req.query.compacto === "1";
  // Un vuelo que el cliente pidio seguir. Se lo busca por su indicativo y se
  // lo agrega al lote aunque este fuera del circulo o aunque el filtro lo
  // hubiera dejado afuera: si alguien pide seguir un vuelo a Panama, a los
  // diez minutos ya salio del alcance del radar y es justo cuando lo quiere
  // ver.
  const solicitado = String(req.query.sigo || "").toUpperCase();
  const entrada = solicitado === "LA4090" ? "ARE4090" : solicitado;
  const porHex = entrada.startsWith("@"), porRegistro = entrada.startsWith("!");
  const fijo = porHex || porRegistro;
  const opciones = req.query.opciones === "1";
  if ((porHex && !/^@[0-9A-F]{6}$/.test(entrada)) ||
      (porRegistro && !/^![A-Z0-9-]{2,7}$/.test(entrada))) {
    return res.status(400).send("#1 0 0 error 0\n");
  }
  const sigoCrudo = entrada.replace(/[^A-Z0-9-]/g, "").slice(0, 9);
  const sigo = sigoCrudo.replace(/[^A-Z0-9]/g, "");
  // Explorar candidatos nunca debe activar el proveedor de pago.
  const equipo = opciones || porHex || req.query.auto === "1" ? "" : normalizarEquipo(req.query.dev);
  // Minutos que hay que sumarle al UTC para la hora local del equipo.
  const tz = Math.min(840, Math.max(-720, Math.round(Number(req.query.tz) || 0)));

  const hayCentro = Number.isFinite(lat) && Number.isFinite(lon);
  if (!hayCentro && !sigo) {
    res.status(400).send("#1 0 0 error 0\n");
    return;
  }

  // La placa corta a los 25 s. Reservar tiempo para rutas, respuesta y TLS.
  const limite = Date.now() + 12500;
  let recepcion;
  const receptor = () => recepcion ??= receptorPropio();
  const fuentes = [
    ["https://opendata.adsb.fi/api/v3/lat/" + lat + "/lon/" + lon + "/dist/" + dist, "adsb.fi", 4000],
    ["https://api.adsb.lol/v2/lat/" + lat + "/lon/" + lon + "/dist/" + dist, "adsb.lol", 4000],
  ];

  let lista = [], fuente = "busqueda";
  if (hayCentro) {
    const consultarZona = async ([url, nombre, ms]) => {
      const data = await pedirJson(url, ms);
      const aviones = data?.ac || data?.aircraft;
      if (!Array.isArray(aviones)) throw new Error("respuesta invalida");
      return { nombre, aviones };
    };
    const sirve = a => posicionValida(a) && (!soloAerolineas || claveDeRuta(limpiar(a.flight)));
    const buenas = [];
    if (compacto) {
      // Reservar el cupo diario de la segunda red para huecos de cobertura.
      // El vuelo fijado tiene su propia búsqueda global más abajo.
      for (const red of fuentes) {
        try {
          const resultado = await consultarZona(red);
          buenas.push(resultado);
          if (resultado.aviones.some(sirve)) break;
        } catch { /* probar la siguiente */ }
      }
    } else {
      const respuestas = await Promise.allSettled(fuentes.map(consultarZona));
      for (const r of respuestas) if (r.status === "fulfilled") buenas.push(r.value);
    }
    if (!buenas.some(red => red.aviones.some(sirve))) {
      const aviones = (await receptor()).filter(a => distanciaKm(lat, lon, a.lat, a.lon) <= dist * 1.852);
      if (aviones.length) buenas.push({ nombre: "receptor", aviones });
      // Si hay un vuelo fijado, reservar la consulta para su identidad global.
      if (!sigo && !aviones.some(sirve)) {
        const radio = Math.min(dist, 100);
        const zona = await buscarAvio("point/" + lat + "/" + lon + "/" + radio);
        if (zona.length) buenas.push({ nombre: "AvioADSB", aviones: zona });
      }
    }
    if (!buenas.length && !sigo) {
      res.status(502).send("#1 " + Math.floor(Date.now() / 1000) + " " + tz + " caido 0\n");
      return;
    }
    const unicos = new Map();
    for (const { aviones } of buenas) {
      for (const a of aviones) {
        if (!posicionValida(a)) continue;
        const clave = normalizar(a.hex) || normalizar(a.flight) + ":" + a.lat + ":" + a.lon;
        const anterior = unicos.get(clave);
        if (!anterior || (a.seen_pos ?? Infinity) < (anterior.seen_pos ?? Infinity)) unicos.set(clave, a);
      }
    }
    lista = [...unicos.values()];
    fuente = buenas.map((r) => r.nombre).join("+") || "busqueda";
  }

  // Los que no reportan posicion no se pueden dibujar. Los mas cercanos
  // primero: si sobran, los que se cortan son los del borde del alcance.
  let candidatos = lista
    // Un vuelo de linea se reconoce por la forma del indicativo: tres letras
    // de aerolinea y un numero (ARG1885). Una avioneta manda su matricula
    // (LVS100) o no manda nada.
    .filter((a) => !soloAerolineas || claveDeRuta(limpiar(a.flight)))
    .sort((a, b) => (a.dst ?? distanciaKm(lat, lon, a.lat, a.lon) / 1.852) -
                    (b.dst ?? distanciaKm(lat, lon, b.lat, b.lon) / 1.852));

  // Con el filtro puesto se buscan mas de los que se van a mandar, porque
  // abajo se cae otra tanda: la de los que tienen pinta de vuelo de linea
  // pero no tienen ruta.
  candidatos = candidatos.slice(0, soloAerolineas ? tope * 2 : tope);

  // Las rutas, todas de una. Las que ya estan en cache no salen a la red.
  const claves = [...new Set(candidatos.map((a) => claveDeRuta(limpiar(a.flight))).filter(Boolean))];
  const rutas = new Map();
  const rutasZona = Promise.all(
    claves.map(async (cs) => { rutas.set(cs, await buscarRuta(cs)); })
  );

  // El que se sigue, aunque no este en el circulo.
  let seguido = null;
  let aliasSeguido = false, excluirGratis = false;
  const fuenteZona = fuente;
  let alternativas = [];
  if (sigo) {
    const latam = opciones && !fijo && /^LA\d{1,4}[A-Z]?$/.test(sigo)
      ? ["TAM", "LAN", "ARE"].map(prefijo => prefijo + sigo.slice(2)) : [];
    const coincide = (a) => porHex ? normalizar(a.hex) === sigo :
      porRegistro ? normalizar(a.r) === sigo :
      normalizar(a.flight) === sigo || latam.includes(normalizar(a.flight)) || normalizar(a.r) === sigo;
    seguido = lista.find(coincide);
    if (!seguido || opciones) {
      const busquedas = [];
      if (porHex) busquedas.push(["hex", sigo]);
      else {
        if (latam.length) {
          for (const cs of latam) busquedas.push(["callsign", cs]);
        } else if (!porRegistro && !sigoCrudo.includes("-")) busquedas.push(["callsign", sigo]);
        if (porRegistro || !claveDeRuta(sigo) || opciones && sigoCrudo.includes("-")) {
          const registros = new Set([sigoCrudo]);
          if (!sigoCrudo.includes("-")) {
            if (sigo.length === 5 || sigo.length === 6) registros.add(sigo.slice(0, 2) + "-" + sigo.slice(2));
            if (sigo.length === 5) registros.add(sigo.slice(0, 1) + "-" + sigo.slice(1));
          }
          for (const reg of registros) busquedas.push(["registration", reg]);
        }
      }
      let encontrados = await buscarEnRedes(busquedas, coincide, opciones, limite);
      if (!encontrados.length) encontrados = (await receptor()).filter(coincide);
      if (!encontrados.length && !seguido && Date.now() < limite + 1500) {
        const tipo = porHex ? "hex" : porRegistro || sigoCrudo.includes("-") || !claveDeRuta(sigo)
          ? "reg" : "callsign";
        encontrados = (await buscarAvio(tipo + "/" + encodeURIComponent(latam[0] || sigoCrudo))).filter(coincide);
        // El respaldo puede repetir una señal de hace varios segundos.
        // Si ya teníamos esa posición o una posterior, mantener la estimación.
        const ultima = !opciones && ULTIMAS.get(sigo);
        if (ultima) {
          const a = ultima.avion;
          const edad = (Date.now() - ultima.instante) / 1000 + Number(a._edad ?? a.seen_pos ?? 0);
          encontrados = encontrados.filter(b => !a.hex || normalizar(a.hex) !== normalizar(b.hex) ||
            (b.seen_pos < edad && (b.lat !== a.lat || b.lon !== a.lon || b.seen_pos < edad - 1)));
        }
      }
      if (encontrados.length) {
        encontrados = encontrados.slice(0, opciones ? tope : 1);
        [seguido, ...alternativas] = encontrados;
      }
    }
    if (!seguido) {
      const entrada = ULTIMAS.get(sigo) || (!opciones && await leerIdentidadPublica(sigo).catch(() => null));
      const anterior = entrada && Date.now() - entrada.instante < 1800000 ? entrada.avion : null;
      const porMatricula = porRegistro || (!porHex && (sigoCrudo.includes("-") || !claveDeRuta(sigo)));
      const identidad = porMatricula ? await identificarMatricula(sigoCrudo, anterior) :
        porHex || opciones ? null : anterior;
      if (identidad) {
        const mismo = a => (req.query.auto !== "1" || fijo || !normalizar(a.flight) || normalizar(a.flight) === sigo) &&
          normalizar(a.hex) === normalizar(identidad.hex) && !!normalizar(a.hex) &&
          (!a.r || !identidad.r || normalizar(a.r) === normalizar(identidad.r));
        const pistas = [];
        if (identidad.hex) pistas.push(["hex", identidad.hex]);
        if (!porMatricula && identidad.r) pistas.push(["registration", identidad.r]);
        seguido = lista.find(mismo) || (await receptor()).find(mismo) ||
          (await buscarEnRedes(pistas, mismo, false, limite))[0];
        if (!seguido && identidad.hex && Date.now() < limite)
          seguido = await buscarOpenSky(normalizar(identidad.hex), true);
        if (seguido && mismo(seguido)) {
          seguido = { ...seguido, r: seguido.r || identidad.r, t: seguido.t || identidad.t };
          aliasSeguido = !porMatricula && normalizar(seguido.flight) !== sigo;
        } else seguido = null;
      }
      if (!seguido && !porMatricula && Date.now() < limite) seguido = await buscarOpenSky(sigo, porHex);
    }
    await rutasZona;
    if (seguido) {
      fuente = seguido._fuente || fuente;
      const vuelos = new Set([seguido, ...alternativas].map(a => claveDeRuta(limpiar(a.flight))));
      await Promise.all([...vuelos].map(async cs => {
        if (cs && !rutas.has(cs)) rutas.set(cs, await buscarRuta(cs));
      }));
    }
    if (!seguido && !opciones) {
      const estimada = ultimaEstimada(sigo);
      if (estimada && (!fijo || coincide(estimada))) seguido = estimada;
    }
    // LA8193 de AEP a GRU puede transmitir TAM8193 por ADS-B. Verificar la
    // ruta antes de asociarlos: el numero solo no identifica un vuelo.
    if (!seguido && !fijo && sigo === "LAN8193" && await buscarRuta("TAM8193") === "AEP|GRU") {
      [seguido] = await buscarEnRedes([["callsign", "TAM8193"]], a => normalizar(a.flight) === "TAM8193", false, limite);
      if (seguido) { aliasSeguido = true; fuente = seguido._fuente; rutas.set("TAM8193", "AEP|GRU"); }
    }
    // Que una red ADS-B no publique las coordenadas no significa que el vuelo
    // no exista. Si la base conoce su itinerario, devolverlo igualmente con la
    // posicion vacia: la web puede distinguir "vuelo encontrado" de "codigo
    // incorrecto", y el firmware lo ignora hasta que aparezca una posicion.
    if (!seguido && !fijo) {
      const ruta = claveDeRuta(sigo) ? await buscarRuta(sigo) : "|";
      if (ruta !== "|") {
        seguido = { hex: "", flight: sigo, r: "", t: "" };
        rutas.set(sigo, ruta);
        fuente = "itinerario";
      }
    }
    // Una vez elegido el proveedor para este vuelo queda bloqueado durante
    // toda la sesión. Si se usa FR24 se reemplaza el objeto entero: no se
    // conserva ni ruta, ni matrícula, ni horarios de las fuentes gratuitas.
    if (equipo) {
      try {
        const [plan, bloqueo] = await Promise.all([
          leerPlan(equipo),
          leerBloqueoFuente(equipo, sigo),
        ]);
        const activo = planEstaActivo(plan);
        const disponible = proveedorListo();
        const fuenteElegida = elegirFuenteExclusiva({
          bloqueo,
          gratisCompleto: vueloGratisCompleto(seguido, rutas),
          proActivo: activo,
          proveedorDisponible: disponible,
        });
        if (!bloqueo && fuenteElegida === "free")
          await guardarBloqueoFuente(equipo, sigo, "free");
        if (fuenteElegida === "fr24") {
          excluirGratis = bloqueo === "fr24";
          if (!activo || !disponible) {
            seguido = null; // nunca caer a una fuente distinta a mitad del vuelo
            fuente = "pro-no-disponible";
          } else {
            const resultado = await obtenerVueloFr24({
              equipo, consulta: sigoCrudo || sigo, esVuelo: !porRegistro && Boolean(claveDeRuta(sigo)),
              plan, tzMinutos: tz,
            });
            if (resultado.avion && (!fijo || coincide(resultado.avion))) {
              seguido = resultado.avion;
              excluirGratis = true;
              aliasSeguido = false;
              fuente = "flightradar24";
              if (!bloqueo) await guardarBloqueoFuente(equipo, sigo, "fr24");
            } else if (bloqueo === "fr24") {
              seguido = null;
              fuente = "flightradar24-sin-datos";
            }
          }
        }
      } catch (e) {
        // El sistema Pro siempre falla cerrado. La ruta gratis sigue normal
        // sólo si todavía no había un bloqueo que obligara a usar FR24.
        const bloqueo = await leerBloqueoFuente(equipo, sigo).catch(() => null);
        if (excluirGratis || bloqueo === "fr24") {
          excluirGratis = true;
          seguido = null;
        }
      }
    }

    if (seguido && seguido.lat != null && seguido.lon != null) {
      seguido._calidad = seguido._calidad || "real";
      seguido._fuente = seguido._fuente || fuente;
      seguido._edad = Number.isFinite(Number(seguido._edad)) ? Number(seguido._edad) : Math.round(Number(seguido.seen_pos) || 0);
      // Los datos pagos no entran al cache público compartido: además de
      // mezclar fuentes, eso los redistribuiría a equipos sin Pro.
      if (!opciones && seguido._fuente !== "flightradar24" && seguido._calidad !== "estimada") {
        recordar(seguido, seguido._fuente, [seguido.flight, seguido.r, seguido.hex, sigo]);
        const ahora = Date.now();
        if (ahora - (IDENTIDAD_REMOTA.get(sigo) || 0) > 15 * 60 * 1000) {
          IDENTIDAD_REMOTA.set(sigo, ahora);
          if (IDENTIDAD_REMOTA.size > ULTIMAS_MAX) IDENTIDAD_REMOTA.delete(IDENTIDAD_REMOTA.keys().next().value);
          await guardarIdentidadPublica(sigo, {
            avion: seguido, instante: ahora,
          }).catch(() => { IDENTIDAD_REMOTA.delete(sigo); });
        }
      }
    }
  }

  // El filtro fino: sin ruta conocida no es un vuelo de linea. Es lo que saca
  // a los militares y a los de trabajo aereo, que tienen indicativo con forma
  // de aerolinea (FAG532) pero no salen ni llegan a ningun lado publicado, y
  // cuya tarjeta quedaria vacia.
  await rutasZona;
  let utiles = (soloAerolineas
    ? candidatos.filter((a) => {
        const cs = claveDeRuta(limpiar(a.flight));
        return cs && rutaConocida(a, rutas) !== "|";
      })
    : candidatos).slice(0, tope);

  // El vuelo seguido no depende de que la base de rutas conozca su itinerario.
  // El seguido va primero y desplaza al ultimo si el lote esta lleno.
  if (opciones && sigo) utiles = alternativas;
  if (excluirGratis) utiles = utiles.filter((a) => normalizar(a.flight) !== sigo && normalizar(a.r) !== sigo);
  if (seguido) utiles = [seguido, ...utiles.filter((a) => !seguido.hex || normalizar(a.hex) !== normalizar(seguido.hex))].slice(0, tope);

  let extra = "";
  if (req.query.auto === "1" && sigo) {
    // El primer avión sólo pertenece al seguimiento si el encabezado lo confirma.
    const real = seguido && seguido._calidad !== "estimada" && posicionValida(seguido);
    const suelo = real && (seguido.alt_baro === "ground" || seguido.alt === "ground" || seguido.on_ground === true);
    const estado = !real ? "-" : suelo ? "G" : altitud(seguido) > 0 ? "A" : "?";
    const destino = rutaConocida(seguido, rutas).split("|")[1];
    const wx = real && destino ? await metar(destino) : "";
    extra = " ~" + estado + wx;
  }
  const lineas = utiles.map((a) => {
    // El configurador puede perder la señal entre elegir y la primera
    // actualización. Conservar sólo claves físicas, sin fijar un indicativo
    // que podría pertenecer a varios candidatos.
    if (!compacto && !equipo && (opciones || !sigo) && posicionValida(a) &&
        a._fuente !== "flightradar24" && /^[0-9a-f]{6}$/i.test(a.hex))
      recordar(a, a._fuente || fuenteZona, [a.r, a.hex]);
    const vuelo = limpiar(a.flight).replace(/^@+$/, "");
    const matricula = limpiar(a.r);
    const ruta = rutaConocida(a, rutas);
    const datos = [
      limpiar(a.hex),
      (aliasSeguido && a === seguido ? sigo : vuelo) || matricula || limpiar(a.hex),
      matricula,
      limpiar(a.t),
      entero(a.lat, 10000),
      entero(a.lon, 10000),
      altitud(a),
      entero(a.gs),
      entero(a.track),
      ruta,                        // ya son dos campos: "ORI|DES"
    ];
    if (compacto && a._fuente !== "flightradar24")
      return datos.join("|") + (a._calidad === "estimada" ? "|estimada" : "");
    return [
      ...datos,
      a._calidad || (a.lat != null && a.lon != null ? "real" : "ruta"),
      Math.max(0, Math.round(Number(a._edad) || Number(a.seen_pos) || 0)),
      limpiar(a._fuente || (a === seguido ? fuente : fuenteZona)),
      limpiar(a._dep),
      limpiar(a._arr),
      entero(a._vueloMin),
      entero(a._faltaMin),
    ].join("|");
  });

  // El mismo tiempo de cache que /api/sky: la placa pide cada quince o veinte
  // segundos y no tiene sentido castigar a las fuentes por eso.
  res.setHeader("Cache-Control", (equipo || req.query.auto === "1") && sigo ? "private, no-store" : "s-maxage=12, stale-while-revalidate=45");
  res.status(200).send(
    "#1 " + Math.floor(Date.now() / 1000) + " " + tz + " " + fuente + " " + lineas.length + extra + "\n" +
    lineas.join("\n") + (lineas.length ? "\n" : "")
  );
}
