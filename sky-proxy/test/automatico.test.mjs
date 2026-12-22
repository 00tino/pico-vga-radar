import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/pico.js";
import { resumir, metar } from "../lib/metar.mjs";

test("LA4090 resuelve ARE, distingue tierra explícita y conserva el paquete compacto", async t => {
  let alt_baro = 500;
  let pedidos = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("/callsign/ARE4090")) return Response.json({ ac: [{
      hex:"abc123", flight:"ARE4090", r:"CC-ABC", lat:11.12, lon:-74.23, gs:22, alt_baro,
    }] });
    if (url.includes("aviationweather.gov")) {
      assert.match(url, /ids=SKSM/);
      pedidos++;
      return Response.json([{ icaoId:"SKSM", obsTime:Date.now()/1000, temp:28, wdir:50, wspd:8, visib:"6+" }]);
    }
    if (url.includes("/routes/")) return Response.json({ _airport_codes_iata:"BOG-SMR" });
    return Response.json({ac:[]});
  });
  for (const [alt, signo] of [[500,"A"],["ground","G"],[undefined,"?"]]) {
    alt_baro = alt;
    let texto;
    await handler({method:"GET",query:{sigo:"LA4090",auto:"1",compacto:"1"}},
      {setHeader(){},status(){return this;},send(s){texto=s;}});
    assert.ok(texto.includes(" ~"+signo), texto);
    assert.match(texto,/050\/8KT 28C 10\+KM\nabc123\|ARE4090/);
    assert.equal(texto.split("\n")[1].split("|").length,11);
  }
  assert.equal(pedidos,1);
});

test("METAR ausente, viejo o con visibilidad reducida", async t => {
  assert.equal(resumir({obsTime:1797961920, wdir:130, wspd:8, wgst:16, temp:15.6, visib:"10+"}),
    "1752Z 130/8G16KT 16C 16+KM");
  assert.match(resumir({obsTime:1797962400,wdir:"VRB",wspd:4,temp:0,visib:0.5}),/VRB\/4KT 0C 805M/);
  t.mock.method(globalThis,"fetch",async () => Response.json([{icaoId:"SAEZ",obsTime:1}]));
  assert.equal(await metar("EZE"),"");
  assert.equal(await metar("ZZZ"),"");
});
