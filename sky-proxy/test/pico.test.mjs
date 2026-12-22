import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/pico.js";

function respuesta() {
  return {
    headers: {}, statusCode: 0, body: "",
    setHeader(k, v) { this.headers[k] = v; },
    status(n) { this.statusCode = n; return this; },
    send(v) { this.body = String(v); return this; },
    end() { return this; },
  };
}

test("LA permite comparar TAM y LAN, un indicativo exacto no los mezcla", async t => {
  const { default: buscar } = await import("../api/pico.js?latam");
  t.mock.method(globalThis, "fetch", async url => {
    const cs = url.match(/callsign\/(TAM8033|LAN8033)$/)?.[1];
    return Response.json({ ac: cs ? [{ flight: cs, hex: cs === "TAM8033" ? "abc123" : "abc456",
      lat: -28, lon: -50, seen_pos: 1 }] : [] });
  });
  for (const sigo of ["LA8033", "TAM8033"]) {
    const res = respuesta();
    await buscar({ method: "GET", query: { sigo, opciones: "1" } }, res);
    assert.match(res.body, /abc123\|TAM8033/);
    assert.equal(res.body.includes("abc456|LAN8033"), sigo === "LA8033");
  }
});

test("si falta la matrícula, cruza ADSBdb con el hex y verifica la identidad", async t => {
  const { default: buscar } = await import("../api/pico.js?cruce");
  const llamadas = [];
  t.mock.method(globalThis, "fetch", async url => {
    llamadas.push(url);
    if (url.includes("/aircraft/LV-XYZ")) return Response.json({
      response: { aircraft: { registration: "LV-XYZ", mode_s: "abc987", icao_type: "A320" } },
    });
    if (url.includes("/hex/abc987")) return Response.json({ ac: [
      { hex: "abc987", r: "LV-OTR", lat: -30, lon: -58 },
      { hex: "abc987", lat: 560, lon: -58 },
      { hex: "abc987", lat: -34, lon: -58 },
    ] });
    return Response.json({ ac: [] });
  });
  const res = respuesta();
  await buscar({ method: "GET", query: { sigo: "!LV-XYZ" } }, res);
  assert.match(res.body, /abc987\|LV-XYZ\|LV-XYZ\|A320\|-340000\|-580000/);
  assert.equal(llamadas.filter(u => u.includes("/hex/")).length, 1);
  assert.ok(!llamadas.some(u => u.includes("opensky")));
});

test("AvioADSB respalda la zona con radio limitado, datos frescos y pausa entre consultas", async t => {
  const { default: buscar } = await import("../api/pico.js?avio-zona");
  const env = process.env;
  process.env = { ...env, AVIOADSB_ENABLED: "1", ADSB_RECEIVER_URL: "" };
  t.after(() => { process.env = env; });
  let ahora = Date.now(), hayDatos = true;
  const consultas = [];
  t.mock.method(Date, "now", () => ahora);
  t.mock.method(globalThis, "fetch", async url => {
    const a = { hex: "abc123", r: "LV-ABC", lat: -34.8, lon: -58.51, seen_pos: 2 };
    if (!url.includes("avioadsb.org")) return Response.json({ ac: hayDatos ? [a] : [] });
    consultas.push(url);
    return Response.json({ now: ahora - 5000, ac: [a, { ...a, hex: "ccc333", seen_pos: 42 }] });
  });
  const query = { lat: -34.8, lon: -58.5, dist: 118, compacto: "1" };
  await buscar({ method: "GET", query }, respuesta());
  assert.equal(consultas.length, 0);
  hayDatos = false;
  ahora += 2000;
  const res = respuesta();
  await buscar({ method: "GET", query }, res);
  assert.match(res.body, /AvioADSB 1\nabc123/);
  assert.doesNotMatch(res.body, /ccc333/);
  ahora += 5000;
  await buscar({ method: "GET", query }, respuesta());
  assert.deepEqual(consultas, ["https://avioadsb.org/v1/point/-34.8/-58.5/100"]);
});

test("AvioADSB prioriza el avión seleccionado sobre la zona y descarta otras identidades", async t => {
  const { default: buscar } = await import("../api/pico.js?avio-fijo");
  const env = process.env;
  process.env = { ...env, AVIOADSB_ENABLED: "1", ADSB_RECEIVER_URL: "" };
  t.after(() => { process.env = env; });
  const consultas = [];
  let ahora = Date.now();
  t.mock.method(Date, "now", () => ahora);
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/routes/")) return Response.json({ _airport_codes_iata: "AEP-USH" });
    if (!url.includes("avioadsb.org")) throw Error("sin servicio");
    consultas.push(new URL(url).pathname);
    return Response.json({ now: ahora, ac: [
      { hex: "fff111", r: "LV-AAA", flight: "AAA123", lat: 2, lon: 3, seen_pos: 1 },
      { hex: "abc111", r: "LV-ABC", flight: "TST123", lat: 1, lon: 3, seen_pos: 3 },
    ] });
  });
  for (const sigo of ["TST123", "!LV-ABC", "@ABC111"]) {
    const res = respuesta();
    ahora += 15000;
    const query = sigo === "TST123" ? { sigo, opciones: "1" } : { sigo, lat: 1, lon: 3, compacto: "1" };
    await buscar({ method: "GET", query }, res);
    assert.match(res.body, /AvioADSB 1\nabc111\|TST123\|LV-ABC/);
    assert.doesNotMatch(res.body, /LV-AAA/);
  }
  assert.deepEqual(consultas, ["/v1/callsign/TST123", "/v1/reg/LV-ABC", "/v1/hex/ABC111"]);
});

test("el respaldo no reemplaza una posición más reciente por una vieja y se recupera", async t => {
  const { default: buscar } = await import("../api/pico.js?avio-demora");
  const env = process.env;
  process.env = { ...env, AVIOADSB_ENABLED: "1", ADSB_RECEIVER_URL: "", OPENSKY_LICENSED: "0" };
  t.after(() => { process.env = env; });
  let ahora = Date.now(), paso = 0;
  t.mock.method(Date, "now", () => ahora);
  t.mock.method(globalThis, "fetch", async url => {
    const a = { hex: "abc987", r: "LV-ABC", lat: -34, lon: -58, gs: 420, track: 180, seen_pos: 1 };
    if (paso === 0 && url.includes("adsb.fi")) return Response.json({ ac: [a] });
    if (url.includes("avioadsb.org")) return Response.json({ now: ahora, ac: [
      paso === 1 ? { ...a, lat: -33.99, seen_pos: 28 } : { ...a, lat: -34.08 },
    ] });
    return Response.json({ ac: [] });
  });
  for (; paso < 3; paso++) {
    ahora += 15000;
    const res = respuesta();
    await buscar({ method: "GET", query: { sigo: "!LV-ABC" } }, res);
    const fila = res.body.split("\n")[1].split("|");
    assert.equal(fila[11], paso === 1 ? "estimada" : "real");
    if (paso === 1) assert.ok(Number(fila[4]) < -340000);
    if (paso === 2) assert.equal(fila[13], "AvioADSB");
  }
});

test("el QR recuerda la identidad aunque la matrícula falle antes del primer refresco", async t => {
  const { default: buscar } = await import("../api/pico.js?primer-refresco");
  const elegido = { flight: "ARG1620 ", hex: "e0b391", r: "LV-KNQ", lat: -36.4, lon: -59 };
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/routes/")) return Response.json({ _airport_codes_iata: "AEP-BHI" });
    if (url.includes("/callsign/ARG1620")) return Response.json({ ac: [elegido] });
    if (url.includes("/hex/e0b391")) return Response.json({ ac: [{ ...elegido, lat: -36.5 }] });
    return new Response("", { status: 404 });
  });
  const consulta = respuesta(), seguimiento = respuesta();
  await buscar({ method: "GET", query: { sigo: "ARG1620", opciones: "1" } }, consulta);
  await buscar({ method: "GET", query: { sigo: "!LV-KNQ" } }, seguimiento);
  assert.match(seguimiento.body, /e0b391\|ARG1620\|LV-KNQ\|\|-365000.*\|real\|/);
});

test("el radar interpreta el límite diario observado y los indicativos vacíos", async t => {
  const { default: buscar } = await import("../api/pico.js?limite-diario");
  let ahora = Date.now(), lol = 0;
  t.mock.method(Date, "now", () => ahora);
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("api.adsb.lol")) {
      lol++;
      return new Response("", { status: 429, headers: { "x-ratelimit-reset": "25125" } });
    }
    return Response.json({ ac: [{ hex: "e490ee", flight: "@@@@@@@@", r: "PR-TYL", lat: -34.55, lon: -58.41 }] });
  });
  for (const segundos of [0, 120, 25126]) {
    ahora += segundos * 1000;
    const res = respuesta();
    await buscar({ method: "GET", query: { lat: -34.8, lon: -58.5 } }, res);
    assert.match(res.body, /e490ee\|PR-TYL\|PR-TYL/);
    assert.equal(lol, segundos > 25125 ? 2 : 1);
  }
});

test("la segunda red recupera el vuelo y se respeta Retry-After", async t => {
  const { default: buscar } = await import("../api/pico.js?limite");
  let fi = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("adsb.fi")) {
      fi++;
      return new Response("", { status: 429, headers: { "retry-after": "60" } });
    }
    return Response.json({ ac: [{ hex: "abc123", lat: 1, lon: 2 }] });
  });
  for (let i = 0; i < 2; i++) {
    const res = respuesta();
    await buscar({ method: "GET", query: { sigo: "@ABC123" } }, res);
    assert.match(res.body, /abc123.*real\|0\|adsb.lol/);
  }
  assert.equal(fi, 1);
});

test("receptor propio sólo ante falta de cobertura, dentro del radio y con datos frescos", async t => {
  const { default: buscar } = await import("../api/pico.js?receptor");
  const env = process.env;
  process.env = { ...env, ADSB_RECEIVER_URL: "http://receptor/aircraft.json" };
  t.after(() => { process.env = env; });
  let llamadas = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url !== process.env.ADSB_RECEIVER_URL) throw new Error("caído");
    llamadas++;
    return Response.json({ now: Date.now() / 1000, aircraft: [
      { hex: "a00001", lat: 1, lon: 2, seen_pos: 2, speed: 241, altitude: 12000 },
      { hex: "a00002", lat: 1, lon: 2, seen_pos: 200 },
      { hex: "a00003", lat: 1, lon: 12, seen_pos: 1 },
    ] });
  });
  const res = respuesta();
  await buscar({ method: "GET", query: { lat: 1, lon: 2, dist: 20 } }, res);
  assert.equal(llamadas, 1);
  assert.match(res.body, /receptor 1\na00001.*12000\|241/);
  assert.doesNotMatch(res.body, /a0000[23]/);
});

test("OpenSky autorizado por ICAO distingue la edad de posición del último contacto", async t => {
  const { default: buscar } = await import("../api/pico.js?opensky");
  const env = process.env;
  process.env = { ...env, OPENSKY_LICENSED: "1" };
  t.after(() => { process.env = env; });
  t.mock.method(globalThis, "fetch", async url => {
    const ahora = Math.round(Date.now() / 1000);
    if (url.includes("opensky")) return Response.json({ states: [
      ["aaaaaa", "TEST", "", ahora, ahora, 0, 0],
      ["bbbbbb", "TEST", "", ahora - 90, ahora, -58, -34],
    ] });
    return Response.json({ ac: [] });
  });
  const res = respuesta();
  await buscar({ method: "GET", query: { sigo: "@BBBBBB" } }, res);
  assert.match(res.body, /bbbbbb\|TEST.*estimada\|9[01]\|opensky/);
  assert.doesNotMatch(res.body, /aaaaaa/);
});

test("el lote compacto de 32 vuelos conserva los once campos del radar", async t => {
  const { default: buscar } = await import("../api/pico.js?compacto");
  const ac = Array.from({ length: 32 }, (_, i) => ({
    hex: "abc1" + String(i).padStart(2, "0"), flight: "ARG" + (1200 + i), r: "LV-ABC",
    t: "B738", lat: -34.8, lon: -58.5, alt_baro: 35000, gs: 440, track: 123,
  }));
  let secundarias = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("api.adsb.lol/")) secundarias++;
    return Response.json(url.includes("/lat/") ? { ac } : { _airport_codes_iata: "EZE-MIA" });
  });
  const normal = respuesta(), compacto = respuesta();
  const query = { lat: -34, lon: -58 };
  await buscar({ method: "GET", query }, normal);
  await buscar({ method: "GET", query: { ...query, compacto: "1" } }, compacto);
  const filas = cuerpo => cuerpo.trim().split("\n").slice(1);
  assert.equal(filas(compacto.body).length, 32);
  assert.equal(secundarias, 1); // sólo la búsqueda del configurador
  assert.deepEqual(filas(compacto.body), filas(normal.body).map(s => s.split("|").slice(0, 11).join("|")));
  assert.ok(compacto.body.length < normal.body.length * 0.8);
  t.diagnostic(normal.body.length + " → " + compacto.body.length + " bytes");
});

test("si la primera red sólo tiene posiciones viejas la Pico consulta la siguiente", async t => {
  const { default: buscar } = await import("../api/pico.js?antigua");
  t.mock.method(globalThis, "fetch", async url => Response.json({ ac: [
    { lat: 1, lon: 2, hex: "abc234", seen_pos: url.includes("adsb.fi") ? 98 : 5 },
  ] }));
  const res = respuesta();
  await buscar({ method: "GET", query: { lat: 1, lon: 2, compacto: "1" } }, res);
  assert.match(res.body, /adsb.lol 1\nabc234/);
});

test("el selector conserva los aviones que comparten indicativo y descarta números parciales", async t => {
  const { default: buscar } = await import("../api/pico.js?selector");
  const avion = (hex, r, flight) => ({ hex, flight, r, lat: -34, lon: -58 });
  t.mock.method(globalThis, "fetch", async url => {
    if (String(url).includes("/callsign/ARG123")) return Response.json({ ac: [
      avion("abcdef", "LV-AAA", "ARG123"), avion("fedcba", "LV-BBB", "ARG123"),
      avion("aa1234", "LV-CCC", "ARG1234"), avion("dd1234", "LV-DDD", "ARG123A")
    ] });
    return Response.json({ _airport_codes_iata: "EZE-MIA" });
  });
  const res = respuesta();
  await buscar({ method: "GET", query: { sigo: "ARG123", opciones: "1", n: "48" } }, res);
  assert.deepEqual(res.body.trim().split("\n").slice(1).map(s => s.split("|")[2]), ["LV-AAA", "LV-BBB"]);
});

test("el equipo conserva la matrícula o el hex al cambiar el indicativo y al perder señal", async t => {
  let recibe = true;
  const ultima = new Map();
  const elegido = { hex: "abc321", flight: "ARG999", r: "LV-FNI", lat: -34, lon: -58, seen_pos: 10 };
  const otro = { hex: "abc320", flight: "ARG999", r: "LV-FNX", lat: -33, lon: -58 };
  t.mock.method(globalThis, "fetch", async url => {
    const u = String(url);
    if (u.includes("/routes/")) return Response.json({ _airport_codes_iata: "EZE-MIA" });
    const solicitado = u.includes("/registration/LV-FNI") || u.includes("/hex/ABC321");
    return Response.json({ ac: recibe && solicitado ? [otro, elegido] : [otro] });
  });
  for (const vivo of [true, false]) {
    recibe = vivo;
    for (const sigo of ["!LV-FNI", "@ABC321"]) {
      const res = respuesta();
      await handler({ method: "GET", query: { sigo, n: "1", lat: -34, lon: -58 } }, res);
      assert.match(res.body, /abc321\|ARG999\|LV-FNI/);
      assert.doesNotMatch(res.body, /LV-FNX/);
      if (vivo) {
        assert.match(res.body, /\|real\|10\|/);
        ultima.set(sigo, Date.now());
      } else {
        const edad = Number(res.body.match(/\|estimada\|(\d+)\|/)?.[1]);
        // La búsqueda de respaldo también consume segundos desde la última señal.
        assert.ok(edad >= 10 && edad <= 11 + Math.ceil((Date.now() - ultima.get(sigo)) / 1000));
      }
    }
  }
});

test("combina la posición válida más reciente y ordena por distancia aun sin dst", async (t) => {
  const centro = { lat: -34.8, lon: -58.5, n: 3 };
  t.mock.method(globalThis, "fetch", async (url) => Response.json({
    ac: String(url).includes("adsb.fi") ? [
      { hex: "aaa", lat: null, lon: null },
      { hex: "bbb", lat: -34.7, lon: -58.5, seen_pos: 90 },
      { hex: "ccc", lat: -34, lon: -58.5, dst: 48 },
    ] : [
      { hex: "aaa", lat: -34.8, lon: -58.5, dst: 0 },
      { hex: "bbb", lat: -34.6, lon: -58.5, seen_pos: 3 },
    ],
  }));
  const res = respuesta();
  await handler({ method: "GET", query: centro }, res);
  const filas = res.body.trim().split("\n").slice(1).map((s) => s.split("|"));
  assert.deepEqual(filas.map((f) => f[0]), ["aaa", "bbb", "ccc"]);
  assert.equal(filas[1][4], "-346000");
});

test("si fallan los dos radares de zona sigue consultando el vuelo global", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/lat/")) throw new Error("sin cobertura local");
    if (String(url).includes("/callsign/ZZZ987"))
      return Response.json({ ac: [{ hex: "123abc", flight: "ZZZ987", lat: 1, lon: 2 }] });
    return Response.json({ _airport_codes_iata: "EZE-AEP" });
  });
  const res = respuesta();
  await handler({ method: "GET", query: { lat: 0, lon: 0, sigo: "ZZZ987" } }, res);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /123abc\|ZZZ987/);
});

test("el bloqueo Pro no mezcla rutas públicas ni cambia la fuente de los vecinos", async (t) => {
  const env = { ...process.env, PRO_SYSTEM_ENABLED: "1", FR24_LEGAL_APPROVED: "1",
    FR24_API_TOKEN: "test", UPSTASH_REDIS_REST_URL: "https://redis", UPSTASH_REDIS_REST_TOKEN: "test" };
  const anterior = process.env;
  process.env = env;
  t.after(() => { process.env = anterior; });
  let activo = true;
  t.mock.method(globalThis, "fetch", async (url, opciones) => {
    if (url === "https://redis") {
      const [, clave] = JSON.parse(opciones.body);
      const result = clave.includes(":plan:") ? JSON.stringify({ active: activo })
        : clave.includes(":source:") ? "fr24"
        : JSON.stringify({ hex: "a11", flight: "ZZZ123", lat: 3, lon: 4, _fuente: "flightradar24" });
      return Response.json({ result });
    }
    if (String(url).includes("/lat/")) return Response.json({ ac: [
      { hex: "a11", flight: "ZZZ123", lat: 1, lon: 2 },
      { hex: "b22", flight: "ZZZ456", lat: 2, lon: 3 },
    ] });
    return Response.json({ _airport_codes_iata: "EZE-GRU" });
  });
  const req = { method: "GET", query: { lat: 1, lon: 2, sigo: "ZZZ123", dev: "0123ABCDEF456789" } };
  const pro = respuesta();
  await handler(req, pro);
  const [, elegido, vecino] = pro.body.split("\n");
  assert.match(elegido, /30000\|40000/);
  assert.doesNotMatch(elegido, /EZE|GRU/);
  assert.match(vecino, /ZZZ456.*EZE\|GRU.*adsb.fi/);
  assert.doesNotMatch(vecino, /flightradar24/);
  assert.match(pro.headers["Cache-Control"], /no-store/);
  activo = false;
  const suspendido = respuesta();
  await handler(req, suspendido);
  assert.doesNotMatch(suspendido.body, /ZZZ123/);
  assert.match(suspendido.body, /ZZZ456/);
});

test("el modo gratuito mantiene un vuelo completo sin tocar Pro", async () => {
  const anterior = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/routes/AR/ARG123.json"))
      return new Response(JSON.stringify({ _airport_codes_iata: "EZE-JFK" }), { status: 200 });
    if (u.includes("/lat/"))
      return new Response(JSON.stringify({ ac: [{
        hex: "e12345", flight: "ARG123", r: "LV-ABC", t: "A332",
        lat: -30.1, lon: -50.2, alt_baro: 33000, gs: 470, track: 18,
      }] }), { status: 200 });
    throw new Error("pedido inesperado: " + u);
  };
  try {
    const res = respuesta();
    await handler({ method: "GET", query: { lat: -34.8, lon: -58.5, n: 4, tz: -180 } }, res);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /ARG123\|LV-ABC\|A332\|-301000\|-502000\|33000\|470\|18\|EZE\|JFK\|real/);
    assert.doesNotMatch(res.body, /flightradar24/);
  } finally {
    globalThis.fetch = anterior;
  }
});

test("mantiene la instancia física si el indicativo cambia", async () => {
  const anterior = globalThis.fetch;
  let primeraBusqueda = true;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/callsign/TST9876"))
      return new Response(JSON.stringify({ ac: primeraBusqueda ? [{
        hex: "abc987", flight: "TST9876", r: "LV-TST", t: "A320",
        lat: -31.1, lon: -51.2, alt_baro: 32000, gs: 450, track: 30,
      }] : [] }), { status: 200 });
    if (u.includes("/hex/abc987"))
      return new Response(JSON.stringify({ ac: [{
        hex: "abc987", flight: "ALT9876", r: "LV-TST", t: "A320",
        lat: -30.8, lon: -50.9, alt_baro: 32500, gs: 455, track: 31,
      }] }), { status: 200 });
    if (u.includes("/routes/"))
      return new Response(JSON.stringify({ _airport_codes_iata: "EZE-MAD" }), { status: 200 });
    if (u.includes("api.adsbdb.com/")) return new Response("", { status: 404 });
    throw new Error("pedido inesperado: " + u);
  };
  try {
    const primera = respuesta();
    await handler({ method: "GET", query: { sigo: "TST9876", n: 1, tz: -180 } }, primera);
    assert.equal(primera.statusCode, 200);
    assert.match(primera.body, /abc987\|TST9876\|LV-TST\|A320\|-311000\|-512000/);

    primeraBusqueda = false;
    const segunda = respuesta();
    await handler({ method: "GET", query: { sigo: "TST9876", n: 1, tz: -180 } }, segunda);
    assert.equal(segunda.statusCode, 200);
    assert.match(segunda.body, /abc987\|TST9876\|LV-TST\|A320\|-308000\|-509000/);
    assert.doesNotMatch(segunda.body, /\|ALT9876\|/);
  } finally {
    globalThis.fetch = anterior;
  }
});

test("descarta una ruta incompatible con la posición real", async () => {
  const anterior = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/callsign/BAD4321"))
      return new Response(JSON.stringify({ ac: [{
        hex: "bad432", flight: "BAD4321", r: "LV-BAD", t: "A332",
        lat: -30, lon: -50, alt_baro: 35000, gs: 480, track: 40,
      }] }), { status: 200 });
    if (u.includes("/routes/BA/BAD4321.json")) return new Response("", { status: 404 });
    if (u.includes("api.adsbdb.com/v0/callsign/BAD4321"))
      return new Response(JSON.stringify({ response: { flightroute: {
        origin: { iata_code: "CDG", latitude: 49.0097, longitude: 2.5479 },
        destination: { iata_code: "LHR", latitude: 51.47, longitude: -0.4543 },
      } } }), { status: 200 });
    throw new Error("pedido inesperado: " + u);
  };
  try {
    const res = respuesta();
    await handler({ method: "GET", query: { sigo: "BAD4321", n: 1, tz: -180 } }, res);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /bad432\|BAD4321\|LV-BAD\|A332\|-300000\|-500000\|35000\|480\|40\|\|\|real/);
    assert.doesNotMatch(res.body, /CDG\|LHR/);
  } finally {
    globalThis.fetch = anterior;
  }
});
