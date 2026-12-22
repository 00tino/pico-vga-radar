import {
  devolverCreditos,
  guardarCacheVuelo,
  guardarMetadataVuelo,
  intervaloAdaptativoSegundos,
  leerCacheVuelo,
  leerMetadataVuelo,
  registrarVueloDelDia,
  reservarCreditos,
} from "./pro.mjs";

const BASE = "https://fr24api.flightradar24.com/api";

function primero(...valores) {
  return valores.find((v) => v !== undefined && v !== null && v !== "") ?? "";
}

function epoch(valor) {
  if (valor == null || valor === "") return 0;
  const numero = Number(valor);
  if (Number.isFinite(numero)) return numero > 1e12 ? Math.round(numero / 1000) : Math.round(numero);
  const fecha = Date.parse(valor);
  return Number.isFinite(fecha) ? Math.round(fecha / 1000) : 0;
}

function horaLocal(epochSegundos, tzMinutos) {
  if (!epochSegundos) return "";
  const fecha = new Date((epochSegundos + tzMinutos * 60) * 1000);
  const ahora = Math.floor(Date.now() / 1000) + tzMinutos * 60;
  const dia = Math.floor((epochSegundos + tzMinutos * 60) / 86400) - Math.floor(ahora / 86400);
  const hh = String(fecha.getUTCHours()).padStart(2, "0");
  const mm = String(fecha.getUTCMinutes()).padStart(2, "0");
  return hh + ":" + mm + (dia ? (dia > 0 ? "+" + dia : String(dia)) : "");
}

async function pedir(path, parametros, env) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(parametros)) if (v !== "" && v != null) url.searchParams.set(k, String(v));
  const respuesta = await fetch(url, {
    headers: {
      accept: "application/json",
      "accept-version": "v1",
      authorization: "Bearer " + env.FR24_API_TOKEN,
    },
    signal: AbortSignal.timeout(9000),
  });
  if (!respuesta.ok) throw new Error("fr24_http_" + respuesta.status);
  return respuesta.json();
}

function filtroPara(consulta, esVuelo) {
  return esVuelo ? { callsigns: consulta } : { registrations: consulta };
}

async function resumen(fr24Id, env) {
  if (!fr24Id) return null;
  try {
    const cuerpo = await pedir("/flight-summary/full", { flight_ids: fr24Id, limit: 1 }, env);
    return Array.isArray(cuerpo && cuerpo.data) ? cuerpo.data[0] || null : null;
  } catch {
    return null;
  }
}

export function mapearVueloFr24(vivo, sumario, tzMinutos = 0) {
  if (!vivo || vivo.lat == null || vivo.lon == null) return null;
  const salida = epoch(primero(sumario && sumario.datetime_takeoff, sumario && sumario.actual_departure,
    sumario && sumario.first_seen));
  const llegada = epoch(primero(vivo.eta, sumario && sumario.datetime_landed,
    sumario && sumario.actual_arrival));
  const duracionInformada = Number(sumario && sumario.flight_time);
  const duracion = Number.isFinite(duracionInformada) && duracionInformada > 0
    ? Math.round(duracionInformada / 60)
    : (salida && llegada && llegada > salida ? Math.round((llegada - salida) / 60) : 0);
  const timestamp = epoch(vivo.timestamp);
  return {
    hex: String(primero(vivo.hex, sumario && sumario.hex, "")),
    flight: String(primero(vivo.callsign, vivo.flight, sumario && sumario.callsign, sumario && sumario.flight, "")),
    r: String(primero(vivo.reg, sumario && sumario.reg, "")),
    t: String(primero(vivo.type, sumario && sumario.type, "")),
    lat: Number(vivo.lat), lon: Number(vivo.lon),
    alt_baro: Number(vivo.alt) || 0,
    gs: Number(vivo.gspeed) || 0,
    track: Number(vivo.track),
    _origen: String(primero(vivo.orig_iata, sumario && sumario.orig_iata, "")),
    _destino: String(primero(vivo.dest_iata, sumario && sumario.dest_iata, "")),
    _dep: horaLocal(salida, tzMinutos),
    _arr: horaLocal(llegada, tzMinutos),
    _vueloMin: duracion,
    _faltaMin: llegada ? Math.max(0, Math.round((llegada - Date.now() / 1000) / 60)) : 0,
    _salida: salida, _eta: llegada, _timestamp: timestamp,
    _vspeed: Number(vivo.vspeed) || 0,
    _calidad: "real",
    _edad: timestamp ? Math.max(0, Math.round(Date.now() / 1000 - timestamp)) : 0,
    _fuente: "flightradar24",
    _fr24Id: String(vivo.fr24_id || ""),
  };
}

export async function obtenerVueloFr24({ equipo, consulta, esVuelo, plan, tzMinutos = 0, env = process.env }) {
  const cache = await leerCacheVuelo(equipo, consulta, env);
  if (cache) {
    const ahora = Math.floor(Date.now() / 1000);
    if (cache._salida != null) cache._dep = horaLocal(cache._salida, tzMinutos);
    cache._arr = horaLocal(cache._eta, tzMinutos);
    cache._faltaMin = cache._eta ? Math.max(0, Math.round((cache._eta - ahora) / 60)) : 0;
    if (cache._timestamp) cache._edad = Math.max(0, ahora - cache._timestamp);
    return { avion: cache, cache: true };
  }

  const diario = await registrarVueloDelDia(equipo, consulta, plan.flightsPerDay, env);
  if (!diario.ok) return { avion: null, reason: "daily_flight_limit" };

  const metadataGuardada = await leerMetadataVuelo(equipo, consulta, env);
  const costoVivo = Math.max(1, Number(env.FR24_LIVE_FULL_CREDITS) || 8);
  const costoResumen = metadataGuardada ? 0 : Math.max(1, Number(env.FR24_SUMMARY_FULL_CREDITS) || 8);
  // Se reserva el costo máximo antes de consultar para que dos Picos no
  // pasen juntas el límite mensual. Los valores quedan configurables porque
  // FR24 puede cambiar la tabla de créditos sin cambiar el endpoint.
  const reserva = await reservarCreditos(equipo, costoVivo + costoResumen, plan.creditsPerMonth, env);
  if (!reserva.ok) return { avion: null, reason: "monthly_credit_limit" };

  try {
    const cuerpo = await pedir("/live/flight-positions/full", { ...filtroPara(consulta, esVuelo), limit: 1 }, env);
    const vivo = Array.isArray(cuerpo && cuerpo.data) ? cuerpo.data[0] || null : null;
    if (!vivo) {
      await devolverCreditos(equipo, costoVivo + costoResumen - 1, env);
      return { avion: null, reason: "not_found" };
    }
    const sumario = metadataGuardada || await resumen(vivo.fr24_id, env);
    if (!metadataGuardada && sumario) await guardarMetadataVuelo(equipo, consulta, sumario, env);
    if (!metadataGuardada && !sumario) await devolverCreditos(equipo, costoResumen, env);
    const avion = mapearVueloFr24(vivo, sumario, tzMinutos);
    if (!avion) return { avion: null, reason: "incomplete_provider_response" };
    const restantes = avion._eta ? Math.round((avion._eta - Date.now() / 1000) / 60) : NaN;
    const ttl = intervaloAdaptativoSegundos({
      minutosRestantes: restantes,
      altitud: avion.alt_baro,
      velocidadVertical: avion._vspeed,
    });
    await guardarCacheVuelo(equipo, consulta, avion, ttl, env);
    return { avion, cache: false, nextUpdateSeconds: ttl };
  } catch (error) {
    await devolverCreditos(equipo, costoVivo + costoResumen, env);
    return { avion: null, reason: String(error && error.message || "provider_error") };
  }
}
