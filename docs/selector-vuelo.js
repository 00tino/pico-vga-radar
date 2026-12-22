// Cada pantalla conserva su propia selección. El texto escrito solo filtra.
function montarSelector(caja, p, i) {
  const campo = id => caja.querySelector("[data-" + id + "]");
  const compacto = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const operadores = { FX: "FDX", OY: "ANS" };
  function indicativo(s) {
    const m = compacto(s).match(/^([A-Z]{2})(\d{1,4}[A-Z]?)$/);
    if (!m) return compacto(s);
    if (m[1] === "LA") return compacto(s);
    return (operadores[m[1]] || AEROLINEAS.find(a => a[1] === m[1])?.[0] || m[1]) + m[2];
  }
  function leer(linea) {
    const f = linea.split("|"), adsb = f[1].trim();
    const m = adsb.match(/^([A-Z]{3})(\d{1,4}[A-Z]?)$/);
    const al = m && (m[1] === "ARE" ? ["ARE", "LA", "LATAM Colombia"] :
      m[1] === "TAM" ? ["TAM", "LA", "LATAM Brasil"] :
      m[1] === "LAN" ? ["LAN", "LA", "LATAM"] : AEROLINEAS.find(a => a[0] === m[1]));
    const iata = m && (Object.keys(operadores).find(k => operadores[k] === m[1]) || al?.[1]);
    const mat = f[2].toUpperCase(), hex = f[0].toUpperCase();
    // El campo en flash admite ocho caracteres, incluido el prefijo de identidad.
    const fijado = /^[A-Z0-9-]{2,7}$/.test(mat) ? "!" + mat :
      /^[A-F0-9]{6}$/.test(hex) ? "@" + hex : "";
    return { id: iata ? iata + m[2] : adsb, iata, adsb, matricula: mat, hex, fijado,
      linea: al?.[2] || "", tipo: f[3], posicion: !!(f[4] && f[5]),
      lat: +f[4], lon: +f[5], alt: +f[6], gs: +f[7], track: +f[8],
      ori: f[9], des: f[10], calidad: f[11], edad: Number(f[12]) || 0,
      fuente: f[13], recibido: Date.now() };
  }
  const coincide = (v, id) => id.startsWith("@") ? id.slice(1) === v.hex :
    id.startsWith("!") ? compacto(id) === compacto(v.matricula) :
    [v.id, v.adsb, v.matricula].some(s => compacto(s) === compacto(id));
  const ruta = v => v.ori || v.des ? (v.ori || "—") + " → " + (v.des || "—") : "Sin ruta publicada";
  const marca = v => /^[A-Z0-9]{2}$/.test(v?.iata) ? `<i aria-hidden="true" class="al-${v.iata}"></i>` : "";
  function datos(v) {
    return [...new Set([v.adsb !== v.id && v.adsb, v.matricula, v.tipo,
      !v.matricula && v.hex && "ICAO " + v.hex].filter(Boolean))].join(" · ");
  }
  function senal(v) {
    if (!v.posicion) return "Sin posición disponible";
    const edad = v.edad + Math.floor((Date.now() - v.recibido) / 1000);
    const tiempo = edad < 60 ? edad + " s" : Math.floor(edad / 60) + " min";
    return (v.calidad === "estimada" ? "Posición estimada · " : "") + "Señal hace " + tiempo;
  }
  let solicitud, timer, zona = [], resultados = [], seleccion;
  function cancelar() {
    clearTimeout(timer);
    solicitud?.abort();
  }
  caja.cancelar = cancelar;
  function estado(texto, clase = "") {
    const el = campo("estado");
    el.className = "estado " + clase;
    el.textContent = texto;
  }
  function activo() { return caja.isConnected && cfg.pantallas[sel] === p && caja.cancelar === cancelar; }
  async function consultar(params, recibir, fallo) {
    cancelar();
    const control = solicitud = new AbortController();
    try {
      const r = await fetch(API + "/pico?" + new URLSearchParams(params),
        { signal: control.signal, cache: "no-store" });
      if (!r.ok) throw new Error("sin datos");
      const texto = await r.text();
      if (!texto.startsWith("#1 ")) throw new Error("respuesta inválida");
      const filas = texto.trim().split("\n").slice(1).filter(s => s.split("|").length >= 11).map(leer);
      const metar = texto.split("\n", 1)[0].match(/ ~[GA?]([^\r]*)/);
      if (metar && filas[0]) filas[0].metar = metar[1];
      if (activo() && !control.signal.aborted) recibir(filas);
    } catch {
      if (activo() && !control.signal.aborted) fallo();
    }
  }
  function ficha(v, confirmado) {
    cancelar();
    const titulo = confirmado ? "Siguiendo" : "Confirmá el avión";
    caja.innerHTML = `<div class="ficha">
      <div class="estado">${titulo}</div>
      <div class="titular"><strong class="logo">${marca(v)}${escapar(v?.id || p.seguir)}</strong>
        <span class="ruta">${v ? escapar(ruta(v)) : ""}</span></div>
      <div class="datos">${escapar(v ? datos(v) : p.fijado.slice(1))}</div>
      <div class="datos">${escapar(v ? [v.linea, v.matricula && v.hex && "ICAO " + v.hex,
        v.fuente !== "ultima-señal" && v.fuente].filter(Boolean).join(" · ") : "")}</div>
      <div data-estado role="status"></div>
      ${v?.metar ? '<div class="datos">METAR ' + escapar(v.des + " · " + v.metar) + '</div>' : ""}
      <label>Seguimiento
        <select data-modo>
          <option value="unico">Solo este viaje</option>
          <option value="repetir">Cada vez que opere este vuelo</option>
        </select>
      </label>
      <div class="datos" data-explica></div>
      <div class="acciones"><button type="button" class="leve" data-volver>${confirmado ? "Cambiar" : "Volver"}</button>
        <button type="button" class="primario" data-aceptar>${confirmado ? "Actualizar" : "Seguir este avión"}</button></div></div>`;
    estado(v ? senal(v) : "Buscando señal…", v?.calidad);
    const modo = campo("modo");
    const indicativo = v?.adsb || p.indicativo || p.seguir;
    modo.value = p.modo || "unico";
    modo.options[1].disabled = !/^[A-Z]{2,3}\d{1,4}[A-Z]?$/.test(indicativo);
    function explicar() {
      campo("explica").textContent = modo.value === "repetir"
        ? "Vuelve a la rotación cuando haya señal de " + indicativo + ", aunque cambie la matrícula."
        : "Sigue este avión hasta el aterrizaje o por un máximo de 24 horas.";
    }
    function aplicarModo() {
      p.modo = modo.value;
      p.indicativo = indicativo;
      p.fin = p.modo === "unico" ? Math.floor(Date.now()/3600000) + 24 : 0;
      p.fijado = p.fin ? v?.fijado || p.fijado : indicativo;
      guardarReciente(indicativo);
      volcarJson();
    }
    explicar();
    modo.onchange = () => {
      explicar();
      if (confirmado) { aplicarModo(); actualizarGuardado(); programar(); }
    };
    campo("volver").onclick = () => buscar(confirmado ? "" : seleccion, false);
    if (confirmado) {
      campo("aceptar").onclick = actualizar;
      return;
    }
    campo("aceptar").onclick = () => {
      p.seguir = v.adsb || v.matricula || v.hex;
      p.fijado = v.fijado;
      p.preview_vuelo = v;
      aplicarModo();
      caja.removeAttribute("data-editando");
      ficha(v, true);
      actualizarGuardado(); previa(); volcarJson();
      programar();
    };
  }
  function programar() {
    clearTimeout(timer);
    timer = setTimeout(() => { if (activo()) actualizar(); }, 30000);
  }
  function actualizar() {
    estado("Actualizando posición…");
    const params = { sigo: p.fijado, n: 1, tz: 0, auto: 1 };
    function mostrar(v, mensaje) {
      p.preview_vuelo = v || null;
      if (v) p.seguir = v.adsb || v.matricula || v.hex;
      ficha(v, true);
      if (!v) estado(mensaje + " Reintento en 30 s.");
      previa(); volcarJson(); programar();
    }
    consultar(params, filas => mostrar(filas.find(v => v.posicion && coincide(v, p.fijado)), "Sin señal de este avión."),
      () => mostrar(null, "No se pudo consultar el tráfico."));
  }
  function listar(filas, mensaje) {
    resultados = filas;
    estado(mensaje);
    campo("lista").innerHTML = filas.map((v, n) => `
      <button class="vuelo" type="button" data-n="${n}" ${!v.fijado || !v.posicion ? "disabled" : ""}>
        <strong class="logo">${marca(v)}${escapar(v.id)}</strong><span class="ruta">${escapar(ruta(v))}</span>
        <small>${escapar(datos(v))}</small>
        <small>${escapar(senal(v))}${!v.fijado ? " · Sin identificar" : ""}</small>
      </button>`).join("");
  }
  function filtrar() {
    const texto = campo("entrada").value.trim();
    const q = compacto(normalizar(texto));
    const filtro = campo("filtro").value;
    const filas = zona.filter(v => (!filtro || v[filtro] === p.apt) &&
      [v.id, v.adsb, v.matricula, v.ori, v.des, v.linea, v.hex].some(s => compacto(normalizar(s)).includes(q)));
    filas.sort((a,b) => Number(coincide(b,q)) - Number(coincide(a,q)));
    listar(filas, filas.length ? `${filas.length} cerca de ${p.apt}. Elegí para ver los detalles.` :
      `Sin coincidencias cerca de ${p.apt}. Probá la búsqueda mundial por número o matrícula.`);
  }
  function cercanos() {
    const apt = AEROPUERTOS.find(a => a[0] === p.apt);
    if (!apt) { listar([], "Elegí un aeropuerto o buscá por código en todo el mundo."); return; }
    listar([], "Buscando vuelos cerca de " + p.apt + "…");
    consultar({ lat: apt[2], lon: apt[3], dist: Math.round((p.km || 150) / 1.852), n: 48 },
      filas => { zona = filas; filtrar(); },
      () => listar([], "No se pudo cargar la zona. Podés buscar por código o volver a intentar."));
  }
  function global() {
    const valor = campo("entrada").value.trim().toUpperCase();
    const codigo = compacto(valor);
    if (!codigo) { cercanos(); return; }
    if (!/^[A-Z0-9 -]+$/.test(valor) || codigo.length < 3 || codigo.length > 8 || /^\d+$/.test(codigo)) {
      estado("Ingresá el código completo, por ejemplo AR1885, ARG1885 o LV-FNI."); return;
    }
    const consulta = /^[A-Z]{1,2}-[A-Z]/.test(valor) ? valor : indicativo(valor);
    listar([], "Buscando " + valor + " en todo el mundo…");
    consultar({ sigo: consulta, opciones: 1, n: 48, auto: 1 }, filas => {
      const candidatas = filas.filter(v => coincide(v, codigo) || coincide(v, consulta));
      for (const local of zona.filter(v => coincide(v, codigo) || coincide(v, consulta))) {
        if (!candidatas.some(v => v.fijado === local.fijado)) candidatas.push(local);
      }
      const opciones = candidatas.filter(v => v.fijado && v.posicion);
      if (!opciones.length) {
        listar(candidatas, candidatas.length ? "Ruta conocida, todavía sin avión identificado. Volvé a buscar cuando transmita." :
          "No encontré ese vuelo. Revisá el código o probá con la matrícula.");
        const esperado = codigo === "LA4090" ? "ARE4090" : consulta;
        if (/^[A-Z]{3}\d{1,4}[A-Z]?$/.test(esperado)) {
          const boton = document.createElement("button");
          boton.type = "button";
          boton.textContent = "Seguir " + esperado + " cuando haya señal";
          boton.onclick = () => {
            p.fijado = p.seguir = p.indicativo = esperado;
            p.modo = "repetir"; p.fin = 0; p.preview_vuelo = null;
            guardarReciente(esperado);
            caja.removeAttribute("data-editando");
            ficha(null, true); estado("En espera. El radar sigue activo.");
            actualizarGuardado(); previa(); volcarJson(); programar();
          };
          campo("lista").appendChild(boton);
        }
      } else if (opciones.length === 1) {
        seleccion = valor;
        ficha(opciones[0], false);
      } else listar(opciones, "Hay varios aviones. Compará la ruta y la matrícula antes de elegir.");
    }, () => listar([], "Falló la búsqueda mundial. Volvé a intentar."));
  }
  function buscar(valor, inicial = false) {
    cancelar();
    caja.dataset.editando = "1";
    actualizarGuardado();
    caja.innerHTML = `<label for="p-${i}-seguir">Número de pasaje, indicativo o matrícula</label>
      <div class="buscar"><input type="search" id="p-${i}-seguir" data-entrada autocomplete="off"
        autocapitalize="characters" spellcheck="false" placeholder="AR1885 o LV-FNI">
        <button type="button" class="primario" data-global>Buscar</button></div>
      <p class="estado">Escribí para filtrar la lista o tocá Buscar para consultar en todo el mundo.</p>
      <div class="filtros"><select aria-label="Filtrar por ruta" data-filtro>
        <option value="">Todos los cercanos</option><option value="ori">Salidas de ${escapar(p.apt)}</option>
        <option value="des">Llegadas a ${escapar(p.apt)}</option></select>
        <button type="button" data-recargar class="leve">Actualizar</button></div>
      <div role="status" data-estado></div><div class="resultados" data-lista></div>
      ${p.fijado ? '<button type="button" data-cancelar class="leve">Conservar selección</button>' : ""}`;
    campo("entrada").value = valor || "";
    campo("entrada").oninput = () => {
      cancelar();
      if (zona.length) filtrar();
      else {
        listar([], "Tocá Buscar para consultar el código completo.");
        timer = setTimeout(cercanos, 400);
      }
    };
    campo("entrada").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); global(); } };
    campo("global").onclick = global;
    campo("filtro").onchange = () => { cancelar(); zona.length ? filtrar() : cercanos(); };
    campo("recargar").onclick = cercanos;
    campo("lista").onclick = e => {
      const boton = e.target.closest("button[data-n]");
      if (!boton || boton.disabled) return;
      seleccion = campo("entrada").value;
      ficha(resultados[Number(boton.dataset.n)], false);
    };
    if (p.fijado) campo("cancelar").onclick = () => {
      caja.removeAttribute("data-editando");
      ficha(p.preview_vuelo, true); actualizarGuardado(); actualizar();
    };
    if (zona.length) filtrar();
    else if (inicial && valor && AEROPUERTOS.length) global();
    else if (AEROPUERTOS.length) timer = setTimeout(cercanos, 300);
  }
  if (p.fijado) {
    ficha(p.preview_vuelo, true);
    if (p.preview_vuelo && Date.now() - p.preview_vuelo.recibido < 30000) programar();
    else timer = setTimeout(actualizar, 150);
  } else buscar(p.seguir, true);
}
