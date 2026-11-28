import { createHash } from "node:crypto";
import type pg from "pg";
import { claveNueva, dibujarColores, dibujarGuia, procesarFoto, type Almacen } from "@isu/almacen";
import { guiaPublica, ordenarGuia, type GuiaTalles } from "@isu/shared";

/*
 * Las dos imágenes que la tienda dibuja sola de cada producto (docs/guias-talles-y-colores.md): la tarjeta de colores y la guía
 * de talles. Entran como fotos generales (exhibicion, sin color) con origen «auto/colores» y «auto/guia»; el resto de las fotos
 * no se toca. Regenerar = dibujar, subir y cambiar la fila (la imagen vieja se borra después, como en el backoffice).
 * Si los datos no cambiaron (auto_hash) no se dibuja nada.
 */
const DISENO = 1; // subirlo vuelve a dibujar todas (cambió el diseño)
const ORIGEN = { colores: "auto/colores", guia: "auto/guia" } as const;
const TEXTO = { colores: "Colores disponibles", guia: "Guía de talles" } as const;
type Cual = keyof typeof ORIGEN;
export type Resultado = "creada" | "igual" | "borrada" | "sin";

// «Único» o «sin color» no es un color que elegir.
const COLOR_UNICO = /^([uú]nico|sin color)$/i;

const resumen = (x: unknown) => createHash("sha1").update(JSON.stringify([DISENO, x])).digest("hex");

export interface DepsAuto {
  pool: pg.Pool;
  fotos: Almacen;
  /** La vidriera cambió: caché y páginas (si no se pasa, no se avisa). */
  invalidar?: (slugs: string[]) => Promise<void>;
  /** Cuánto esperar para borrar los archivos de la imagen reemplazada (la web puede seguir mostrándola un rato). */
  borrarVieja?: number;
}

async function guardar(d: DepsAuto, productoId: number, cual: Cual, nombre: string, hash: string, jpg: Buffer) {
  const proc = await procesarFoto(jpg);
  const clave = claveNueva("p");
  const archivos = () => proc.tamanos.map((t) => `${clave}-${t.ancho}.webp`);
  try {
    for (const t of proc.tamanos) await d.fotos.guardar(`${clave}-${t.ancho}.webp`, t.datos, "image/webp");
    const cli = await d.pool.connect();
    let vieja: string | undefined;
    try {
      await cli.query("BEGIN");
      await cli.query("SET LOCAL lock_timeout = '5s'");
      vieja = (await cli.query<{ clave: string }>("DELETE FROM tienda.fotos WHERE producto_id = $1 AND origen = $2 RETURNING clave", [productoId, ORIGEN[cual]])).rows[0]?.clave;
      const orden = (await cli.query<{ n: number }>("SELECT COALESCE(max(orden) + 1, 0)::int AS n FROM tienda.fotos WHERE producto_id = $1 AND tipo = 'exhibicion' AND color_id IS NULL", [productoId])).rows[0]!.n;
      await cli.query(
        "INSERT INTO tienda.fotos (producto_id, tipo, color_id, orden, clave, ancho, alto, alt, origen, auto_hash) VALUES ($1,'exhibicion',NULL,$2,$3,$4,$5,$6,$7,$8)",
        [productoId, orden, clave, proc.ancho, proc.alto, `${nombre} - ${TEXTO[cual]}`.slice(0, 160), ORIGEN[cual], hash]);
      await cli.query("COMMIT");
    } catch (e) { await cli.query("ROLLBACK").catch(() => {}); throw e; } finally { cli.release(); }
    if (vieja) borrarArchivos(d, vieja);
  } catch (e) {
    for (const a of archivos()) await d.fotos.borrar(a).catch(() => {});
    throw e;
  }
}
function borrarArchivos(d: DepsAuto, clave: string) {
  const t = setTimeout(() => { for (const w of [400, 800, 1200]) void d.fotos.borrar(`${clave}-${w}.webp`).catch(() => {}); }, d.borrarVieja ?? 60_000);
  t.unref();
}
async function quitar(d: DepsAuto, productoId: number, cual: Cual): Promise<boolean> {
  const { rows } = await d.pool.query<{ clave: string }>("DELETE FROM tienda.fotos WHERE producto_id = $1 AND origen = $2 RETURNING clave", [productoId, ORIGEN[cual]]);
  if (rows[0]) borrarArchivos(d, rows[0].clave);
  return !!rows[0];
}

/** Deja al día las dos imágenes de un producto publicado. Devuelve qué pasó con cada una. */
export async function regenerarFotosAuto(d: DepsAuto, slug: string): Promise<Record<Cual, Resultado> | null> {
  const p = (await d.pool.query<{ id: number; nombre: string; guia: GuiaTalles | null }>(
    `SELECT p.id, p.nombre, CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object('nombre', g.nombre, 'tipo', g.tipo, 'medidas', g.medidas, 'filas', g.filas, 'nota', g.nota) END AS guia
       FROM tienda.productos p LEFT JOIN tienda.guias_talles g ON g.id = p.guia_talles_id
      WHERE p.slug = $1 AND p.visible AND p.en_stocker`, [slug])).rows[0];
  if (!p) return null; // no existe o no está publicado: no se toca nada
  const actual = new Map((await d.pool.query<{ origen: string; auto_hash: string | null }>(
    "SELECT origen, auto_hash FROM tienda.fotos WHERE producto_id = $1 AND origen LIKE 'auto/%'", [p.id])).rows.map((r) => [r.origen, r.auto_hash]));
  const res = {} as Record<Cual, Resultado>;

  // Los colores que muestra la web: activos y con alguna variante activa.
  const colores = (await d.pool.query<{ nombre: string; hex: string | null; frente: string | null }>(
    `SELECT c.nombre, c.hex,
            (SELECT f.clave FROM tienda.fotos f WHERE f.color_id = c.id AND -- igual que la web (vistaSola en api/productos/consultas.ts): la prenda sola de frente se reconoce por su origen o su alt
             (f.origen ~* '(/| - )solo-frente\\s*$' OR f.alt ~* '(/| - )solo-frente\\s*$') ORDER BY f.orden, f.id LIMIT 1) AS frente
       FROM tienda.producto_colores c
      WHERE c.producto_id = $1 AND c.activo AND EXISTS (SELECT 1 FROM tienda.variantes v WHERE v.color_id = c.id AND v.activo)
      ORDER BY c.orden, c.id`, [p.id])).rows.filter((c) => !COLOR_UNICO.test(c.nombre.trim()));
  const hashColores = colores.length ? resumen([p.nombre, colores]) : null;
  if (!hashColores) res.colores = (await quitar(d, p.id, "colores")) ? "borrada" : "sin";
  else if (actual.get(ORIGEN.colores) === hashColores) res.colores = "igual";
  else {
    const dibujados = await Promise.all(colores.map(async (c) => ({
      nombre: c.nombre, hex: c.hex,
      // Con 1200 px el recorte (18% del ancho) alcanza para el cuadradito sin ponerse borroso.
      foto: c.frente ? await d.fotos.leer(`${c.frente}-1200.webp`).catch(() => null) : null,
    })));
    // Si no se pudo leer alguna foto, el hash no coincide y la próxima pasada la vuelve a dibujar.
    const completo = dibujados.every((c, i) => !colores[i]!.frente || c.foto);
    await guardar(d, p.id, "colores", p.nombre, completo ? hashColores : `${hashColores.slice(0, 30)}incompleto`, await dibujarColores({ titulo: p.nombre, colores: dibujados }));
    res.colores = "creada";
  }

  const guia = p.guia ? guiaPublica(ordenarGuia(p.guia)) : null;
  const hashGuia = guia ? resumen([p.nombre, guia]) : null;
  if (!guia || !hashGuia) res.guia = (await quitar(d, p.id, "guia")) ? "borrada" : "sin";
  else if (actual.get(ORIGEN.guia) === hashGuia) res.guia = "igual";
  else {
    await guardar(d, p.id, "guia", p.nombre, hashGuia, await dibujarGuia({ titulo: p.nombre, guia }));
    res.guia = "creada";
  }

  if (res.colores !== "igual" && res.colores !== "sin" || res.guia !== "igual" && res.guia !== "sin") await d.invalidar?.([slug]);
  return res;
}
