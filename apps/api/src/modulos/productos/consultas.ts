import type pg from "pg";
import { conRebaja, type Descuentos } from "../../lib/descuentos.js";
import {
  compararTalles, normalizar, STOCK_VISIBLE_MAX, GuiaTalles, guiaPublica,
  type FotoPublica, type GuiaPublica, type ProductoDetalle, type ProductoTarjeta,
} from "@isu/shared";

/*
 * Consultas del catálogo público.
 *
 * Todo lo que se muestra cumple las tres condiciones: visible (lo decide la
 * tienda), en_stocker (sigue en el catálogo de Stocker) y al menos una
 * variante activa. El armado de la tarjeta se hace en cuatro consultas por
 * índice (productos, variantes, colores, fotos) en vez de una gigante: es
 * más fácil de leer y cada una usa su índice.
 */


interface FilaProducto { id: number; slug: string; nombre: string; creado_en: Date; nuevo: boolean }
interface FilaVariante { producto_id: number; color_id: number | null; talle: string | null; precio: number; precio_mayorista: number | null; stock: number }
interface FilaColor { id: number; producto_id: number; clave: string; nombre: string; hex: string | null }
interface FilaFoto { producto_id: number; tipo: "color" | "exhibicion"; color_id: number | null; clave: string; ancho: number | null; alto: number | null; alt: string | null; origen: string | null }

/** La vista la dice el final de `origen` («ia/…/Solo-Frente») o, si no, del texto alternativo («Nombre - Color - Solo-Frente»). */
const SOLO = /(?:\/| - )solo-(frente|espalda)\s*$/i;
export const vistaSola = (f: { origen: string | null; alt: string | null }) =>
  (SOLO.exec(f.origen ?? "") ?? SOLO.exec(f.alt ?? ""))?.[1]!.toLowerCase() as "frente" | "espalda" | undefined;

/*
 * Portada (regla del dueño, tienda y mayorista): la prenda sola de frente; si no hay, una de modelo; si no, ninguna.
 * Puesto 0 = sola de frente, 1 = modelo u otra foto, 2 = nunca es portada (espaldas y las tarjetas automáticas).
 */
const ESPALDA = /(?:\/| - )(?:solo-)?espalda\s*$/i;
export const puestoPortada = (f: { origen: string | null; alt: string | null }) =>
  vistaSola(f) === "frente" ? 0 : f.origen?.startsWith("auto/") || ESPALDA.test(f.origen ?? "") || ESPALDA.test(f.alt ?? "") ? 2 : 1;
/** Lo mismo en SQL. */
const PUESTO_PORTADA = (a = "") =>
  `(CASE WHEN COALESCE(${a}origen, '') ~* '(/| - )solo-frente[[:space:]]*$' OR COALESCE(${a}alt, '') ~* '(/| - )solo-frente[[:space:]]*$' THEN 0
         WHEN COALESCE(${a}origen, '') LIKE 'auto/%' OR COALESCE(${a}origen, '') ~* '(/| - )(solo-)?espalda[[:space:]]*$' OR COALESCE(${a}alt, '') ~* '(/| - )(solo-)?espalda[[:space:]]*$' THEN 2 ELSE 1 END)`;

/** Foto general: de exhibición y sin color. Va detrás de todo y sólo es portada si el producto no tiene otra foto. */
const esGeneral = (f: { tipo: string; color_id: number | null }) => f.tipo === "exhibicion" && f.color_id === null;
/** Lo mismo en SQL, como puesto: 0 las demás, 2 las manuales, 3 la tarjeta de colores y 4 la guía de talles (las dos automáticas). */
const GENERAL_AL_FINAL = (a = "") =>
  `(CASE WHEN ${a}tipo = 'exhibicion' AND ${a}color_id IS NULL THEN CASE ${a}origen WHEN 'auto/colores' THEN 3 WHEN 'auto/guia' THEN 4 ELSE 2 END ELSE 0 END)`;

const foto = (f: FilaFoto | undefined): FotoPublica | null => {
  if (!f) return null;
  const solo = vistaSola(f);
  const auto = esGeneral(f) ? (f.origen === "auto/colores" ? "colores" : f.origen === "auto/guia" ? "guia" : undefined) : undefined;
  return { clave: f.clave, ancho: f.ancho, alto: f.alto, alt: f.alt, ...(solo && { solo }), ...(auto && { auto }) };
};

export async function tarjetas(pool: pg.Pool, productos: FilaProducto[], mostrarAgotados: boolean, desc: Descuentos): Promise<ProductoTarjeta[]> {
  if (!productos.length) return [];
  const ids = productos.map((p) => p.id);
  const [vs, cs, fs, extra] = await Promise.all([
    pool.query<FilaVariante>(
      "SELECT producto_id, color_id, talle, precio, precio_mayorista, stock FROM tienda.variantes WHERE producto_id = ANY($1::int[]) AND activo ORDER BY orden",
      [ids],
    ),
    pool.query<FilaColor>(
      "SELECT id, producto_id, clave, nombre, hex FROM tienda.producto_colores WHERE producto_id = ANY($1::int[]) AND activo ORDER BY orden, id",
      [ids],
    ),
    pool.query<FilaFoto>(
      `SELECT producto_id, tipo, color_id, clave, ancho, alto, alt, origen FROM tienda.fotos
        WHERE producto_id = ANY($1::int[]) ORDER BY ${GENERAL_AL_FINAL()}, (tipo = 'exhibicion') DESC, orden, id`,
      [ids],
    ),
    // Etapa 8: si se vende en pack y el resumen de sus reseñas.
    pool.query<{ id: number; pack: boolean; liquidacion: boolean; resenas_cantidad: number; resenas_promedio: string | null }>(
      `SELECT p.id, p.pack, ${EN_LIQUIDACION} AS liquidacion, p.resenas_cantidad, p.resenas_promedio FROM tienda.productos p WHERE p.id = ANY($1::int[])`, [ids],
    ),
  ]);
  const E = new Map(extra.rows.map((r) => [r.id, r]));
  const agrupar = <T extends { producto_id: number }>(filas: T[]) => {
    const m = new Map<number, T[]>();
    for (const f of filas) m.set(f.producto_id, [...(m.get(f.producto_id) ?? []), f]);
    return m;
  };
  const V = agrupar(vs.rows), C = agrupar(cs.rows), F = agrupar(fs.rows);
  const [rebajas, vencen] = await Promise.all([desc.para(ids), desc.vence(ids)]);

  const salida: ProductoTarjeta[] = [];
  for (const p of productos) {
    const variantes = V.get(p.id) ?? [];
    if (!variantes.length) continue;
    const conStock = variantes.filter((v) => v.stock > 0);
    const agotado = conStock.length === 0;
    if (agotado && !mostrarAgotados) continue;
    const pct = rebajas.get(p.id) ?? 0;
    const precios = (agotado ? variantes : conStock).map((v) => conRebaja(v.precio, pct, v.precio_mayorista));
    const preciosLista = (agotado ? variantes : conStock).map((v) => v.precio);
    const fotos = F.get(p.id) ?? [];
    const usados = new Set(variantes.map((v) => v.color_id));
    // En la grilla va primero la prenda sola de frente; las de modelo se ven al pasar el mouse y en la ficha.
    const frentes = fotos.filter((f) => vistaSola(f) === "frente");
    const frenteDe = (id: number | undefined) => frentes.find((f) => f.color_id === id);
    const colores = (C.get(p.id) ?? []).filter((c) => usados.has(c.id)).map((c) => ({
      clave: c.clave,
      nombre: c.nombre,
      hex: c.hex,
      foto: foto(frenteDe(c.id) ?? fotos.find((f) => f.tipo === "color" && f.color_id === c.id && puestoPortada(f) < 2)
        ?? fotos.find((f) => f.color_id === c.id && puestoPortada(f) < 2)),
      hay: conStock.some((v) => v.color_id === c.id),
    }));
    // Sin foto sola de frente: la primera de exhibición; si no hay, la de color del primer color con stock.
    const primerColor = colores.find((c) => c.hay) ?? colores[0];
    const idPrimer = (C.get(p.id) ?? []).find((c) => c.clave === primerColor?.clave)?.id;
    // Las generales van al final y sólo son portada si no hay ninguna otra foto.
    const ordenadas = [
      ...fotos.filter((f) => f.tipo === "exhibicion" && !esGeneral(f)),
      ...fotos.filter((f) => f.tipo === "color" && f.color_id === idPrimer),
      ...fotos.filter((f) => f.tipo === "color" && f.color_id !== idPrimer),
      ...fotos.filter(esGeneral),
    ];
    // La del primer color con stock; si ese no la tiene, la de otro color (primero los que hay).
    const porColor = [...colores].sort((a, b) => Number(b.hay) - Number(a.hay))
      .map((c) => frenteDe((C.get(p.id) ?? []).find((x) => x.clave === c.clave)?.id)).find(Boolean);
    const principal = frenteDe(idPrimer) ?? porColor ?? frentes[0] ?? ordenadas.find((f) => puestoPortada(f) < 2);
    const resto = ordenadas.filter((f) => f !== principal);
    const sinGenerales = resto.filter((f) => !esGeneral(f));
    const modelos = sinGenerales.filter((f) => !vistaSola(f));
    const segunda = (principal && modelos.find((f) => f.color_id === principal.color_id)) ?? modelos[0] ?? sinGenerales[0];
    salida.push({
      id: p.id,
      slug: p.slug,
      nombre: p.nombre,
      precio: Math.min(...precios),
      precioHasta: Math.max(...precios),
      precioLista: pct ? Math.min(...preciosLista) : null,
      descuento: pct || null,
      descuentoHasta: pct ? vencen.get(p.id) ?? null : null,
      foto: foto(principal),
      fotoHover: foto(segunda),
      colores,
      talles: [...new Set(conStock.map((v) => v.talle).filter((t): t is string => !!t))].sort(compararTalles),
      agotado,
      // "Nuevo" lo marca el backoffice con una casilla.
      nuevo: p.nuevo,
      creadoEn: p.creado_en.toISOString(),
      pack: E.get(p.id)?.pack ?? false,
      liquidacion: E.get(p.id)?.liquidacion ?? false,
      resenas: resumen(E.get(p.id)),
    });
  }
  // Lo que hay primero; dentro de cada grupo, lo más nuevo primero (el orden de la consulta).
  return salida.sort((a, b) => Number(a.agotado) - Number(b.agotado));
}

export type Temporada = "invierno" | "verano";
export const TEMPORADAS: readonly Temporada[] = ["invierno", "verano"];
const PUBLICABLE = "p.visible AND p.en_stocker";
/** El producto `p` tiene alguna variante a la venta. */
export const CON_STOCK = "EXISTS (SELECT 1 FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo AND v.stock > 0)";
/**
 * Etapa 9: el producto `p` está en Liquidación (le toca un descuento vigente marcado como liquidación).
 * Mismas reglas que lib/descuentos.ts: una categoría de arriba incluye sus subcategorías.
 */
/** El descuento `d` está activo, todavía no terminó (vigente o programado) y le toca al producto `p`. */
export const NO_TERMINADO_DE_P = `d.activo AND (d.hasta IS NULL OR d.hasta > now()) AND (d.evento_id IS NULL OR tienda.evento_vigente(d.evento_id))
    AND (d.alcance = 'todo' OR (d.alcance = 'productos' AND p.id = ANY(d.producto_ids))
      OR (d.alcance = 'categorias' AND EXISTS (SELECT 1 FROM tienda.producto_categorias pcl JOIN tienda.categorias cl ON cl.id = pcl.categoria_id
            WHERE pcl.producto_id = p.id AND (cl.id = ANY(d.categoria_ids) OR cl.padre_id = ANY(d.categoria_ids)))))`;
/** El descuento `d` está vigente y le toca al producto `p`. */
export const DESCUENTO_VIGENTE_DE_P = `(d.desde IS NULL OR d.desde <= now()) AND ${NO_TERMINADO_DE_P}`;
export const enLiquidacion = (temporada?: Temporada) => `EXISTS (SELECT 1 FROM tienda.descuentos d
  WHERE d.liquidacion${temporada ? ` AND d.temporada = '${temporada}'` : ""} AND ${DESCUENTO_VIGENTE_DE_P})`;
/** Relámpago: un descuento marcado como tal (dura 48 horas o menos, lo valida el backoffice). */
export const FIN_RELAMPAGO = "d.relampago";
export const EN_RELAMPAGO = `EXISTS (SELECT 1 FROM tienda.descuentos d WHERE ${FIN_RELAMPAGO} AND ${DESCUENTO_VIGENTE_DE_P})`;
export const HORAS_RELAMPAGO = 48;
/** El producto `p` tiene un descuento vigente atado a un evento de temporada vigente (Navidad…): la sección «Amigo invisible». */
export const EN_EVENTO = `EXISTS (SELECT 1 FROM tienda.descuentos d WHERE d.evento_id IS NOT NULL AND ${DESCUENTO_VIGENTE_DE_P})`;
export const EN_LIQUIDACION = enLiquidacion();
/** El producto `p` está en la categoría $N o en alguna de sus hijas. */
const EN_CATEGORIA = (n: number) => `EXISTS (SELECT 1 FROM tienda.producto_categorias pcc JOIN tienda.categorias cc ON cc.id = pcc.categoria_id AND cc.visible
  WHERE pcc.producto_id = p.id AND (cc.id = $${n} OR cc.padre_id = $${n}))`;

/** numeric de Postgres llega como texto: "4.67" → 4.7 (una decimal alcanza). */
export const resumen = (r: { resenas_cantidad: number; resenas_promedio: string | null } | undefined) => ({
  cantidad: r?.resenas_cantidad ?? 0,
  promedio: r?.resenas_promedio && r.resenas_cantidad ? Math.round(Number(r.resenas_promedio) * 10) / 10 : null,
});

export async function productosDeCategoria(pool: pg.Pool, categoriaId: number, limite = 1000, soloConStock = false): Promise<FilaProducto[]> {
  // La categoría y sus hijas: /mujer muestra todo lo de Mujer.
  const { rows } = await pool.query<FilaProducto>(
    `SELECT DISTINCT p.id, p.slug, p.nombre, p.creado_en, p.nuevo
       FROM tienda.productos p
       JOIN tienda.producto_categorias pc ON pc.producto_id = p.id
       JOIN tienda.categorias c ON c.id = pc.categoria_id AND c.visible
      WHERE ${PUBLICABLE} AND (c.id = $1 OR c.padre_id = $1)
        AND (NOT $3 OR EXISTS (SELECT 1 FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo AND v.stock > 0))
      ORDER BY p.creado_en DESC, p.id DESC
      LIMIT $2`,
    [categoriaId, Math.min(limite, 1000), soloConStock],
  );
  return rows;
}

/*
 * Colecciones elegidas a mano en el backoffice. "Nuevos": lo marcado como
 * nuevo, lo último marcado primero. "Destacados": por el orden que le dieron.
 * Etapa 9: "Packs" y "Liquidación" se pueden pedir de una categoría de arriba
 * (/packs/hombre, /liquidacion/mujer); Liquidación, sólo lo que tiene stock.
 */
export async function coleccion(pool: pg.Pool, cual: "nuevos" | "destacados" | "packs" | "liquidacion" | "relampago" | "evento", limite: number, categoriaId: number | null = null, temporada?: Temporada): Promise<FilaProducto[]> {
  const enCategoria = categoriaId === null ? "" : ` AND ${EN_CATEGORIA(2)}`;
  const params = categoriaId === null ? [limite] : [limite, categoriaId];
  const { rows } = await pool.query<FilaProducto>(
    cual === "packs"
      ? `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
          WHERE p.pack AND p.visible AND p.en_stocker${enCategoria} ORDER BY p.pack_orden, p.id DESC LIMIT $1`
      : cual === "liquidacion"
      ? `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
          WHERE ${PUBLICABLE} AND ${enLiquidacion(temporada)} AND ${CON_STOCK}${enCategoria} ORDER BY p.creado_en DESC, p.id DESC LIMIT $1`
      : cual === "relampago"
      ? `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
          WHERE ${PUBLICABLE} AND ${EN_RELAMPAGO} AND ${CON_STOCK} ORDER BY p.creado_en DESC, p.id DESC LIMIT $1`
      : cual === "evento"
      ? `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
          WHERE ${PUBLICABLE} AND ${EN_EVENTO} AND ${CON_STOCK} ORDER BY p.creado_en DESC, p.id DESC LIMIT $1`
      : cual === "nuevos"
      ? `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
          WHERE p.nuevo AND p.visible AND p.en_stocker${enCategoria} ORDER BY p.nuevo_desde DESC NULLS LAST, p.id DESC LIMIT $1`
      : `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
          WHERE p.destacado AND p.visible AND p.en_stocker${enCategoria} ORDER BY p.destacado_orden, p.id DESC LIMIT $1`,
    params,
  );
  return rows;
}

/*
 * Etapa 9: las fotos del menú. Para cada categoría de arriba (Hombre, Mujer,
 * Niños), una o dos prendas que la representen: las destacadas de esa
 * categoría primero, después las marcadas como nuevas y si no, lo último que
 * entró. Sólo con stock y con foto.
 */
export async function fotosDelMenu(pool: pg.Pool): Promise<Array<{ categoria: string; productos: Array<{ slug: string; nombre: string; foto: { clave: string; ancho: number | null; alto: number | null; alt: string | null } }> }>> {
  const { rows } = await pool.query<{ categoria: string; slug: string; nombre: string; clave: string; ancho: number | null; alto: number | null }>(
    `SELECT arriba.slug AS categoria, x.slug, x.nombre, x.clave, x.ancho, x.alto
       FROM tienda.categorias arriba
       CROSS JOIN LATERAL (
         SELECT p.slug, p.nombre, f.clave, f.ancho, f.alto
           FROM tienda.productos p
           JOIN LATERAL (SELECT clave, ancho, alto FROM tienda.fotos WHERE producto_id = p.id AND ${PUESTO_PORTADA()} < 2
                          ORDER BY ${PUESTO_PORTADA()}, ${GENERAL_AL_FINAL()}, (tipo = 'exhibicion') DESC, orden, id LIMIT 1) f ON true
          WHERE ${PUBLICABLE} AND ${CON_STOCK}
            AND EXISTS (SELECT 1 FROM tienda.producto_categorias pcm JOIN tienda.categorias cm ON cm.id = pcm.categoria_id AND cm.visible
                         WHERE pcm.producto_id = p.id AND (cm.id = arriba.id OR cm.padre_id = arriba.id))
          ORDER BY p.destacado DESC, p.destacado_orden, p.nuevo DESC, p.creado_en DESC, p.id DESC
          LIMIT 2) x
      WHERE arriba.padre_id IS NULL AND arriba.visible
      ORDER BY arriba.orden, arriba.id`);
  const salida = new Map<string, Array<{ slug: string; nombre: string; foto: { clave: string; ancho: number | null; alto: number | null; alt: string | null } }>>();
  for (const r of rows) salida.set(r.categoria, [...(salida.get(r.categoria) ?? []), { slug: r.slug, nombre: r.nombre, foto: { clave: r.clave, ancho: r.ancho, alto: r.alto, alt: r.nombre } }]);
  return [...salida].map(([categoria, productos]) => ({ categoria, productos }));
}

export async function productosNuevos(pool: pg.Pool, limite: number): Promise<FilaProducto[]> {
  const { rows } = await pool.query<FilaProducto>(
    `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
      WHERE ${PUBLICABLE} AND EXISTS (SELECT 1 FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo AND v.stock > 0)
      ORDER BY p.creado_en DESC, p.id DESC LIMIT $1`,
    [limite],
  );
  return rows;
}

/*
 * Búsqueda: cada palabra como prefijo ("rem neg" encuentra "Remera negra"),
 * sin tildes. El texto del usuario NUNCA se arma dentro del SQL: se reduce a
 * [a-z0-9] y va como parámetro. También busca por SKU padre exacto (lo que
 * dice la etiqueta del local).
 */
export function consultaDeBusqueda(q: string): string | null {
  const palabras = normalizar(q).split(/[^a-z0-9]+/).filter((p) => p.length >= 1).slice(0, 8);
  if (!palabras.length) return null;
  return palabras.map((p) => `${p}:*`).join(" & ");
}

export async function buscar(pool: pg.Pool, q: string, limite: number): Promise<FilaProducto[]> {
  const ts = consultaDeBusqueda(q);
  if (!ts) return [];
  const { rows } = await pool.query<FilaProducto>(
    `SELECT p.id, p.slug, p.nombre, p.creado_en, p.nuevo FROM tienda.productos p
      WHERE ${PUBLICABLE} AND (p.busqueda @@ to_tsquery('simple', $1) OR upper(p.stocker_padre) = upper($2))
      ORDER BY (upper(p.stocker_padre) = upper($2)) DESC, ts_rank(p.busqueda, to_tsquery('simple', $1)) DESC, p.creado_en DESC
      LIMIT $3`,
    [ts, q.trim().slice(0, 60), limite],
  );
  return rows;
}

export async function detalle(pool: pg.Pool, slug: string, desc: Descuentos): Promise<ProductoDetalle | null> {
  const { rows } = await pool.query<{
    id: number; slug: string; nombre: string; descripcion: string | null; seo_titulo: string | null; seo_descripcion: string | null;
    stocker_padre: string; categoria_id: number | null; actualizado_en: Date;
    guia: Record<string, unknown> | null; guia_en: Date | null;
    pack: boolean; liquidacion: boolean; composicion: string | null; resenas_cantidad: number; resenas_promedio: string | null;
    video: string | null;
  }>(
    `SELECT p.id, p.slug, p.nombre, COALESCE(p.descripcion, p.stocker_descripcion) AS descripcion, p.seo_titulo, p.seo_descripcion,
            p.stocker_padre, p.categoria_id, p.actualizado_en, p.pack, ${EN_LIQUIDACION} AS liquidacion, p.composicion, p.resenas_cantidad, p.resenas_promedio,
            CASE WHEN p.video_publicado THEN p.video_clave END AS video,
            CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object('nombre', g.nombre, 'tipo', g.tipo, 'medidas', g.medidas, 'filas', g.filas, 'nota', g.nota) END AS guia,
            g.actualizado_en AS guia_en
       FROM tienda.productos p LEFT JOIN tienda.guias_talles g ON g.id = p.guia_talles_id
      WHERE p.slug = $1 AND ${PUBLICABLE}`,
    [slug],
  );
  const p = rows[0];
  if (!p) return null;

  const [vs, cs, fs, migas] = await Promise.all([
    pool.query<{ sku: string; color_id: number | null; talle: string | null; precio: number; precio_mayorista: number | null; stock: number; actualizado_en: Date }>(
      "SELECT sku, color_id, talle, precio, precio_mayorista, stock, actualizado_en FROM tienda.variantes WHERE producto_id = $1 AND activo ORDER BY orden, id",
      [p.id],
    ),
    pool.query<FilaColor>("SELECT id, producto_id, clave, nombre, hex FROM tienda.producto_colores WHERE producto_id = $1 AND activo ORDER BY orden, id", [p.id]),
    pool.query<FilaFoto>(`SELECT producto_id, tipo, color_id, clave, ancho, alto, alt, origen FROM tienda.fotos WHERE producto_id = $1 ORDER BY ${GENERAL_AL_FINAL()}, orden, id`, [p.id]),
    pool.query<{ nombre: string; slug: string; padre_nombre: string | null; padre_slug: string | null }>(
      `SELECT c.nombre, c.slug, pa.nombre AS padre_nombre, pa.slug AS padre_slug
         FROM tienda.categorias c LEFT JOIN tienda.categorias pa ON pa.id = c.padre_id
        WHERE c.id = $1 AND c.visible AND (pa.id IS NULL OR pa.visible)`,
      [p.categoria_id],
    ),
  ]);
  if (!vs.rows.length) return null;

  const colorPorId = new Map(cs.rows.map((c) => [c.id, c]));
  const usados = new Set(vs.rows.map((v) => v.color_id));
  const colores = cs.rows.filter((c) => usados.has(c.id)).map((c) => ({
    clave: c.clave, nombre: c.nombre, hex: c.hex,
    fotos: fs.rows.filter((f) => f.tipo === "color" && f.color_id === c.id).map((f) => foto(f)!),
  }));
  const conStock = vs.rows.filter((v) => v.stock > 0);
  const pct = (await desc.para([p.id])).get(p.id) ?? 0;
  const hasta = pct ? (await desc.vence([p.id])).get(p.id) ?? null : null;
  const base = conStock.length ? conStock : vs.rows;
  const precios = base.map((v) => conRebaja(v.precio, pct, v.precio_mayorista));
  const m = migas.rows[0];
  const ultimo = Math.max(p.actualizado_en.getTime(), p.guia_en?.getTime() ?? 0, ...vs.rows.map((v) => v.actualizado_en.getTime()));

  return {
    id: p.id,
    slug: p.slug,
    nombre: p.nombre,
    descripcion: p.descripcion,
    seoTitulo: p.seo_titulo,
    seoDescripcion: p.seo_descripcion,
    sku: p.stocker_padre,
    migas: !m ? [] : m.padre_slug
      ? [{ nombre: m.padre_nombre!, ruta: `/${m.padre_slug}` }, { nombre: m.nombre, ruta: `/${m.padre_slug}/${m.slug}` }]
      : [{ nombre: m.nombre, ruta: `/${m.slug}` }],
    colores,
    exhibicion: fs.rows.filter((f) => f.tipo === "exhibicion").map((f) => ({ ...foto(f)!, color: f.color_id ? colorPorId.get(f.color_id)?.clave ?? null : null })),
    variantes: vs.rows.map((v) => ({
      sku: v.sku,
      color: v.color_id ? colorPorId.get(v.color_id)?.clave ?? null : null,
      talle: v.talle,
      precio: conRebaja(v.precio, pct, v.precio_mayorista),
      precioLista: pct ? v.precio : null,
      // El número exacto no viaja: con saber si hay (y si quedan pocas) alcanza.
      stock: Math.min(v.stock, STOCK_VISIBLE_MAX),
    })),
    precio: Math.min(...precios),
    precioHasta: Math.max(...precios),
    precioLista: pct ? Math.min(...base.map((v) => v.precio)) : null,
    descuento: pct || null,
    descuentoHasta: hasta,
    agotado: conStock.length === 0,
    guiaTalles: guiaDe(p.guia),
    actualizadoEn: new Date(ultimo).toISOString(),
    pack: p.pack,
    liquidacion: p.liquidacion,
    composicion: p.composicion,
    resenas: resumen(p),
    video: p.video,
  };
}

/** La guía guardada, validada otra vez: si algo quedó mal en la base, mejor sin guía que una guía rota. */
export function guiaDe(g: Record<string, unknown> | null): GuiaPublica | null {
  if (!g) return null;
  const r = GuiaTalles.safeParse(g);
  return r.success ? guiaPublica(r.data) : null;
}

/*
 * Lo que el sitio mayorista toma de la tienda: las fotos y la guía de talles
 * de cada producto, por SKU padre. Precios, variantes y stock no: esos los
 * lee de Stocker. Cada foto lleva los SKU de las variantes de su color, que
 * son los mismos en el mayorista: así el color se cruza aunque los nombres
 * difieran ("Negra" / "Negro"). Con los SKU de todas las variantes el
 * mayorista engancha aunque el SKU padre no coincida, como el importador.
 * Incluye productos que no se publican.
 */
export async function paraMayorista(pool: pg.Pool) {
  const [ps, fs] = await Promise.all([
    // El SKU padre se puede repetir: primero el visible, y el mayorista se queda con el primero.
    pool.query<{ id: number; sku: string; variantes: string[] | null; guia: Record<string, unknown> | null }>(
      `SELECT p.id, p.stocker_padre AS sku, (SELECT array_agg(v.sku ORDER BY v.id) FROM tienda.variantes v WHERE v.producto_id = p.id) AS variantes,
              CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object('nombre', g.nombre, 'tipo', g.tipo, 'medidas', g.medidas, 'filas', g.filas, 'nota', g.nota) END AS guia
         FROM tienda.productos p LEFT JOIN tienda.guias_talles g ON g.id = p.guia_talles_id
        ORDER BY p.visible DESC, p.id`,
    ),
    // El mayorista usa la primera como portada: va ordenada por la misma regla que la tienda.
    pool.query<{ producto_id: number; clave: string; color: string | null; skus: string[] | null; puesto: number }>(
      `SELECT f.producto_id, f.clave, c.nombre AS color, ${PUESTO_PORTADA("f.")} AS puesto,
              (SELECT array_agg(v.sku ORDER BY v.orden, v.id) FROM tienda.variantes v WHERE v.color_id = f.color_id) AS skus
         FROM tienda.fotos f LEFT JOIN tienda.producto_colores c ON c.id = f.color_id
        ORDER BY f.producto_id, puesto, f.tipo = 'color', f.orden, f.id`,
    ),
  ]);
  const fotos = new Map<number, Array<{ clave: string; color: string | null; skus: string[] }>>();
  // Sin ninguna que sirva de portada (sólo espaldas o tarjetas): no se manda nada.
  const conPortada = new Set(fs.rows.filter((f) => f.puesto < 2).map((f) => f.producto_id));
  for (const f of fs.rows) {
    if (!conPortada.has(f.producto_id)) continue;
    if (!fotos.has(f.producto_id)) fotos.set(f.producto_id, []);
    fotos.get(f.producto_id)!.push({ clave: f.clave, color: f.color, skus: f.skus ?? [] });
  }
  return ps.rows
    .map((p) => ({ sku: p.sku, variantes: p.variantes ?? [], fotos: fotos.get(p.id) ?? [], guia: guiaDe(p.guia) }))
    .filter((p) => p.fotos.length || p.guia);
}

export async function slugsPublicables(pool: pg.Pool) {
  // Con hasta 5 fotos (la principal primero): el sitemap las declara y Google Imágenes las encuentra antes.
  const { rows } = await pool.query<{ slug: string; nombre: string; actualizado_en: Date; fotos: string[] }>(
    `SELECT p.slug, p.nombre, GREATEST(p.actualizado_en, max(v.actualizado_en)) AS actualizado_en,
            COALESCE((SELECT array_agg(f.clave ORDER BY ${GENERAL_AL_FINAL("f.")}, (f.tipo = 'exhibicion') DESC, f.orden, f.id)
                        FROM (SELECT * FROM tienda.fotos f WHERE f.producto_id = p.id ORDER BY ${GENERAL_AL_FINAL("f.")}, (f.tipo = 'exhibicion') DESC, f.orden, f.id LIMIT 5) f), '{}') AS fotos
       FROM tienda.productos p JOIN tienda.variantes v ON v.producto_id = p.id AND v.activo
      WHERE ${PUBLICABLE} GROUP BY p.id ORDER BY p.id LIMIT 45000`,
  );
  return rows.map((r) => ({ slug: r.slug, nombre: r.nombre, actualizadoEn: r.actualizado_en.toISOString(), fotos: r.fotos }));
}

export async function leerAjuste<T>(pool: pg.Pool, clave: string, porDefecto: T): Promise<T> {
  const { rows } = await pool.query<{ valor: T }>("SELECT valor FROM tienda.ajustes WHERE clave = $1", [clave]);
  return rows[0]?.valor ?? porDefecto;
}
