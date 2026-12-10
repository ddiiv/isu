"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { api, ErrorApi, fotoUrl, pesos, useDatos } from "@/lib/api";
import { Boton, Cargando, claseEntrada, Insignia, Mensaje, Paginador, Titulo, useAviso } from "@/components/ui";
import { puede, useYo } from "@/components/Marco";
import { CatalogoWhatsapp } from "@/components/CatalogoWhatsapp";
import { nombresCategorias, type Categoria, type FilaProducto } from "@/lib/catalogo";

const FILTROS: Array<[string, string]> = [
  ["todos", "Todos"], ["visibles", "Publicados"], ["ocultos", "Ocultos"], ["destacados", "Destacados"], ["nuevos", "Nuevos"], ["packs", "Se venden en pack"], ["sin_descripcion", "Sin descripción"], ["sin_seo", "Sin título SEO"],
  ["sin_medidas", "Sin peso o medidas"], ["sin_fotos", "Sin fotos"], ["agotados", "Agotados"], ["de_baja", "Dados de baja en Stocker"], ["eliminados", "Eliminados"],
];

type MuestraSeo = { id: number; nombre: string; descripcion?: string; seoTitulo?: string; seoDescripcion?: string; largos?: { seoTitulo: number; seoDescripcion: number }; error?: string };
type EstadoSeo = { corriendo: boolean; total?: number; hechos?: number; guardados?: number; saltados?: number; errores?: number };

/** Descripción y SEO con IA: una muestra sin guardar, y la corrida real con progreso. */
function SeoIa({ aviso }: { aviso: ReturnType<typeof useAviso> }) {
  const [muestra, setMuestra] = useState<MuestraSeo[] | null>(null);
  const [cargando, setCargando] = useState(false);
  const [estado, setEstado] = useState<EstadoSeo | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const parar = () => { if (timer.current) clearInterval(timer.current); timer.current = null; };
  useEffect(() => parar, []);

  function seguir() {
    parar();
    timer.current = setInterval(() => {
      // Un error de red aislado no frena el seguimiento: solo corriendo:false.
      api<EstadoSeo>("catalogo/seo/estado").then((e) => { setEstado(e); if (!e.corriendo) parar(); }, () => undefined);
    }, 4000);
  }
  // Al montar: si hay una corrida en curso (recarga de la página), retomar el seguimiento.
  useEffect(() => {
    api<EstadoSeo>("catalogo/seo/estado").then((e) => { if (e.corriendo) { setEstado(e); seguir(); } }, () => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  async function ver() {
    setCargando(true);
    try { setMuestra((await api<{ items: MuestraSeo[] }>("catalogo/seo/muestra?n=3")).items); } catch (e) { aviso.error(e); } finally { setCargando(false); }
  }
  async function generar() {
    try {
      const r = await api<{ total: number }>("catalogo/seo/generar", { metodo: "POST", cuerpo: {} });
      setEstado({ corriendo: true, total: r.total, hechos: 0, guardados: 0, errores: 0 });
      aviso.ok(`Arrancó: ${r.total} productos`);
      seguir();
    } catch (e) {
      if (e instanceof ErrorApi && e.status === 409) { aviso.ok("Ya hay una generación en curso."); seguir(); } else aviso.error(e);
    }
  }
  return (
    <div className="mb-4 rounded border border-linea p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Boton variante="borde" disabled={cargando} onClick={() => void ver()}>{cargando ? "Generando muestra…" : "Ver muestra IA (3)"}</Boton>
        <Boton variante="borde" onClick={() => void generar()}>Generar descripciones y SEO faltantes</Boton>
        {estado && (estado.corriendo
          ? <span>{estado.hechos ?? 0}/{estado.total ?? 0} (guardados {estado.guardados ?? 0}, errores {estado.errores ?? 0})</span>
          : <span>Listo: {estado.hechos ?? 0}/{estado.total ?? 0}, guardados {estado.guardados ?? 0}, saltados {estado.saltados ?? 0}, errores {estado.errores ?? 0}</span>)}
      </div>
      {muestra && (
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          {muestra.length === 0 && <p>No falta ninguno.</p>}
          {muestra.map((m) => (
            <div key={m.id} className="rounded border border-linea p-2">
              <p className="font-medium">{m.nombre}</p>
              {m.error ? <p className="text-red-700">{m.error}</p> : (
                <>
                  <p className="mt-1">{m.descripcion}</p>
                  <p className="mt-1"><b>Título ({m.largos?.seoTitulo}):</b> {m.seoTitulo}</p>
                  <p className="mt-1"><b>Meta ({m.largos?.seoDescripcion}):</b> {m.seoDescripcion}</p>
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Productos() {
  const yo = useYo();
  const operador = puede(yo, "operador");
  const sp = useSearchParams();
  const router = useRouter();
  const filtro = sp.get("filtro") ?? "todos";
  const categoria = sp.get("categoria") ?? "";
  const pagina = Number(sp.get("pagina") ?? 1) || 1;
  const [q, setQ] = useState(sp.get("q") ?? "");
  const { datos, error, cargando, setDatos } = useDatos<{ productos: FilaProducto[]; total: number; porPagina: number }>("productos", { filtro, categoria, q: sp.get("q"), pagina });
  const { datos: cats } = useDatos<{ categorias: Categoria[] }>("categorias");
  const { datos: guias } = useDatos<{ guias: Array<{ id: number; nombre: string; tipo: string }> }>("guias-talles");
  const [elegidos, setElegidos] = useState<Set<number>>(new Set());
  // Etapa 15: peso y medidas a varios a la vez (vacío = no se toca).
  const [medidas, setMedidas] = useState<{ abierto: boolean; pesoGramos: string; altoCm: string; anchoCm: string; largoCm: string }>({ abierto: false, pesoGramos: "", altoCm: "", anchoCm: "", largoCm: "" });
  const aviso = useAviso();
  const nombres = nombresCategorias(cats?.categorias ?? []);

  const ir = (c: Record<string, string | number | null>) => {
    const n = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(c)) { if (v === null || v === "") n.delete(k); else n.set(k, String(v)); }
    setElegidos(new Set());
    router.replace(`/productos?${n}`);
  };

  // Casilla de una fila: se guarda al instante (y se deshace si la API dice que no).
  async function alternar(p: FilaProducto, campo: "visible" | "destacado" | "nuevo" | "pack") {
    const valor = !p[campo];
    setDatos((d) => d && { ...d, productos: d.productos.map((x) => (x.id === p.id ? { ...x, [campo]: valor } : x)) });
    try { await api(`productos/${p.id}`, { metodo: "PATCH", cuerpo: { [campo]: valor } }); }
    catch (e) {
      setDatos((d) => d && { ...d, productos: d.productos.map((x) => (x.id === p.id ? { ...x, [campo]: !valor } : x)) });
      aviso.error(e);
    }
  }

  /** Etapa 9: un descuento marcado como liquidación con los elegidos (se edita o se termina en Descuentos). */
  async function aLiquidacion() {
    const pct = window.prompt(`¿Qué % de descuento llevan los ${elegidos.size} elegidos en Liquidación? (1 a 90)`, "30");
    if (pct === null) return;
    const porcentaje = Math.trunc(Number(pct));
    if (!(porcentaje >= 1 && porcentaje <= 90)) { aviso.error(new Error("El % va de 1 a 90.")); return; }
    const t = window.prompt("¿De qué temporada? Escribí «invierno» o «verano» (vacío: sólo en «Toda la liquidación»)", "invierno");
    if (t === null) return;
    const temporada = t.trim().toLowerCase();
    if (temporada !== "" && temporada !== "invierno" && temporada !== "verano") { aviso.error(new Error("La temporada es «invierno» o «verano».")); return; }
    try {
      await api("descuentos", { cuerpo: { nombre: `Liquidación ${temporada ? `${temporada} ` : ""}${porcentaje}% (${new Date().toLocaleDateString("es-AR")})`, porcentaje, alcance: "productos", productoIds: [...elegidos], liquidacion: true, temporada: temporada || null } });
      aviso.ok(`${elegidos.size} en Liquidación${temporada ? ` de ${temporada}` : ""} con ${porcentaje}% OFF. Se cambia o se termina en Descuentos.`);
      setElegidos(new Set());
    } catch (e) { aviso.error(e); }
  }
  async function aplicarMedidas() {
    const cambios: Record<string, number> = {};
    for (const k of ["pesoGramos", "altoCm", "anchoCm", "largoCm"] as const) if (medidas[k].trim()) cambios[k] = Math.max(1, Math.round(Number(medidas[k])));
    if (!Object.keys(cambios).length) { aviso.error(new Error("Escribí al menos un valor.")); return; }
    await masivo(cambios, "Peso y medidas guardados");
    setMedidas({ abierto: false, pesoGramos: "", altoCm: "", anchoCm: "", largoCm: "" });
  }
  /** Etapa 10: eliminar (sale de la tienda y de las listas; Stocker no lo vuelve a publicar) y restaurar. */
  async function eliminar() {
    if (!window.confirm(`¿Eliminar ${elegidos.size === 1 ? "el producto elegido" : `los ${elegidos.size} productos elegidos`}? Sale de la tienda y de esta lista, y Stocker no lo vuelve a publicar. Se puede restaurar desde el filtro «Eliminados».`)) return;
    await accion("productos/eliminar", "Eliminados");
  }
  async function accion(ruta: string, texto: string) {
    try {
      const r = await api<{ productos: number }>(ruta, { cuerpo: { ids: [...elegidos] } });
      aviso.ok(`${texto} (${r.productos} productos).`);
      setElegidos(new Set());
      setDatos(await api<{ productos: FilaProducto[]; total: number; porPagina: number }>("productos", { query: { filtro, categoria, q: sp.get("q"), pagina } }));
    } catch (e) { aviso.error(e); }
  }
  async function masivo(cambios: Record<string, unknown>, texto: string) {
    try {
      const r = await api<{ productos: number }>("productos/masivo", { cuerpo: { ids: [...elegidos], cambios } });
      aviso.ok(`${texto} (${r.productos} productos).`);
      setElegidos(new Set());
      const d = await api<{ productos: FilaProducto[]; total: number; porPagina: number }>("productos", { query: { filtro, categoria, q: sp.get("q"), pagina } });
      setDatos(d);
    } catch (e) { aviso.error(e); }
  }

  const todos = datos?.productos ?? [];
  const todosElegidos = todos.length > 0 && todos.every((p) => elegidos.has(p.id));
  return (
    <>
      <Titulo acciones={operador && (
        <span className="flex flex-wrap items-start gap-2">
          <CatalogoWhatsapp aviso={aviso} />
          <Boton variante="borde" onClick={() => api("sincronizar-catalogo", { metodo: "POST" }).then(() => aviso.ok("Se pidió el catálogo a Stocker: en un minuto está al día."), aviso.error)}>Traer cambios de Stocker</Boton>
        </span>
      )}>Productos</Titulo>
      {operador && <SeoIa aviso={aviso} />}
      <div className="mb-4 flex flex-wrap gap-2">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); ir({ q, pagina: null }); }}>
          <input className={`${claseEntrada} w-64`} placeholder="Nombre o artículo" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar" />
        </form>
        <select className={`${claseEntrada} max-w-72`} value={filtro} onChange={(e) => ir({ filtro: e.target.value, pagina: null })} aria-label="Filtro">
          {FILTROS.map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </select>
        <select className={`${claseEntrada} max-w-72`} value={categoria} onChange={(e) => ir({ categoria: e.target.value, pagina: null })} aria-label="Categoría">
          <option value="">Todas las categorías</option>
          {(cats?.categorias ?? []).map((c) => <option key={c.id} value={c.id}>{nombres.get(c.id)}</option>)}
        </select>
      </div>
      <div className="mb-4"><aviso.Aviso /></div>

      {operador && elegidos.size > 0 && filtro === "eliminados" && (
        <div className="sticky top-2 z-10 mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-marca bg-marca-claro p-3 text-sm">
          <span className="mr-2 font-bold">{elegidos.size} elegidos:</span>
          <Boton variante="borde" onClick={() => void accion("productos/restaurar", "Restaurados: quedan ocultos hasta que los publiques")}>Restaurar</Boton>
          <Boton variante="texto" onClick={() => setElegidos(new Set())}>Deseleccionar</Boton>
        </div>
      )}
      {operador && elegidos.size > 0 && filtro !== "eliminados" && (
        <div className="sticky top-2 z-10 mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-marca bg-marca-claro p-3 text-sm">
          <span className="mr-2 font-bold">{elegidos.size} elegidos:</span>
          <Boton variante="borde" onClick={() => void masivo({ nuevo: true }, "Marcados como nuevos")}>Marcar Nuevo</Boton>
          <Boton variante="borde" onClick={() => void masivo({ nuevo: false }, "Sacados de Nuevos")}>Quitar Nuevo</Boton>
          <Boton variante="borde" onClick={() => void masivo({ destacado: true }, "Destacados")}>Marcar Destacado</Boton>
          <Boton variante="borde" onClick={() => void masivo({ destacado: false }, "Sacados de Destacados")}>Quitar Destacado</Boton>
          <Boton variante="borde" onClick={() => void masivo({ pack: true }, "Se venden en pack")}>Vender en pack</Boton>
          <Boton variante="borde" onClick={() => void masivo({ pack: false }, "Sacados de Packs")}>Quitar de Packs</Boton>
          <Boton variante="borde" onClick={() => void aLiquidacion()}>Mandar a Liquidación…</Boton>
          <Boton variante="borde" onClick={() => void masivo({ visible: true }, "Publicados")}>Publicar</Boton>
          <Boton variante="borde" onClick={() => void masivo({ visible: false }, "Ocultados")}>Ocultar</Boton>
          <select className="rounded-full border border-linea bg-white px-3 py-2 font-bold" value="" aria-label="Agregar a categoría"
            onChange={(e) => e.target.value && void masivo({ agregarCategoria: Number(e.target.value) }, "Agregados a la categoría")}>
            <option value="">Agregar a categoría…</option>
            {(cats?.categorias ?? []).map((c) => <option key={c.id} value={c.id}>{nombres.get(c.id)}</option>)}
          </select>
          <select className="rounded-full border border-linea bg-white px-3 py-2 font-bold" value="" aria-label="Asignar guía de talles"
            onChange={(e) => e.target.value && void masivo({ guiaTallesId: e.target.value === "ninguna" ? null : Number(e.target.value) }, "Guía de talles asignada")}>
            <option value="">Guía de talles…</option>
            {(guias?.guias ?? []).map((g) => <option key={g.id} value={g.id}>{g.nombre}</option>)}
            <option value="ninguna">Sin guía</option>
          </select>
          <Boton variante="borde" aria-expanded={medidas.abierto} onClick={() => setMedidas((m) => ({ ...m, abierto: !m.abierto }))}>Peso y medidas…</Boton>
          <Boton variante="peligro" onClick={() => void eliminar()}>Eliminar…</Boton>
          <Boton variante="texto" onClick={() => setElegidos(new Set())}>Deseleccionar</Boton>
          {medidas.abierto && (
            <form className="flex w-full flex-wrap items-end gap-2 border-t border-marca/30 pt-3" onSubmit={(e) => { e.preventDefault(); void aplicarMedidas(); }}>
              <span className="w-full text-xs text-tinta-suave">La prenda doblada, como va en la bolsa. Lo que dejes vacío no se cambia.</span>
              {([["pesoGramos", "Peso (g)", 30000], ["altoCm", "Grosor (cm)", 100], ["anchoCm", "Ancho (cm)", 150], ["largoCm", "Largo (cm)", 150]] as const).map(([k, t, max]) => (
                <label key={k} className="text-xs font-bold">{t}
                  <input type="number" min={1} max={max} inputMode="numeric" className={`${claseEntrada} mt-1 w-28`} value={medidas[k]} onChange={(e) => setMedidas((m) => ({ ...m, [k]: e.target.value }))} />
                </label>
              ))}
              <Boton type="submit">Aplicar a {elegidos.size}</Boton>
            </form>
          )}
        </div>
      )}

      <Mensaje>{error}</Mensaje>
      {cargando && !datos ? <Cargando /> : datos && (
        <>
          <div className="overflow-x-auto rounded-2xl border border-linea bg-white">
            <table className="tabla-apilada w-full min-w-[900px] text-left text-sm">
              <thead className="border-b border-linea text-tinta-tenue"><tr>
                {operador && <th className="w-10 px-3 py-3"><input type="checkbox" aria-label="Elegir todos" checked={todosElegidos} onChange={() => setElegidos(todosElegidos ? new Set() : new Set(todos.map((p) => p.id)))} /></th>}
                <th className="px-3 py-3">Producto</th><th className="px-3 py-3">Categorías</th><th className="px-3 py-3 text-right">Precio</th><th className="px-3 py-3 text-right">Stock</th><th className="px-3 py-3">Fotos</th>
                <th className="px-3 py-3 text-center">Visible</th><th className="px-3 py-3 text-center">Destacado</th><th className="px-3 py-3 text-center">Nuevo</th><th className="px-3 py-3 text-center">Pack</th>
              </tr></thead>
              <tbody className="divide-y divide-linea">
                {todos.map((p) => (
                  <tr key={p.id} className={elegidos.has(p.id) ? "bg-marca-claro/50" : "hover:bg-fondo-suave"}>
                    {operador && <td className="px-3 py-2"><input type="checkbox" aria-label={`Elegir ${p.nombre}`} checked={elegidos.has(p.id)} onChange={() => setElegidos((s) => { const n = new Set(s); if (n.has(p.id)) n.delete(p.id); else n.add(p.id); return n; })} /></td>}
                    <td className="px-3 py-2">
                      <Link href={`/productos/${p.slug}`} className="flex items-center gap-3">
                        <span className="size-12 shrink-0 overflow-hidden rounded-lg bg-fondo-suave">{p.foto && <img src={fotoUrl(p.foto)} alt="" className="size-full object-cover" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />}</span>
                        <span><span className="font-bold text-marca hover:underline">{p.nombre}</span><br /><span className="text-xs text-tinta-tenue">{p.sku}{!p.enStocker && " · baja en Stocker"}{p.resenas > 0 && ` · ★ ${p.estrellas?.toFixed(1)} (${p.resenas})`}</span>
                          {!p.conMedidas && <><br /><Insignia clase="bg-amber-50 text-amber-900">Sin peso o medidas</Insignia></>}</span>
                      </Link>
                    </td>
                    <td className="px-3 py-2 text-xs" data-etiqueta="Categorías">{p.categorias.map((c) => nombres.get(c)).filter(Boolean).join(", ") || <span className="text-oferta">Sin categoría</span>}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right" data-etiqueta="Precio">{pesos(p.precio)}</td>
                    <td className="px-3 py-2 text-right" data-etiqueta="Stock">{p.stock}</td>
                    <td className="px-3 py-2" data-etiqueta="Fotos">{p.fotos ? `${p.fotos}/${p.colores * 5}` : <Insignia clase="bg-red-50 text-oferta">Sin fotos</Insignia>}</td>
                    {(["visible", "destacado", "nuevo", "pack"] as const).map((campo) => (
                      <td key={campo} className="celdas-casillas px-3 py-2 text-center" data-etiqueta={{ visible: "Visible", destacado: "Destacado", nuevo: "Nuevo", pack: "Pack" }[campo]}>
                        <input type="checkbox" className="size-4 accent-[var(--color-marca)]" aria-label={`${campo} ${p.nombre}`} checked={p[campo]} disabled={!operador} onChange={() => void alternar(p, campo)} />
                      </td>
                    ))}
                  </tr>
                ))}
                {!todos.length && <tr><td colSpan={10} className="px-4 py-10 text-center text-tinta-tenue">No hay productos con ese filtro.</td></tr>}
              </tbody>
            </table>
          </div>
          <Paginador pagina={pagina} total={datos.total} porPagina={datos.porPagina} onCambiar={(n) => ir({ pagina: n })} />
        </>
      )}
    </>
  );
}

export default function Pagina() { return <Suspense fallback={<Cargando />}><Productos /></Suspense>; }
