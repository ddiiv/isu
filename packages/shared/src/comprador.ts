import { z } from "zod";

/*
 * El cartel «¿compra mayorista o minorista?» de la primera visita y su contador anónimo: lo que comparten la
 * tienda, la API y el panel.
 */
export const EVENTOS_COMPRADOR = ["cartel_visto", "eligio_mayorista", "eligio_minorista", "cerro", "entro_mayorista"] as const;
export type EventoComprador = (typeof EVENTOS_COMPRADOR)[number];
export const MedicionComprador = z.object({ evento: z.enum(EVENTOS_COMPRADOR) }).strict();

/** Lo que devuelve el panel: una fila por día (hora argentina) y evento, de los últimos 30 días. */
export interface ResumenComprador { hoy: string; desde7: string; filas: Array<{ dia: string; evento: EventoComprador; n: number }> }

export type EleccionComprador = "mayorista" | "minorista" | "cerrado";
export const CLAVE_COMPRADOR = "isu:comprador";
const VIGENCIA_MS = 30 * 86_400_000;

export const guardarComprador = (eleccion: EleccionComprador, ahora: number) => JSON.stringify({ eleccion, vence: ahora + VIGENCIA_MS });

/** La elección guardada, o null si no hay, está rota o venció (y entonces se vuelve a preguntar). */
export function leerComprador(guardado: string | null, ahora: number): EleccionComprador | null {
  try {
    const { eleccion, vence } = JSON.parse(guardado ?? "") as { eleccion?: unknown; vence?: unknown };
    if ((eleccion === "mayorista" || eleccion === "minorista" || eleccion === "cerrado") && typeof vence === "number" && vence > ahora) return eleccion;
  } catch { /* vacío o roto */ }
  return null;
}

/* Buscadores, previsualizadores de links y medidores: ni ven el cartel ni cuentan. */
const BOT = /bot|crawl|spider|slurp|lighthouse|headless|inspectiontool|facebookexternalhit|meta-external|^whatsapp|preview/i;
export const esBot = (agente: string | null | undefined) => !agente || BOT.test(agente);
