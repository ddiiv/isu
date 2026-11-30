// Asocia cada guía nueva a su producto. Pegar en la consola del backoffice de isu (F12 → Consola), con sesión de admin.
// Primero corre en modo simulación: lista qué haría. Para aplicar, cambiá SIMULAR a false y volvé a pegarlo.
(async () => {
  const SIMULAR = true;
  const CRUCES = [{"guia":"Comfort Buzo","producto":"Comfort Buzo sin capucha oversize"},{"guia":"Luxi Buzo c/ Capucha","producto":"Luxi Buzo Tricolor con capucha"},{"guia":"Flugi Pantalón Cargo","producto":"Flugi Pantalón Unisex"},{"guia":"Legacy Pantalón","producto":"Legacy Pantalon Relojero Baggy"},{"guia":"Terry Pantalón","producto":"Terry Pantalon baggy clasico"},{"guia":"City Short","producto":"City Short Dama Rustico"},{"guia":"Rum Short Deportivo","producto":"Rum Short Hombre"},{"guia":"Akil Short","producto":"Akil Short Hombre"},{"guia":"Relojero Pantalón","producto":"Relojero Pantalón Hombre"},{"guia":"Abel Pantalón","producto":"Abel Pantalón Hombre"},{"guia":"Roma Pantalón","producto":"ROMA pantalon con boton dama babucha"},{"guia":"Cindy Bermuda","producto":"Cindy Bermuda Con Trabilla y Elastizado"},{"guia":"Classic Pantalón Clásico","producto":"Classic Pantalon lino"},{"guia":"Ibiza Short Lino","producto":"IBIZA Short Lino"},{"guia":"Wolf Chaleco","producto":"Wolf Chaleco Hombre"},{"guia":"Fluor Short","producto":"Fluor Short Rustico con cierre Hombre"},{"guia":"Tachas Pantalón","producto":"Tachas Pantalon Lino puño ajustable"},{"guia":"Streck Short","producto":"Streck Short Hombre"},{"guia":"Moron Short","producto":"Moron Short"},{"guia":"Loix Campera","producto":"Loix Campera Mujer"},{"guia":"Finesse Chomba","producto":"Finesse Chomba Fresca Casual"},{"guia":"Cloe Musculosa","producto":"Cloe Musculosa Dama"},{"guia":"Oxford Calza","producto":"Oxford Calza Mujer"},{"guia":"Biker Calza","producto":"Biker Short deportivo"},{"guia":"Orix Calza","producto":"Orix-19 Calza Mujer"},{"guia":"Kyro Campera","producto":"Kyro Campera deportiva Mariposa"},{"guia":"Guerra Bermuda","producto":"Guerra Bermuda guerrillera rustica"},{"guia":"Abyys Campera","producto":"Abyys Campera Hombre"},{"guia":"Japon Pantalón Lino","producto":"Japon Pantalon Lino Hombre"},{"guia":"Mary Blusa","producto":"Mary Bluza Mujer"},{"guia":"Raya Remera Raya","producto":"RAYA Remera rayada"},{"guia":"Berlin Remera Oversize","producto":"Berlin Remera Oversize Hombre"},{"guia":"Musculo Musculosa con Ruedo","producto":"Musculo Musculosa hombre Clasica Con Bordado"},{"guia":"Fresh Bermuda con Bolsillos","producto":"Fresh Bermuda  Con bolsillos laterales pequeños"},{"guia":"Stussy Bermuda Lino","producto":"Stussy Bermuda lino pinzas clasica 2 bolsillos"},{"guia":"Scout Bermuda","producto":"Scout Bermuda con bolsillos delanteros"},{"guia":"Visa Remera Raya","producto":"Visa Remera baby tee rayada"},{"guia":"Aligator Musculosa Sin Ruedo","producto":"Aligator Musculosa sin ruedo hombre"},{"guia":"Quality Pantalón Topo","producto":"Quality Pantalon sastrero"},{"guia":"Morri Remera","producto":"Morri Remera Rustica Hombre"},{"guia":"Picnic Remera","producto":"Picnic Remera Oversize Dama"},{"guia":"Brillo Top","producto":"Brillo Top escotado con brillitos"},{"guia":"Italia Pantalón","producto":"Italia Pantalon Lino Dama"},{"guia":"Mirra Remera","producto":"Mirra Remera modal cuello v Mujer"},{"guia":"Bretel Top","producto":"Bretel Crop Top tira en espalda"},{"guia":"Cruze Top","producto":"Cruze Crop Top Espalda Cruzada"},{"guia":"Loan Pantalón","producto":"Loan Pantalón Recto Hombre"},{"guia":"Clean Bermuda","producto":"Clean Bermuda Clasico solo 2 bolsillos delanteros"},{"guia":"Queen Short","producto":"Queen Short Sastrero Dama"},{"guia":"Borda Remera","producto":"Borda Remera Bordada Mujer"},{"guia":"Kids Remera Térmica","producto":"Kids Remera Termica Niño"},{"guia":"Garo Short","producto":"Garo Short Nene Clásico Rustico"},{"guia":"Malta Pantalón","producto":"Malta Rustico Pantalón Niña"}];
  const h = { "x-isu": "1", "content-type": "application/json" };
  const pedir = async (ruta, o = {}) => {
    const r = await fetch("/api/a/" + ruta, { ...o, headers: h });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error(ruta + ": " + r.status + " " + JSON.stringify(d));
    return d;
  };
  const { guias } = await pedir("guias-talles");
  const idDe = new Map(guias.map((g) => [g.nombre.toLowerCase(), g.id]));
  const filas = [];
  for (const c of CRUCES) {
    const gid = idDe.get(c.guia.toLowerCase());
    if (!gid) { filas.push({ guia: c.guia, producto: c.producto, estado: "FALTA LA GUÍA (¿importaste el Excel?)" }); continue; }
    const { productos } = await pedir("guias-talles/" + gid + "/candidatos?solo=todos&q=" + encodeURIComponent(c.producto));
    const p = productos.find((x) => x.nombre === c.producto);
    if (!p) { filas.push({ guia: c.guia, producto: c.producto, estado: "NO ENCONTRÉ EL PRODUCTO" }); continue; }
    if (p.guiaActual?.id === gid) { filas.push({ guia: c.guia, producto: c.producto, estado: "ya estaba" }); continue; }
    if (!SIMULAR) await pedir("guias-talles/" + gid + "/productos", { method: "POST", body: JSON.stringify({ agregar: [p.id] }) });
    filas.push({ guia: c.guia, producto: c.producto, hoy: p.guiaActual?.nombre ?? "sin guía", estado: SIMULAR ? "se asociaría" : "asociada" });
  }
  console.table(filas);
})().catch((e) => console.error(e));
