import { createHash } from "node:crypto";
import type pg from "pg";

/*
 * La compra pagada a Google Analytics 4 desde el servidor (Measurement Protocol). El evento del navegador se pierde
 * cuando quien compra no vuelve a la página del pedido (transferencias confirmadas después, Mercado Pago sin volver,
 * bloqueadores): éste no. GA4 descarta la repetida por transaction_id, así que las dos juntas cuentan una vez.
 *
 * Con cookies aceptadas va el client_id y la sesión del navegador (la venta queda atribuida a su visita); sin
 * consentimiento, un client_id derivado del número de pedido y ningún dato personal: sólo la venta.
 */
export interface ConfigGa { medicionId: string; apiSecret: string; url: string }

interface Fila { numero: string; total: number; envio: number; pagado_en: Date | null; medicion: { gaCid?: string; gaSid?: string } | null; cupon_codigo: string | null }

const pesos = (c: number) => Math.round(c) / 100;

export function crearCompraGa(o: { pool: pg.Pool; ga: ConfigGa }) {
  async function compra(numero: string) {
    const p = (await o.pool.query<Fila>(
      "SELECT numero, total, envio, pagado_en, medicion, cupon_codigo FROM tienda.pedidos WHERE numero = $1", [numero])).rows[0];
    if (!p) return { motivo: "no_existe" };
    if (!p.pagado_en) return { motivo: "sin_pagar" };
    const items = (await o.pool.query<{ sku: string; nombre: string; precio: number; cantidad: number }>(
      "SELECT i.sku, i.nombre, i.precio, i.cantidad FROM tienda.pedido_items i JOIN tienda.pedidos p ON p.id = i.pedido_id WHERE p.numero = $1 ORDER BY i.id", [numero])).rows;
    const n = parseInt(createHash("sha256").update(`isu-pedido-${p.numero}`).digest("hex").slice(0, 8), 16);
    const cuerpo = {
      client_id: p.medicion?.gaCid ?? `${n}.${Math.floor(p.pagado_en.getTime() / 1000)}`,
      // GA4 acepta eventos de hasta 72 h atrás: una transferencia confirmada tarde entra con la hora del pago.
      timestamp_micros: p.pagado_en.getTime() * 1000,
      events: [{
        name: "purchase",
        params: {
          transaction_id: p.numero, currency: "ARS", value: pesos(p.total), shipping: pesos(p.envio),
          ...(p.cupon_codigo ? { coupon: p.cupon_codigo } : {}),
          ...(p.medicion?.gaSid ? { session_id: p.medicion.gaSid, engagement_time_msec: 1 } : {}),
          items: items.map((i) => ({ item_id: i.sku, item_name: i.nombre, price: pesos(i.precio), quantity: i.cantidad })),
        },
      }],
    };
    const url = `${o.ga.url.replace(/\/+$/, "")}/mp/collect?measurement_id=${encodeURIComponent(o.ga.medicionId)}&api_secret=${encodeURIComponent(o.ga.apiSecret)}`;
    const r = await fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, body: JSON.stringify(cuerpo) });
    if (!r.ok) throw Object.assign(new Error(`GA ${r.status}`), { sinReintento: r.status >= 400 && r.status < 500 && r.status !== 429 });
    return { enviado: true };
  }
  return { compra };
}
export type CompraGa = ReturnType<typeof crearCompraGa>;
