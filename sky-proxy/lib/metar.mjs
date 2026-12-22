import estaciones from "./estaciones.mjs";

const cache = new Map();
export function resumir(m) {
  const temp = Number.isFinite(m.temp) ? Math.round(m.temp) + "C" : "--";
  const dir = m.wdir === "VRB" ? "VRB" : Number.isFinite(m.wdir) ? String(m.wdir).padStart(3, "0") : "---";
  const rafaga = Number.isFinite(m.wgst) && m.wgst > m.wspd ? "G" + m.wgst : "";
  const viento = Number.isFinite(m.wspd) ? dir + "/" + m.wspd + rafaga + "KT" : "--";
  const vis = /^\d+\+$/.test(m.visib) ? Math.round(parseInt(m.visib, 10) * 1.609344) + "+KM"
    : m.visib != null && m.visib !== "" && Number.isFinite(Number(m.visib))
    ? Math.round(Number(m.visib) * 1609) + "M" : "--";
  const hora = new Date(m.obsTime * 1000).toISOString().slice(11,16).replace(":", "");
  return hora + "Z " + viento + " " + temp + " " + vis;
}

// Una estación por destino, sin depender del estado del servicio para seguir el vuelo.
export async function metar(iata) {
  const id = estaciones[iata];
  if (!/^[A-Z]{4}$/.test(id)) return "";
  const anterior = cache.get(id);
  if (anterior?.vence > Date.now()) return anterior.valor;
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(id, { vence: Date.now() + 65000, valor: "" });
  try {
    const r = await fetch("https://aviationweather.gov/api/data/metar?format=json&ids=" + id,
      { headers: { "User-Agent": "PicoRadar/1.0 (github.com/00tino/pico-vga-radar)" },
        signal: AbortSignal.timeout(3000) });
    if (!r.ok || r.status === 204) return "";
    const m = (await r.json()).find(x => x.icaoId === id);
    const edad = Date.now() - m?.obsTime * 1000;
    if (!(edad >= -60000 && edad < 90 * 60000)) return "";
    const valor = resumir(m);
    cache.set(id, { valor, vence: Date.now() + Math.min(300000, 5400000-edad) });
    return valor;
  } catch { return ""; }
}
