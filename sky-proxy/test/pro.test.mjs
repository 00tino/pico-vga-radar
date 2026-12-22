import test from "node:test";
import assert from "node:assert/strict";
import {
  elegirFuenteExclusiva,
  guardarIdentidadPublica,
  intervaloAdaptativoSegundos,
  leerIdentidadPublica,
  normalizarEquipo,
  planEstaActivo,
  proveedorListo,
} from "../lib/pro.mjs";
import { mapearVueloFr24, obtenerVueloFr24 } from "../lib/fr24.mjs";

test("FR24 sin datos opcionales conserva campos vacíos y calcula el día local", (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-01-02T01:00:00Z"));
  const a = mapearVueloFr24({ lat: 1, lon: 2, eta: "2026-01-02T04:00:00Z" }, null, -180);
  assert.equal(a._arr, "01:00+1");
  for (const k of ["hex", "flight", "r", "t", "_origen", "_destino"]) assert.equal(a[k], "");
});

test("un vuelo en caché se vuelve a calcular con el huso y el minuto del pedido", async (t) => {
  const ahora = Date.parse("2026-01-02T01:00:00Z");
  t.mock.method(Date, "now", () => ahora);
  const cache = mapearVueloFr24({ lat: 1, lon: 2, timestamp: ahora / 1000 - 5,
    eta: "2026-01-02T04:00:00Z" }, { datetime_takeoff: "2026-01-02T00:00:00Z" });
  Date.now.mock.mockImplementation(() => ahora + 60000);
  const env = { UPSTASH_REDIS_REST_URL: "https://redis", UPSTASH_REDIS_REST_TOKEN: "x" };
  t.mock.method(globalThis, "fetch", async () => Response.json({result:JSON.stringify(cache)}));
  const { avion } = await obtenerVueloFr24({ equipo: "0123ABCDEF456789", consulta: "ARG12", tzMinutos: -180, env });
  assert.equal(avion._dep, "21:00");
  assert.equal(avion._arr, "01:00+1");
  assert.equal(avion._faltaMin, 179);
  assert.equal(avion._edad, 65);
});

test("la fuente bloqueada nunca cambia", () => {
  assert.equal(elegirFuenteExclusiva({ bloqueo: "free", gratisCompleto: false, proActivo: true, proveedorDisponible: true }), "free");
  assert.equal(elegirFuenteExclusiva({ bloqueo: "fr24", gratisCompleto: true, proActivo: false, proveedorDisponible: false }), "fr24");
});

test("elige gratis completa y FR24 sólo como reemplazo completo", () => {
  assert.equal(elegirFuenteExclusiva({ bloqueo: null, gratisCompleto: true, proActivo: true, proveedorDisponible: true }), "free");
  assert.equal(elegirFuenteExclusiva({ bloqueo: null, gratisCompleto: false, proActivo: true, proveedorDisponible: true }), "fr24");
  assert.equal(elegirFuenteExclusiva({ bloqueo: null, gratisCompleto: false, proActivo: false, proveedorDisponible: true }), "none");
});

test("el proveedor falla cerrado", () => {
  const base = { PRO_SYSTEM_ENABLED: "1", FR24_LEGAL_APPROVED: "1", FR24_API_TOKEN: "x",
    UPSTASH_REDIS_REST_URL: "https://redis", UPSTASH_REDIS_REST_TOKEN: "x" };
  assert.equal(proveedorListo(base), true);
  assert.equal(proveedorListo({ ...base, FR24_LEGAL_APPROVED: "0" }), false);
  assert.equal(proveedorListo({ ...base, FR24_API_TOKEN: "" }), false);
});

test("valida equipo, vencimiento y frecuencia adaptativa", () => {
  assert.equal(normalizarEquipo("0123abcdef456789"), "0123ABCDEF456789");
  assert.equal(normalizarEquipo("RADAR-1234"), "");
  assert.equal(planEstaActivo({ active: true, expiresAt: "2099-01-01T00:00:00Z" }), true);
  assert.equal(planEstaActivo({ active: true, expiresAt: "2020-01-01T00:00:00Z" }), false);
  assert.equal(intervaloAdaptativoSegundos({ minutosRestantes: 20 }), 60);
  assert.equal(intervaloAdaptativoSegundos({ minutosRestantes: 70 }), 180);
  assert.equal(intervaloAdaptativoSegundos({ minutosRestantes: 150 }), 300);
  assert.equal(intervaloAdaptativoSegundos({ minutosRestantes: 500 }), 900);
});

test("persiste la identidad pública del avión con vencimiento", async () => {
  const anterior = globalThis.fetch;
  const env = { UPSTASH_REDIS_REST_URL: "https://redis", UPSTASH_REDIS_REST_TOKEN: "x" };
  const comandos = [];
  globalThis.fetch = async (_url, opciones) => {
    const comando = JSON.parse(opciones.body);
    comandos.push(comando);
    const result = comando[0] === "GET"
      ? JSON.stringify({ avion: { hex: "346057", r: "EC-MYX" }, instante: 123 })
      : "OK";
    return new Response(JSON.stringify({ result }), { status: 200 });
  };
  try {
    assert.equal(await guardarIdentidadPublica("IBE5102", { avion: { hex: "346057" }, instante: 123 }, 1800, env), true);
    assert.deepEqual(await leerIdentidadPublica("IBE5102", env), {
      avion: { hex: "346057", r: "EC-MYX" }, instante: 123,
    });
    assert.deepEqual(comandos[0], ["SET", "pico-radar:identity:IBE5102",
      JSON.stringify({ avion: { hex: "346057" }, instante: 123 }), "EX", 1800]);
  } finally {
    globalThis.fetch = anterior;
  }
});

test("mapea todos los campos de un vuelo FR24 sin datos gratuitos", () => {
  const ahora = Math.floor(Date.now() / 1000);
  const avion = mapearVueloFr24({
    fr24_id: "abc", callsign: "ANA880", flight: "NH880", reg: "JA123A", type: "B789",
    lat: 35.2, lon: 139.1, alt: 34000, gspeed: 475, track: 7, vspeed: -300,
    orig_iata: "SYD", dest_iata: "HND", timestamp: ahora - 4, eta: ahora + 3600,
  }, { datetime_takeoff: new Date((ahora - 9 * 3600) * 1000).toISOString(), flight_time: 36000 }, 0);
  assert.equal(avion.flight, "ANA880");
  assert.equal(avion.r, "JA123A");
  assert.equal(avion._origen, "SYD");
  assert.equal(avion._destino, "HND");
  assert.equal(avion._vueloMin, 600);
  assert.equal(avion._faltaMin, 60);
  assert.equal(avion._fuente, "flightradar24");
});
