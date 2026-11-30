/*
 * Reglas de fotos de un producto.
 *
 * Hay dos clases de foto, y se usan distinto:
 *
 *   COLOR       La prenda sola, estirada o en percha, de UN color. Es la que
 *               aparece al elegir el color y la que arma la muestra del
 *               selector. Máximo 5 por color.
 *
 *   EXHIBICION  Con modelo, para la galería del producto. Puede decir qué
 *               color lleva puesto la modelo (así, al elegir ese color, se
 *               muestra primero) o ser general.
 *
 * Topes (regla del dueño, 2026-11-30): hasta 5 fotos por color, contando
 * todas las de ese color (prenda sola o con modelo), y hasta 5 generales (de
 * exhibición sin color). Un producto de 3 colores llega a 15 + 5 = 20.
 * La tarjeta de colores y la guía de talles que dibuja la tienda no cuentan.
 *
 * La base de datos aplica las mismas reglas con un trigger (ver migración
 * 0042): esta función es para avisar antes, no la única barrera.
 */

export const FOTOS_POR_COLOR = 5;
export const FOTOS_GENERALES = 5;

export const TIPOS_DE_FOTO = ["color", "exhibicion"] as const;
export type TipoDeFoto = (typeof TIPOS_DE_FOTO)[number];

/** Tope de fotos del producto: 5 × cantidad de colores + 5 generales. */
export function fotosMaximasDelProducto(cantidadDeColores: number): number {
  if (!Number.isInteger(cantidadDeColores) || cantidadDeColores < 0) {
    throw new RangeError("La cantidad de colores tiene que ser un entero ≥ 0");
  }
  return cantidadDeColores * FOTOS_POR_COLOR + FOTOS_GENERALES;
}

export interface EstadoDeFotos {
  /** fotos cargadas por color (clave del color → cantidad), de prenda sola o con modelo */
  porColor: Record<string, number>;
  /** fotos generales (exhibición sin color), sin contar las automáticas */
  generales: number;
  cantidadDeColores: number;
}

export type MotivoRechazo = "color_lleno" | "generales_llenas" | "sin_colores" | "color_inexistente";

/**
 * ¿Se puede agregar una foto más? Devuelve null si sí, o el motivo si no.
 * `colores` es la lista de colores válidos del producto.
 */
export function puedeAgregarFoto(
  estado: EstadoDeFotos,
  nueva: { tipo: TipoDeFoto; color: string | null },
  colores: readonly string[],
): MotivoRechazo | null {
  if (estado.cantidadDeColores === 0) return "sin_colores";
  if (nueva.color !== null && !colores.includes(nueva.color)) return "color_inexistente";
  if (nueva.tipo === "color" && nueva.color === null) return "color_inexistente";
  if (nueva.color !== null) return (estado.porColor[nueva.color] ?? 0) >= FOTOS_POR_COLOR ? "color_lleno" : null;
  return estado.generales >= FOTOS_GENERALES ? "generales_llenas" : null;
}

/*
 * Tamaños que se generan de cada foto al subirla (webp). La tienda elige el
 * que corresponde con srcset: nunca se redimensiona en el servidor web al
 * vuelo, que en un pico es CPU que le falta a todo lo demás.
 */
export const ANCHOS_FOTO = [400, 800, 1200] as const;
export type AnchoFoto = (typeof ANCHOS_FOTO)[number];

/** Banners de la portada (etapa 8): más anchos, para pantallas grandes. */
export const ANCHOS_BANNER = [800, 1600, 2400] as const;
export type AnchoBanner = (typeof ANCHOS_BANNER)[number];

/** clave "p/12/ab12cd34" → "<base>/p/12/ab12cd34-800.webp" */
export function urlFoto(base: string, clave: string, ancho: AnchoFoto | AnchoBanner): string {
  return `${base.replace(/\/+$/, "")}/${clave}-${ancho}.webp`;
}

/* Las claves las genera la tienda; igual se validan antes de armar una ruta con ellas. */
/** Clave de una foto de producto: p/<carpeta>/<azar>. La carpeta es al azar (las viejas, el id del producto). */
export const CLAVE_FOTO = /^p\/(\d{1,9}|[a-f0-9]{12})\/[a-z0-9]{8,40}$/;

/** Lo mínimo de una foto pública que usan estas reglas (sin traer zod al navegador). */
type FotoSimple = { clave: string; color?: string | null; auto?: "colores" | "guia" };

/**
 * Orden de las fotos generales (exhibición sin color): detrás de todo, primero las manuales, luego la tarjeta de colores
 * y al final la guía. 0 = no es general. `color === null` es lo que las distingue de las de modelo (con color).
 */
export const puestoGeneral = (f: { color?: string | null; auto?: "colores" | "guia" }) =>
  f.color !== null ? 0 : f.auto === "colores" ? 2 : f.auto === "guia" ? 3 : 1;
/** La portada de la ficha: la primera foto de modelo/color; sólo si no hay otra, una general. */
export const fotoPortada = <T extends FotoSimple>(p: { exhibicion: Array<T & { color: string | null }>; colores: Array<{ fotos: T[] }> }): T | undefined =>
  p.exhibicion.find((f) => f.color !== null) ?? p.colores.find((c) => c.fotos[0])?.fotos[0] ?? p.exhibicion[0];
/** Las generales al final (sin tocar el orden del resto). */
export const generalesAlFinal = <T extends { color?: string | null; auto?: "colores" | "guia" }>(fotos: T[]): T[] =>
  [...fotos].sort((a, b) => puestoGeneral(a) - puestoGeneral(b));
