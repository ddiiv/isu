// Renombra medidas de 3 guías para que coincidan con los nombres de Mercado Libre. Sólo nombres: no toca valores, talles ni productos.
// Pegar en la consola del backoffice de isu (F12 → Consola), con sesión de admin.
// Primero corre en modo simulación: lista qué haría. Para aplicar, cambiá SIMULAR a false y volvé a pegarlo.
(async () => {
  const SIMULAR = true;
  // guía → { nombre actual de la medida: nombre nuevo }. "hombros" y "manga" son las medidas de sistema (Ancho de hombros, Largo de manga).
  const RENOMBRES = {
    "Buzo con Capucha": { Hombro: "hombros", Pecho: "Ancho de pecho", Manga: "manga", Largo: "Largo de la prenda" },
    // Eran medidas de la prenda cargadas como contornos del cuerpo; el nombre nuevo las pasa a tipo prenda.
    "Niza Pantalon Recto Dama": { cintura: "Ancho de cintura", cadera: "Ancho de cadera", largo: "Largo de la prenda", "Contorno Muslo": "Ancho de muslo" },
    "Pantalon Microfibra Unisex": { Cintura: "Ancho de cintura", Cadera: "Ancho de cadera", Largo: "Largo de la prenda" },
  };
  const h = { "x-isu": "1", "content-type": "application/json" };
  const pedir = async (ruta, o = {}) => {
    const r = await fetch("/api/a/" + ruta, { ...o, headers: h });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error(ruta + ": " + r.status + " " + JSON.stringify(d));
    return d;
  };
  const { guias } = await pedir("guias-talles");
  const filas = [];
  for (const [nombre, cambios] of Object.entries(RENOMBRES)) {
    const g0 = guias.find((g) => g.nombre.toLowerCase() === nombre.toLowerCase());
    if (!g0) { filas.push({ guia: nombre, estado: "NO EXISTE" }); continue; }
    const { guia } = await pedir("guias-talles/" + g0.id);
    const medidas = guia.medidas.map((m) => cambios[m] ?? m);
    const hechos = guia.medidas.filter((m) => cambios[m]).map((m) => m + " → " + cambios[m]);
    if (!hechos.length) { filas.push({ guia: nombre, estado: "ya estaba" }); continue; }
    if (!SIMULAR) await pedir("guias-talles/" + g0.id, { method: "PUT", body: JSON.stringify({ nombre: guia.nombre, tipo: guia.tipo, medidas, filas: guia.filas, nota: guia.nota ?? null }) });
    filas.push({ guia: nombre, cambios: hechos.join(", "), estado: SIMULAR ? "se renombraría" : "renombrada" });
  }
  console.table(filas);
})().catch((e) => console.error(e));
