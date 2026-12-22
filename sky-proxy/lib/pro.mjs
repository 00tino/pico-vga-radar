const PREFIJO = "pico-radar";

export function normalizarEquipo(valor) {
  const id = String(valor || "").trim().toUpperCase();
  return /^[0-9A-F]{16}$/.test(id) ? id : "";
}

export function normalizarVuelo(valor) {
  return String(valor || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12);
}

export function almacenamientoListo(env = process.env) {
  return Boolean(env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN);
}

export function proveedorListo(env = process.env) {
  return env.PRO_SYSTEM_ENABLED === "1" &&
    env.FR24_LEGAL_APPROVED === "1" &&
    Boolean(env.FR24_API_TOKEN) &&
    almacenamientoListo(env);
}

export function elegirFuenteExclusiva({ bloqueo, gratisCompleto, proActivo, proveedorDisponible }) {
  if (bloqueo === "free" || bloqueo === "fr24") return bloqueo;
  if (gratisCompleto) return "free";
  if (proActivo && proveedorDisponible) return "fr24";
  return "none";
}

export function intervaloAdaptativoSegundos({ minutosRestantes, altitud, velocidadVertical }) {
  const falta = Number(minutosRestantes);
  if (Number.isFinite(falta)) {
    if (falta <= 30) return 60;
    if (falta <= 90) return 180;
    if (falta <= 180) return 300;
    return 900;
  }
  const alt = Number(altitud);
  const vs = Math.abs(Number(velocidadVertical));
  if ((Number.isFinite(alt) && alt < 12000) || vs >= 1000) return 120;
  return 900;
}

function clave(...partes) {
  return [PREFIJO, ...partes].join(":");
}

async function redis(comando, env = process.env) {
  if (!almacenamientoListo(env)) throw new Error("pro_storage_not_configured");
  const respuesta = await fetch(env.UPSTASH_REDIS_REST_URL.replace(/\/$/, ""), {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.UPSTASH_REDIS_REST_TOKEN,
      "content-type": "application/json",
    },
    body: JSON.stringify(comando),
    signal: AbortSignal.timeout(5000),
  });
  if (!respuesta.ok) throw new Error("pro_storage_http_" + respuesta.status);
  const cuerpo = await respuesta.json();
  if (cuerpo.error) throw new Error("pro_storage_error");
  return cuerpo.result;
}

function enteroAcotado(valor, defecto, minimo, maximo) {
  const n = Math.round(Number(valor));
  return Number.isFinite(n) ? Math.min(maximo, Math.max(minimo, n)) : defecto;
}

export function normalizarPlan(plan = {}) {
  const expiresAt = plan.expiresAt ? new Date(plan.expiresAt).toISOString() : null;
  return {
    active: plan.active === true,
    expiresAt,
    flightsPerDay: enteroAcotado(plan.flightsPerDay, 5, 1, 100),
    creditsPerMonth: enteroAcotado(plan.creditsPerMonth, 30000, 100, 10000000),
  };
}

export function planEstaActivo(plan, ahora = Date.now()) {
  if (!plan || plan.active !== true) return false;
  if (!plan.expiresAt) return true;
  const vence = Date.parse(plan.expiresAt);
  return Number.isFinite(vence) && vence > ahora;
}

export async function leerPlan(equipo, env = process.env) {
  const id = normalizarEquipo(equipo);
  if (!id || !almacenamientoListo(env)) return null;
  const crudo = await redis(["GET", clave("plan", id)], env);
  if (!crudo) return null;
  try { return normalizarPlan(JSON.parse(crudo)); }
  catch { return null; }
}

export async function guardarPlan(equipo, plan, env = process.env) {
  const id = normalizarEquipo(equipo);
  if (!id) throw new Error("invalid_device_id");
  const limpio = normalizarPlan(plan);
  await redis(["SET", clave("plan", id), JSON.stringify(limpio)], env);
  return limpio;
}

export async function leerBloqueoFuente(equipo, vuelo, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f || !almacenamientoListo(env)) return null;
  const valor = await redis(["GET", clave("source", id, f)], env);
  return valor === "free" || valor === "fr24" ? valor : null;
}

export async function guardarBloqueoFuente(equipo, vuelo, fuente, ttl = 30 * 3600, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f || !["free", "fr24"].includes(fuente)) return false;
  await redis(["SET", clave("source", id, f), fuente, "EX", ttl], env);
  return true;
}

export async function leerIdentidadPublica(vuelo, env = process.env) {
  const f = normalizarVuelo(vuelo);
  if (!f || !almacenamientoListo(env)) return null;
  const crudo = await redis(["GET", clave("identity", f)], env);
  if (!crudo) return null;
  try { return JSON.parse(crudo); }
  catch { return null; }
}

export async function guardarIdentidadPublica(vuelo, dato, ttl = 30 * 60, env = process.env) {
  const f = normalizarVuelo(vuelo);
  if (!f || !dato || !almacenamientoListo(env)) return false;
  await redis(["SET", clave("identity", f), JSON.stringify(dato), "EX", ttl], env);
  return true;
}

export async function leerCacheVuelo(equipo, vuelo, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f || !almacenamientoListo(env)) return null;
  const crudo = await redis(["GET", clave("fr24", id, f)], env);
  if (!crudo) return null;
  try { return JSON.parse(crudo); }
  catch { return null; }
}

export async function guardarCacheVuelo(equipo, vuelo, dato, ttl, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f) return false;
  await redis(["SET", clave("fr24", id, f), JSON.stringify(dato), "EX", Math.max(30, ttl)], env);
  return true;
}

export async function leerMetadataVuelo(equipo, vuelo, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f || !almacenamientoListo(env)) return null;
  const crudo = await redis(["GET", clave("fr24-meta", id, f)], env);
  if (!crudo) return null;
  try { return JSON.parse(crudo); }
  catch { return null; }
}

export async function guardarMetadataVuelo(equipo, vuelo, dato, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f || !dato) return false;
  await redis(["SET", clave("fr24-meta", id, f), JSON.stringify(dato), "EX", 30 * 3600], env);
  return true;
}

function segundosHastaFinDelDia() {
  const ahora = new Date();
  const fin = Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate() + 1);
  return Math.max(60, Math.ceil((fin - ahora.getTime()) / 1000));
}

function segundosHastaFinDelMes() {
  const ahora = new Date();
  const fin = Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth() + 1, 1);
  return Math.max(60, Math.ceil((fin - ahora.getTime()) / 1000));
}

function periodoDia() { return new Date().toISOString().slice(0, 10); }
function periodoMes() { return new Date().toISOString().slice(0, 7); }

export async function registrarVueloDelDia(equipo, vuelo, limite, env = process.env) {
  const id = normalizarEquipo(equipo), f = normalizarVuelo(vuelo);
  if (!id || !f) return { ok: false, used: 0 };
  const script = "local s=redis.call('GET',KEYS[1]); if s then return tonumber(redis.call('GET',KEYS[2]) or '0') end; " +
    "local n=redis.call('INCR',KEYS[2]); if n==1 then redis.call('EXPIRE',KEYS[2],ARGV[2]) end; " +
    "if n>tonumber(ARGV[1]) then redis.call('DECR',KEYS[2]); return -1 end; " +
    "redis.call('SET',KEYS[1],'1','EX',ARGV[2]); return n";
  const ttl = segundosHastaFinDelDia();
  const usado = Number(await redis(["EVAL", script, 2,
    clave("seen", id, periodoDia(), f), clave("flights", id, periodoDia()), String(limite), String(ttl)], env));
  return { ok: usado >= 0, used: Math.max(0, usado) };
}

export async function reservarCreditos(equipo, cantidad, limite, env = process.env) {
  const id = normalizarEquipo(equipo);
  if (!id) return { ok: false, used: 0 };
  const script = "local n=redis.call('INCRBY',KEYS[1],ARGV[1]); if n==tonumber(ARGV[1]) then redis.call('EXPIRE',KEYS[1],ARGV[3]) end; " +
    "if n>tonumber(ARGV[2]) then redis.call('DECRBY',KEYS[1],ARGV[1]); return -1 end; return n";
  const usado = Number(await redis(["EVAL", script, 1, clave("credits", id, periodoMes()),
    String(cantidad), String(limite), String(segundosHastaFinDelMes())], env));
  return { ok: usado >= 0, used: Math.max(0, usado) };
}

export async function devolverCreditos(equipo, cantidad, env = process.env) {
  const id = normalizarEquipo(equipo);
  if (!id || cantidad <= 0) return;
  const script = "local n=tonumber(redis.call('GET',KEYS[1]) or '0'); local d=math.min(n,tonumber(ARGV[1])); return redis.call('DECRBY',KEYS[1],d)";
  await redis(["EVAL", script, 1, clave("credits", id, periodoMes()), String(cantidad)], env);
}

export async function leerUso(equipo, env = process.env) {
  const id = normalizarEquipo(equipo);
  if (!id || !almacenamientoListo(env)) return { flightsToday: 0, creditsThisMonth: 0 };
  const [vuelos, creditos] = await Promise.all([
    redis(["GET", clave("flights", id, periodoDia())], env),
    redis(["GET", clave("credits", id, periodoMes())], env),
  ]);
  return { flightsToday: Number(vuelos) || 0, creditsThisMonth: Number(creditos) || 0 };
}
