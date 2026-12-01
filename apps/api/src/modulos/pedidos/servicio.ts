import type pg from "pg";
import type { FastifyBaseLogger } from "fastify";
import { ErrorStocker, type ClienteStocker } from "@isu/stocker";
import { CLAVE_CURSOR_NOVEDADES, emailCanonico, HORAS_MAXIMAS_PAGO, NOMBRE_TRANSPORTE } from "@isu/shared";
import { CP, MedicionPedido, OrigenPedido, enlaceDeLocal, ESTADOS_PENDIENTES, formatearPesos, type Local, type MedioPago, type OpcionEnvio, type PedidoNuevo, type PedidoPublico } from "@isu/shared";
import { firmaOpinar, type Paquete, type Transportes } from "@isu/envios";
import type { CotizadorEnvios } from "../envios/cotizador.js";
import { hoyA } from "../envios/cotizador.js";
import { envioPublico } from "../envios/publico.js";
import { ErrorHttp } from "../../lib/errores.js";
import { sha256, tokenNuevo } from "../../lib/cripto.js";
import type { Colas } from "../../lib/colas.js";
import { SE_PREPARAN_SOLOS } from "../admin/envios.js";
import { ErrorMp, type MercadoPago, type PagoMp } from "../../lib/mercadopago.js";
import type { Talo } from "../../lib/talo.js";
import { crearTransferencias } from "./transferencias.js";
import { conEnvio, cotizar, leerAjustes, type Ajustes } from "./cotizar.js";
import { motivoNoVigente, normalizarCodigo } from "../../lib/cupones.js";
import type { Descuentos } from "../../lib/descuentos.js";
import { leerAjuste } from "../productos/consultas.js";

/*
 * Pedidos: de "Confirmar compra" a "pagado".
 *
 *   1. Se recalcula el carrito (precio, stock, descuento, envío, mínimo).
 *   2. Se guarda el pedido como `reservando` (queda registro aunque falle lo que sigue).
 *   3. Stocker aparta la mercadería por su cola de ventas online (la misma de
 *      ML y Jumpseller). Si otro canal vendió antes, el pedido queda `sin_stock`
 *      y el cliente ve qué faltó. Sin reserva NO se cobra.
 *   4. Según el medio de pago: link de Mercado Pago, datos para transferir,
 *      o "pagás al retirar". Con un vencimiento: si no paga a tiempo, se
 *      devuelve lo apartado (`vencer`).
 *   5. Cuando se cobra (aviso de MP, registro de transferencia o cobro en el
 *      local), `pagar` lo marca y le avisa a Stocker, que recién ahí deja
 *      despachar.
 */
export interface DepsPedidos {
  pool: pg.Pool;
  stocker: ClienteStocker | null;
  mp: MercadoPago | null;
  colas: Colas;
  sitio: string;
  apiPublica: string;
  log: FastifyBaseLogger;
  descuentos?: Descuentos;
  /** Etapa 4: transportes y cotizador (sin ellos, el envío de costo fijo de la etapa 2). */
  transportes?: Transportes;
  cotizador?: CotizadorEnvios;
  /** Etapa 8: para firmar el enlace de "Opiná de tu compra" (INTERNO_TOKEN). */
  secreto?: string;
  /** Transferencias que se confirman solas: CVU por pedido (sin credenciales de Talo, null). */
  talo?: Talo | null;
}

const ESTADO_INICIAL: Record<MedioPago, string> = {
  mercadopago: "esperando_pago",
  pagofacil: "esperando_pago",
  transferencia: "esperando_transferencia",
  local: "a_pagar_en_local",
};
const HORAS: Record<MedioPago, keyof Ajustes> = {
  mercadopago: "horasPagoOnline", pagofacil: "horasPagoFacil", transferencia: "horasTransferencia", local: "horasPagoLocal",
};
const NOMBRE_MEDIO: Record<MedioPago, string> = {
  mercadopago: "Mercado Pago", pagofacil: "Pago Fácil / Rapipago", transferencia: "Transferencia", local: "Pago en el local",
};
const pesos = (c: number) => Math.round(c) / 100;
/** "cupón VERANO10 (10% OFF)" o "promo 10% superando $80.000" */
const conCupon = (c: { codigo: string | null; nombre: string }) => (c.codigo ? `cupón ${c.codigo} (${c.nombre})` : `promo ${c.nombre}`);
const vence = (d: Date) => d.toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

interface FilaPedido {
  id: number; numero: string; acceso_hash: string; cliente_id: number | null; email: string; nombre: string; apellido: string;
  telefono: string; dni: string; entrega: "envio" | "retiro"; direccion: PedidoPublico["direccion"]; local_retiro: string | null;
  medio_pago: MedioPago; subtotal: number; descuento: number; envio: number; total: number; estado: string;
  cupon_id: number | null; cupon_codigo: string | null; cupon_nombre: string | null; descuento_cupon: number;
  vence_en: Date | null; pagado_en: Date | null; mp_preferencia: string | null; creado_en: Date;
  transporte: string | null; servicio_envio: string | null; sucursal_envio: { id: string; nombre: string; direccion: string } | null;
  avisos_whatsapp: boolean; paquete_envio: Paquete | null; medicion: unknown;
  transferencia_via: "talo" | "mercadopago" | "cuenta" | null; transferencia_monto: number | null;
  talo_pago: string | null; talo_cvu: string | null; talo_alias: string | null;
}

/** A dónde y cuánto transfiere este pedido (Talo: su CVU; Mercado Pago: el monto con centavos únicos; si no, los datos de Ajustes). */
function paraTransferir(p: FilaPedido, a: Ajustes) {
  if (p.transferencia_via === "talo" && p.talo_cvu) {
    return { titular: "", cuit: "", banco: "", cbu: p.talo_cvu, alias: p.talo_alias ?? "", monto: p.transferencia_monto ?? p.total, via: "talo" as const, automatica: true };
  }
  const via = p.transferencia_via === "mercadopago" ? "mercadopago" as const : "cuenta" as const;
  return { ...a.datosTransferencia, monto: p.transferencia_monto ?? p.total, via, automatica: via === "mercadopago" };
}

/*
 * Las líneas para Stocker: una por SKU (Stocker suma las repetidas pero se
 * queda con un solo precio). Si la misma variante va suelta y en un pack, se
 * manda el precio promedio de las dos al centavo: el total del pedido es el
 * exacto.
 */
export function paraStocker(c: { lineas: Array<{ sku: string; clave: string; cantidad: number; precio: number }>; cobrado: Map<string, number> }) {
  const porSku = new Map<string, { cantidad: number; centavos: number }>();
  for (const l of c.lineas) {
    const x = porSku.get(l.sku) ?? { cantidad: 0, centavos: 0 };
    x.cantidad += l.cantidad;
    x.centavos += (c.cobrado.get(l.clave) ?? l.precio) * l.cantidad;
    porSku.set(l.sku, x);
  }
  return [...porSku].map(([sku, x]) => ({ sku, cantidad: x.cantidad, precioUnitario: pesos(Math.round(x.centavos / x.cantidad)) }));
}

async function evento(db: pg.Pool | pg.PoolClient, pedidoId: number, estado: string, actor: string, detalle?: string) {
  await db.query("INSERT INTO tienda.pedido_eventos (pedido_id, estado, detalle, actor) VALUES ($1, $2, $3, $4)", [pedidoId, estado, detalle?.slice(0, 500) ?? null, actor.slice(0, 150)]);
}

export function crearServicioPedidos(deps: DepsPedidos) {
  const { pool } = deps;
  const transferencias = crearTransferencias({
    pool, mp: deps.mp, talo: deps.talo ?? null, log: deps.log, apiPublica: deps.apiPublica, evento,
    pagar: (numero, pago) => pagar(numero, pago),
  });
  const urlPedido = (numero: string, acceso: string) => `${deps.sitio.replace(/\/+$/, "")}/pedido/${numero}#c=${acceso}`;

  async function stockerOError(): Promise<ClienteStocker> {
    if (!deps.stocker) throw new ErrorHttp(503, "sin_stocker", "La tienda no puede confirmar el stock en este momento. Probá en unos minutos.");
    return deps.stocker;
  }

  /** Link de pago de Mercado Pago (tarjeta) o de Pago Fácil / Rapipago (efectivo). */
  async function linkDePago(p: FilaPedido, _acceso: string | null): Promise<string | null> {
    if (!["mercadopago", "pagofacil"].includes(p.medio_pago)) return null;
    if (!deps.mp) throw new ErrorHttp(503, "sin_mercadopago", "El pago online no está disponible en este momento. Elegí transferencia o escribinos por WhatsApp.");
    // Con el cupón ya repartido por unidad: la suma da el total del pedido.
    const items = await pool.query<{ sku: string; nombre: string; color: string | null; talle: string | null; precio: number; cantidad: number }>(
      "SELECT sku, nombre, color, talle, COALESCE(precio_cobrado, precio) AS precio, cantidad FROM tienda.pedido_items WHERE pedido_id = $1 ORDER BY id", [p.id],
    );
    const lineas = items.rows.map((i) => ({
      id: i.sku, title: [i.nombre, i.color, i.talle].filter(Boolean).join(" · ").slice(0, 250),
      quantity: i.cantidad, unit_price: pesos(i.precio), currency_id: "ARS" as const,
    }));
    if (p.envio > 0) lineas.push({ id: "ENVIO", title: "Envío a domicilio", quantity: 1, unit_price: pesos(p.envio), currency_id: "ARS" });
    // Mercado Envíos: el envío lo arma y lo cobra Mercado Pago en su checkout.
    const me = p.transporte === "mercado_envios" && p.paquete_envio ? deps.transportes?.mercadoEnvios : null;
    const pref = await deps.mp.crearPreferencia({
      numero: p.numero, items: lineas, email: p.email, nombre: p.nombre, apellido: p.apellido,
      // La vuelta de Mercado Pago NO lleva el token de acceso al pedido: no tiene por qué
      // conocerlo un tercero. El navegador lo guardó al crear el pedido.
      vuelta: `${deps.sitio.replace(/\/+$/, "")}/pedido/${p.numero}`,
      aviso: `${deps.apiPublica.replace(/\/+$/, "")}/v1/pagos/mercadopago/aviso`,
      vence: p.vence_en ?? new Date(Date.now() + 2 * 3600_000),
      soloEfectivo: p.medio_pago === "pagofacil",
      envio: me ? me.preferencia(p.paquete_envio!, p.direccion?.cp ?? "") : undefined,
    });
    await pool.query("UPDATE tienda.pedidos SET mp_preferencia = $2, actualizado_en = now() WHERE id = $1", [p.id, pref.id]);
    return pref.url;
  }

  async function crear(datos: PedidoNuevo, ctx: { clienteId: number | null; ip: string }) {
    const a = await leerAjustes(pool);
    const { entrega, medioPago, contacto } = datos;
    // Inválido o gigante: se ignora, nunca tumba el pedido.
    const origen = OrigenPedido.safeParse(datos.origen).data;
    const medicion = MedicionPedido.safeParse(datos.medicion).data;
    if (medioPago === "local" && entrega.tipo !== "retiro") throw new ErrorHttp(400, "validacion", "El pago en el local es sólo para retirar en el local.");
    if (entrega.tipo === "retiro" && !a.locales.some((l) => l.retiro && l.nombre === entrega.local)) {
      throw new ErrorHttp(400, "validacion", "Elegí un local de retiro de la lista.");
    }
    if (medioPago === "transferencia" && !a.datosTransferencia.cbu && !a.datosTransferencia.alias) {
      throw new ErrorHttp(400, "sin_transferencia", "La transferencia todavía no está disponible. Elegí otro medio de pago.");
    }
    const c = await cotizar(pool, datos.items, { entrega: entrega.tipo, medioPago, ajustes: a, descuentos: deps.descuentos, cupon: datos.cupon, email: contacto.email, clienteId: ctx.clienteId });
    if (c.problemas.length) {
      throw new ErrorHttp(409, "carrito_cambio", c.problemas[0]!.mensaje, { problemas: c.problemas });
    }
    // El cupón que escribió ya no sirve (se agotó, venció…): el total no es el que vio, mejor avisar que cobrar otro.
    if (c.cuponInvalido) throw new ErrorHttp(409, "cupon", c.avisoCupon ?? "Ese cupón no se puede usar.", { cupon: normalizarCodigo(datos.cupon ?? "") });

    /*
     * ── El envío (etapa 4) ──
     * Se vuelve a cotizar la opción elegida con el transporte: el precio lo
     * pone la tienda. A sucursal, la sucursal tiene que estar en la lista del
     * transporte para ese código postal.
     */
    let opcion: OpcionEnvio | null = null;
    let sucursal: { id: string; nombre: string; direccion: string } | null = null;
    let paqueteEnvio: Paquete | null = null;
    let corteEnElDia: Date | null = null;
    if (entrega.tipo === "envio" && deps.cotizador) {
      const cp = CP.safeParse(entrega.direccion.cp);
      const destino = { cp: cp.success ? cp.data : entrega.direccion.cp, provincia: entrega.direccion.provincia, localidad: entrega.direccion.localidad };
      const carrito = { lineas: c.lineas, filas: c.filas, neto: c.neto };
      if (!entrega.opcion && deps.cotizador.hayTransportes) throw new ErrorHttp(400, "validacion", "Elegí cómo te lo mandamos.");
      opcion = await deps.cotizador.elegir({ destino, carrito, medioPago, id: entrega.opcion ?? "estandar:domicilio" });
      if (opcion.soloMercadoPago && medioPago !== "mercadopago") throw new ErrorHttp(400, "validacion", "Mercado Envíos es sólo pagando con Mercado Pago.");
      if (opcion.requiereSucursal) {
        if (!entrega.sucursal) throw new ErrorHttp(400, "validacion", "Elegí la sucursal donde lo vas a retirar.");
        const lista = await deps.cotizador.sucursales(opcion.transporte as never, destino.cp, destino.provincia).catch(() => []);
        const s = lista.find((x) => x.id === entrega.sucursal);
        if (!s) throw new ErrorHttp(400, "validacion", "Esa sucursal no está disponible. Elegí otra de la lista.");
        sucursal = { id: s.id, nombre: s.nombre, direccion: [s.direccion, s.localidad].filter(Boolean).join(", ") };
      }
      const cfg = await deps.cotizador.config();
      paqueteEnvio = deps.cotizador.paquete(carrito, cfg);
      if (opcion.llegaHoy) corteEnElDia = new Date(hoyA(opcion.transporte === "moto" ? cfg.envioMoto.horaCorte : cfg.enElDia.horaCorte).getTime() + 3 * 3600_000);
      // Mercado Envíos lo cobra Mercado Pago: no suma al total de la tienda. Con cupón de envío gratis, $0.
      conEnvio(c, opcion.precio, { soloMercadoPago: opcion.soloMercadoPago, transporte: opcion.transporte });
    }
    const stocker = await stockerOError();

    /*
     * El cliente queda registrado aunque no tenga cuenta: así sus pedidos aparecen si después se registra.
     * Sin sesión, un email que ya tiene cuenta con contraseña NO se toca ni se le cuelga el pedido: el registro
     * no verifica el email, y quien se registrara con el email de otro vería sus compras (pre-hijack). Ese
     * pedido queda sin cuenta y se ve con el enlace del mail; para verlo en la cuenta, hay que ingresar antes.
     */
    const clienteId = ctx.clienteId ?? (await pool.query<{ id: number }>(
      `INSERT INTO tienda.clientes (email, nombre, apellido, telefono, dni) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (email) DO UPDATE SET telefono = COALESCE(tienda.clientes.telefono, EXCLUDED.telefono),
         dni = COALESCE(tienda.clientes.dni, EXCLUDED.dni) WHERE tienda.clientes.hash IS NULL RETURNING id`,
      [contacto.email, contacto.nombre, contacto.apellido, contacto.telefono, contacto.dni],
    )).rows[0]?.id ?? null;

    const acceso = tokenNuevo(24);
    const cli = await pool.connect();
    let p: FilaPedido;
    try {
      await cli.query("BEGIN");
      /*
       * El cupón se bloquea PRIMERO (antes de insertar el pedido, que lo
       * referencia): dos compras a la vez con el último uso no pueden pasar
       * las dos, y sin bloqueos cruzados. Se vuelven a mirar vigencia y topes
       * con el dato fresco.
       */
      if (c.aplicado) {
        const cu = (await cli.query<{ activo: boolean; desde: Date | null; hasta: Date | null; usos: number; usos_max: number | null; usos_por_cliente: number | null }>(
          "SELECT (activo AND (evento_id IS NULL OR tienda.evento_vigente(evento_id))) AS activo, desde, hasta, usos, usos_max, usos_por_cliente FROM tienda.cupones WHERE id = $1 FOR UPDATE", [c.aplicado.cupon.id])).rows[0];
        const motivo = !cu ? "Ese cupón ya no existe." : motivoNoVigente({ ...c.aplicado.cupon, activo: cu.activo, desde: cu.desde, hasta: cu.hasta, usos: cu.usos, usosMax: cu.usos_max });
        if (motivo) throw new ErrorHttp(409, "cupon", motivo, { cupon: c.aplicado.cupon.codigo });
        if (cu!.usos_por_cliente !== null) {
          // Por persona: mismo email canónico que en cotizar (los alias del mismo buzón no esquivan el tope).
          const n = (await cli.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM tienda.cupon_usos WHERE cupon_id = $1 AND vigente AND (
               CASE WHEN split_part(lower(email), '@', 2) IN ('gmail.com','googlemail.com')
                    THEN replace(split_part(split_part(lower(email), '@', 1), '+', 1), '.', '')
                    ELSE split_part(split_part(lower(email), '@', 1), '+', 1) END
               || '@' || split_part(lower(email), '@', 2)) = $2`,
            [c.aplicado.cupon.id, emailCanonico(contacto.email)])).rows[0]!.n;
          if (n >= cu!.usos_por_cliente) throw new ErrorHttp(409, "cupon", "Ya usaste este cupón.", { cupon: c.aplicado.cupon.codigo });
        }
      }
      p = (await cli.query<FilaPedido>(
        `INSERT INTO tienda.pedidos (acceso_hash, cliente_id, email, nombre, apellido, telefono, dni, entrega, direccion, local_retiro,
                                     medio_pago, subtotal, descuento, envio, total, estado, notas, ip,
                                     transporte, servicio_envio, sucursal_envio, avisos_whatsapp, paquete_envio,
                                     cupon_id, cupon_codigo, cupon_nombre, descuento_cupon, envio_bonificado, origen, medicion)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'reservando',$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29) RETURNING *`,
        [sha256(acceso), clienteId, contacto.email, contacto.nombre, contacto.apellido, contacto.telefono, contacto.dni,
          entrega.tipo, entrega.tipo === "envio" ? JSON.stringify(entrega.direccion) : null, entrega.tipo === "retiro" ? entrega.local : null,
          medioPago, c.subtotal, c.descuento, c.envio, c.total, datos.notas ?? null, ctx.ip,
          entrega.tipo === "envio" ? (opcion?.transporte ?? "estandar") : null, entrega.tipo === "envio" ? (opcion?.servicio ?? "domicilio") : null,
          sucursal ? JSON.stringify(sucursal) : null, datos.avisosWhatsapp ?? false, paqueteEnvio ? JSON.stringify(paqueteEnvio) : null,
          c.aplicado?.cupon.id ?? null, c.aplicado?.cupon.codigo ?? null, c.aplicado?.cupon.nombre ?? null, c.descuentoCupon ?? 0, c.envioBonificado, origen ? JSON.stringify(origen) : null, medicion && Object.keys(medicion).length ? JSON.stringify(medicion) : null],
      )).rows[0]!;
      for (const l of c.lineas) {
        // Las prendas de un pack llevan "(Pack xN)" en el nombre: así se ven en el mail, la página del pedido, Mercado Pago y el backoffice.
        await cli.query(
          "INSERT INTO tienda.pedido_items (pedido_id, sku, producto_id, nombre, color, talle, precio, precio_lista, cantidad, precio_cobrado) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [p.id, l.sku, c.filas.get(l.sku)?.producto_id ?? null, l.pack ? `${l.nombre} (Pack x${l.pack.unidades})`.slice(0, 200) : l.nombre, l.color, l.talle, l.precio, l.precioLista, l.cantidad, c.cobrado.get(l.clave) ?? l.precio],
        );
      }
      if (c.aplicado) {
        await cli.query("UPDATE tienda.cupones SET usos = usos + 1 WHERE id = $1", [c.aplicado.cupon.id]);
        await cli.query("INSERT INTO tienda.cupon_usos (cupon_id, pedido_id, email, descuento) VALUES ($1,$2,$3,$4)",
          [c.aplicado.cupon.id, p.id, contacto.email, (c.descuentoCupon ?? 0) + c.envioBonificado]);
      }
      await evento(cli, p.id, "reservando", "tienda", `${NOMBRE_MEDIO[medioPago]} · ${formatearPesos(c.total)}${c.aplicado ? ` · ${conCupon(c.aplicado.cupon)}` : ""}`);
      await cli.query("COMMIT");
    } catch (e) {
      await cli.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      cli.release();
    }

    // ── Reserva en Stocker ──
    // Stocker libera solo lo que no se cobró en 7 días: el plazo de la tienda nunca pasa de ahí.
    const horas = Math.min(a[HORAS[medioPago]] as number, HORAS_MAXIMAS_PAGO);
    const venceEn = new Date(Date.now() + horas * 3600_000);
    const nuevo = {
      numero: p.numero,
      ocurrioEn: p.creado_en,
      // El precio que se cobró de verdad (con el cupón repartido), para que la venta en Stocker cierre.
      items: paraStocker(c),
      comprador: { nombre: `${contacto.nombre} ${contacto.apellido}`, email: contacto.email, documento: contacto.dni },
      total: pesos(c.total),
      pagoPendiente: true,
      pagoDetalle: `${NOMBRE_MEDIO[medioPago]}${c.aplicado ? ` · ${conCupon(c.aplicado.cupon)}` : ""} · vence ${vence(venceEn)}`,
      pagoVenceEn: venceEn,
      // Para Envíos del día: con qué sale (y el corte si es en el día).
      envio: entrega.tipo === "retiro"
        ? { tipo: "retiro" }
        : { tipo: !opcion || opcion.transporte === "estandar" ? "envio" : opcion.transporte, ...(corteEnElDia ? { despacharAntesDe: corteEnElDia.toISOString() } : {}) },
    };
    let r;
    try {
      r = await stocker.crearPedido(nuevo);
      // 202: Stocker lo guardó pero no llegó a apartar. Reenviarlo es seguro (mismo id) y lo procesa ya.
      if (r.estado === "pendiente") {
        await new Promise((ok) => setTimeout(ok, 1500));
        r = await stocker.crearPedido(nuevo);
      }
      if (r.estado === "pendiente") throw new ErrorStocker("Stocker guardó el pedido pero todavía no apartó la mercadería (202)", 202);
    } catch (e) {
      // No se sabe si Stocker llegó a apartar: el vencimiento lo cancela del otro lado (es idempotente).
      await pool.query("UPDATE tienda.pedidos SET estado = 'error_reserva', vence_en = now(), actualizado_en = now() WHERE id = $1", [p.id]);
      await evento(pool, p.id, "error_reserva", "tienda", (e as Error).message);
      deps.log.error({ err: (e as Error).message, pedido: p.numero }, "Stocker no pudo apartar el pedido");
      throw new ErrorHttp(503, "sin_stocker", "No pudimos confirmar el stock en este momento. No se te cobró nada: probá de nuevo en unos minutos.");
    }

    if (r.estado !== "aceptado") {
      await pool.query("UPDATE tienda.pedidos SET estado = 'sin_stock', stocker_estado = $2, actualizado_en = now() WHERE id = $1", [p.id, r.estado]);
      await evento(pool, p.id, "sin_stock", "stocker", r.motivo ?? undefined);
      const skus = [...new Set(c.lineas.map((l) => l.sku))];
      if (r.estado === "parcial") {
        // Stocker no conoce algún SKU (o es de un evento) y apartó sólo el resto: un pedido incompleto no se vende.
        await stocker.cancelarPedido(p.numero, "La tienda no vende un pedido incompleto").catch((e) =>
          deps.log.error({ err: (e as Error).message, pedido: p.numero }, "no se pudo liberar un pedido parcial: lo libera el vencimiento de Stocker"));
        // La vidriera tiene algo que Stocker ya no tiene: que se ponga al día.
        await deps.colas.stocker("catalogo", {}, `catalogo-parcial-${Math.floor(Date.now() / 60_000)}`);
      }
      // Que la tienda deje de ofrecer lo que ya no hay.
      await deps.colas.stocker("stock", { skus });
      const nombres = new Map(c.lineas.map((l) => [l.sku, `${l.nombre}${l.talle ? ` (${l.talle})` : ""}`]));
      const faltantes = r.faltantes.map((f) => ({ sku: f.sku, hay: f.hay ?? 0, nombre: nombres.get(f.sku) ?? f.sku }));
      throw new ErrorHttp(409, "sin_stock", r.estado === "parcial"
        ? "Algo de tu carrito ya no está a la venta. Revisalo y probá de nuevo."
        : faltantes.length
          ? `Justo se vendió: ${faltantes.map((f) => f.hay ? `${f.nombre}, quedan ${f.hay}` : `${f.nombre}, se agotó`).join("; ")}.`
          : "Justo se vendió algo de tu carrito. Revisalo y probá de nuevo.", { faltantes });
    }

    // Compró: el recordatorio de carrito abandonado de ese mail ya no corresponde. Si falla, el pedido sigue igual.
    await pool.query("UPDATE tienda.carritos_abandonados SET convertido_en = now(), items = '[]'::jsonb WHERE email = $1", [contacto.email])
      .catch((e: Error) => deps.log.error({ err: e.message, pedido: p.numero }, "no se pudo marcar el carrito como comprado"));

    const estado = ESTADO_INICIAL[medioPago];
    p = (await pool.query<FilaPedido>(
      "UPDATE tienda.pedidos SET estado = $2, vence_en = $3, stocker_estado = $4, actualizado_en = now() WHERE id = $1 RETURNING *",
      [p.id, estado, venceEn, r.estado],
    )).rows[0]!;
    await evento(pool, p.id, estado, "tienda", `Mercadería apartada en Stocker hasta ${vence(venceEn)}`);
    // Transferencia: el CVU propio del pedido (Talo) o el monto con centavos únicos (Mercado Pago).
    if (medioPago === "transferencia") {
      try {
        await transferencias.asignar({ id: p.id, numero: p.numero, total: p.total, estado: p.estado, nombre: contacto.nombre, apellido: contacto.apellido, email: contacto.email, dni: contacto.dni });
        p = (await pool.query<FilaPedido>("SELECT * FROM tienda.pedidos WHERE id = $1", [p.id])).rows[0]!;
      } catch (e) {
        deps.log.error({ err: (e as Error).message, pedido: p.numero }, "no se pudo asignar a dónde transferir: van los datos de Ajustes");
      }
    }

    let redirigir: string | null = null;
    try {
      redirigir = await linkDePago(p, acceso);
    } catch (e) {
      // La reserva quedó: el cliente puede reintentar el pago desde la página del pedido.
      deps.log.error({ err: (e as Error).message, pedido: p.numero }, "no se pudo crear el link de pago");
    }
    await deps.colas.email("pedido_recibido", p.email, await datosMail(p, acceso, a));
    return { numero: p.numero, acceso, estado: p.estado, redirigir };
  }

  /** El link del local de retiro (Ajustes → Locales), para que se pueda tocar en la página del pedido y en el mail. */
  const enlaceRetiro = async (p: FilaPedido) =>
    (p.entrega === "retiro" && p.local_retiro ? enlaceDeLocal(await leerAjuste<Local[]>(pool, "locales", []).then((l) => (Array.isArray(l) ? l : [])), p.local_retiro) : null);

  async function datosMail(p: FilaPedido, acceso: string | null, a?: Ajustes) {
    const ajustes = a ?? await leerAjustes(pool);
    const items = (await pool.query("SELECT nombre, color, talle, precio, cantidad FROM tienda.pedido_items WHERE pedido_id = $1 ORDER BY id", [p.id])).rows;
    return {
      numero: p.numero, nombre: p.nombre, estado: p.estado, medioPago: p.medio_pago, total: p.total, subtotal: p.subtotal,
      descuento: p.descuento, envio: p.envio, descuentoCupon: p.descuento_cupon, cupon: p.cupon_nombre ? conCupon({ codigo: p.cupon_codigo, nombre: p.cupon_nombre }) : null, entrega: p.entrega, local: p.local_retiro, localEnlace: await enlaceRetiro(p), direccion: p.direccion,
      venceEn: p.vence_en?.toISOString() ?? null, items,
      enlace: acceso ? urlPedido(p.numero, acceso) : `${deps.sitio.replace(/\/+$/, "")}/cuenta`,
      transferencia: p.medio_pago === "transferencia" ? paraTransferir(p, ajustes) : null,
    };
  }

  /** Busca un pedido por número si quien pregunta es su dueño (sesión) o tiene el enlace (token de acceso). */
  async function delDueno(numero: string, quien: { clienteId: number | null; acceso: string | null }): Promise<FilaPedido> {
    const { rows } = await pool.query<FilaPedido>("SELECT * FROM tienda.pedidos WHERE numero = $1", [numero]);
    const p = rows[0];
    const esSuyo = p && ((quien.clienteId !== null && p.cliente_id === quien.clienteId) || (quien.acceso !== null && sha256(quien.acceso) === p.acceso_hash));
    // Mismo 404 exista o no: no se confirma qué números de pedido existen.
    if (!p || !esSuyo || ["reservando"].includes(p.estado)) throw new ErrorHttp(404, "no_encontrado", "No encontramos ese pedido.");
    return p;
  }

  async function publico(p: FilaPedido): Promise<PedidoPublico> {
    const a = await leerAjustes(pool);
    const [items, comp] = await Promise.all([
      pool.query("SELECT sku, nombre, color, talle, precio, cantidad FROM tienda.pedido_items WHERE pedido_id = $1 ORDER BY id", [p.id]),
      pool.query("SELECT 1 FROM tienda.comprobantes WHERE pedido_id = $1 LIMIT 1", [p.id]),
    ]);
    return {
      numero: p.numero, estado: p.estado, creadoEn: p.creado_en.toISOString(), venceEn: p.vence_en?.toISOString() ?? null,
      pagadoEn: p.pagado_en?.toISOString() ?? null, medioPago: p.medio_pago, entrega: p.entrega, direccion: p.direccion,
      local: p.local_retiro, localEnlace: await enlaceRetiro(p), contacto: { email: p.email, nombre: p.nombre, apellido: p.apellido, telefono: p.telefono },
      items: items.rows, subtotal: p.subtotal, descuento: p.descuento, envio: p.envio, total: p.total,
      cupon: p.cupon_nombre ? { codigo: p.cupon_codigo, nombre: p.cupon_nombre } : null, descuentoCupon: p.descuento_cupon,
      envioDetalle: deps.transportes ? await envioPublico(pool, deps.transportes, p) : null,
      // Ya le llegó: puede opinar (la misma firma que el enlace del mail).
      opinar: ["entregado", "retirado"].includes(p.estado) && deps.secreto ? firmaOpinar(p.numero, deps.secreto) : null,
      pago: {
        url: null,
        transferencia: p.medio_pago === "transferencia" && ESTADOS_PENDIENTES.includes(p.estado as never) ? paraTransferir(p, a) : null,
        comprobanteSubido: (comp.rowCount ?? 0) > 0,
      },
    };
  }

  /*
   * Cobrado. Idempotente: el mismo pago avisado dos veces no hace nada la
   * segunda. Si llega un pago de un pedido que ya venció (se pagó tarde), no
   * se pierde: queda `pagado_tarde` para que una persona lo resuelva.
   */
  async function pagar(numero: string, pago: { proveedor: "mercadopago" | "transferencia" | "local"; externo: string; monto: number; detalle?: object; quien: string }) {
    const cli = await pool.connect();
    let p: FilaPedido;
    let cambio = false;
    let tarde = false;
    let pagoId: number | undefined;
    try {
      await cli.query("BEGIN");
      const r = await cli.query<FilaPedido>("SELECT * FROM tienda.pedidos WHERE numero = $1 FOR UPDATE", [numero]);
      p = r.rows[0]!;
      if (!p) throw new ErrorHttp(404, "no_encontrado", "No existe ese pedido.");
      const alcanza = pago.monto >= p.total;
      const ins = await cli.query(
        `INSERT INTO tienda.pagos (pedido_id, proveedor, externo, estado, monto, detalle, registrado_por)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (proveedor, externo) DO UPDATE SET estado = EXCLUDED.estado, monto = EXCLUDED.monto, detalle = EXCLUDED.detalle, actualizado_en = now()
           WHERE tienda.pagos.estado NOT IN ('aprobado', 'insuficiente')
         RETURNING id`,
        [p.id, pago.proveedor, pago.externo, alcanza ? "aprobado" : "insuficiente", pago.monto, pago.detalle ? JSON.stringify(pago.detalle) : null, pago.quien.slice(0, 150)],
      );
      if (ins.rowCount === 0) { await cli.query("ROLLBACK"); return { numero, estado: p.estado, repetido: true, insuficiente: false }; }
      pagoId = (ins.rows[0] as { id: number }).id;
      if (!alcanza) {
        await evento(cli, p.id, p.estado, pago.quien, `Pago de ${formatearPesos(pago.monto)} menor al total (${formatearPesos(p.total)}): a revisar`);
        await cli.query("COMMIT");
        return { numero, estado: p.estado, repetido: false, insuficiente: true };
      }
      if ((ESTADOS_PENDIENTES as readonly string[]).includes(p.estado)) {
        p = (await cli.query<FilaPedido>("UPDATE tienda.pedidos SET estado = 'pagado', pagado_en = now(), actualizado_en = now() WHERE id = $1 RETURNING *", [p.id])).rows[0]!;
        await evento(cli, p.id, "pagado", pago.quien, `${pago.proveedor} ${pago.externo} · ${formatearPesos(pago.monto)}`);
        cambio = true;
      } else if (["vencido", "cancelado", "sin_stock", "error_reserva"].includes(p.estado)) {
        p = (await cli.query<FilaPedido>("UPDATE tienda.pedidos SET estado = 'pagado_tarde', actualizado_en = now() WHERE id = $1 RETURNING *", [p.id])).rows[0]!;
        await evento(cli, p.id, "pagado_tarde", pago.quien, "Se cobró un pedido que ya no tenía la mercadería apartada: revisar stock o devolver el dinero");
        tarde = true;
      }
      await cli.query("COMMIT");
    } catch (e) {
      await cli.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      cli.release();
    }
    if (cambio) {
      // Mercado Envíos: el envío lo creó Mercado Pago con el pago; el worker lo trae.
      if (p.transporte === "mercado_envios" && pago.proveedor === "mercadopago") {
        await deps.colas.envios("mercado-envios", { numero: p.numero, pagoId: pago.externo }, `me-${p.numero}`);
      }
      // Correo, Andreani y OCA: el envío se prepara solo (si está prendido en Ajustes; lo decide la API).
      if (p.transporte && SE_PREPARAN_SOLOS.has(p.transporte)) await deps.colas.envios("preparar", { numero: p.numero }, `preparar-${p.numero}`);
      await deps.colas.email("pago_confirmado", p.email, await datosMail(p, null));
      // «Recibimos tu pago» por WhatsApp (si lo pidió; el worker decide si se puede mandar).
      if (p.entrega === "envio" && p.avisos_whatsapp) await deps.colas.envios("avisar", { numero: p.numero, tipo: "pago_recibido" }, `pago-wa-${p.numero}`);
      // A Meta (API de conversiones): sólo si quien compró aceptó las cookies (el checkout guarda `medicion` sólo en ese caso).
      if (p.medicion) await deps.colas.envios("conversion", { numero: p.numero }, `conversion-${p.numero}`);
      // A Google Analytics desde el servidor: la venta queda registrada aunque no vuelva a la página del pedido (sin datos personales).
      await deps.colas.envios("ga", { numero: p.numero }, `ga-${p.numero}`);
      // Al grupo de WhatsApp de los empleados, para que lo armen (por el portal mayorista: PORTAL_AVISOS_TOKEN en el worker).
      await deps.colas.envios("empleados", { numero: p.numero }, `empleados-${p.numero}`);
      // Aviso interno de la venta: el worker lo manda a CORREO_VENTAS (si está) y arma todo desde la base; `para` no se usa.
      await deps.colas.email("venta_tienda", p.email, { numero: p.numero });
    }
    /*
     * El cobro a Stocker (con reintentos: sin él el depósito no lo despacha). También
     * el que llegó tarde: Stocker lo anota sin aplicarlo y queda a la vista para devolverlo.
     */
    if (cambio || tarde) await deps.colas.stocker("cobro", { numero: p.numero }, `cobro-${pagoId ?? p.numero}`);
    return { numero: p.numero, estado: p.estado, repetido: false, insuficiente: false };
  }

  /** Mercado Pago: aplica un pago consultado a MP (del aviso o de la búsqueda por número de pedido). */
  async function aplicarPagoMp(pago: PagoMp, quien: string) {
    const numero = pago.external_reference ?? "";
    const { rows } = await pool.query<FilaPedido>("SELECT * FROM tienda.pedidos WHERE numero = $1", [numero]);
    const p = rows[0];
    if (!p || !["mercadopago", "pagofacil"].includes(p.medio_pago)) return { aplicado: false, motivo: "pedido_ajeno" };
    if (pago.currency_id !== "ARS") return { aplicado: false, motivo: "moneda" };
    const monto = Math.round(pago.transaction_amount * 100);
    // Un pago aprobado que Mercado Pago da vuelta después (devolución, contracargo, mediación o cancelación).
    const REVERTIDOS = ["refunded", "charged_back", "cancelled", "in_mediation"];
    if (pago.status !== "approved") {
      const revertido = REVERTIDOS.includes(pago.status);
      const estadoPago = pago.status === "rejected" ? "rechazado" : revertido ? "revertido" : "pendiente";
      await pool.query(
        `INSERT INTO tienda.pagos (pedido_id, proveedor, externo, estado, monto, detalle, registrado_por)
         VALUES ($1,'mercadopago',$2,$3,$4,$5,$6)
         ON CONFLICT (proveedor, externo) DO UPDATE SET estado = EXCLUDED.estado, detalle = EXCLUDED.detalle, actualizado_en = now()
           WHERE tienda.pagos.estado <> 'aprobado' OR EXCLUDED.estado = 'revertido'`,
        [p.id, pago.id, estadoPago, monto, JSON.stringify(pago), quien],
      );
      /*
       * Si el pedido ya estaba cobrado, esto es un contracargo/devolución: NO se despacha. Se frena en Stocker, el
       * pedido pasa a `contracargo` (sale de los cobrados, así la novedad de Stocker deja de verlo como vendido y el
       * panel lo cuenta para revisar) y queda un evento. No se devuelve plata ni se cancela solo: lo resuelve una persona.
       */
      if (revertido) {
        const r = await pool.query<FilaPedido>(
          "UPDATE tienda.pedidos SET estado='contracargo', actualizado_en=now() WHERE id=$1 AND estado IN ('pagado','pagado_tarde','listo_para_retirar') RETURNING *",
          [p.id]);
        if (r.rows[0]) {
          const c = await (await stockerOError()).cancelarPedido(numero, `Mercado Pago: ${pago.status} de un pago ya acreditado`).catch(() => null);
          await evento(pool, p.id, "contracargo", quien,
            `Mercado Pago informó "${pago.status}" de un pago ya acreditado${c?.yaSalio ? ": el depósito ya lo había despachado (entra por devolución)" : ": se frenó el despacho"}. Revisar y resolver.`);
          deps.log.warn({ pedido: numero, status: pago.status }, "contracargo o devolución de Mercado Pago sobre un pedido cobrado");
          return { aplicado: false, motivo: "contracargo" };
        }
      }
      return { aplicado: false, motivo: pago.status };
    }
    const r = await pagar(numero, { proveedor: "mercadopago", externo: pago.id, monto, detalle: pago, quien });
    return { aplicado: !r.repetido, motivo: null };
  }

  /** Pregunta a Mercado Pago por los pagos de un pedido (si el aviso no llegó, o al volver del checkout). */
  async function consultarMp(numero: string) {
    if (!deps.mp) return;
    const pagos = await deps.mp.pagosDe(numero).catch((e) => { if (e instanceof ErrorMp) return []; throw e; });
    for (const pago of pagos.filter((x) => x.external_reference === numero)) {
      await aplicarPagoMp(pago, "mercadopago (consulta)").catch((e) => deps.log.warn({ err: (e as Error).message }, "pago MP no aplicado"));
    }
  }

  /** Devuelve lo apartado y deja el pedido `vencido` o `cancelado`. */
  async function liberar(p: FilaPedido, estado: "vencido" | "cancelado", motivo: string, quien: string) {
    const stocker = await stockerOError();
    const c = await stocker.cancelarPedido(p.numero, motivo);
    const r = await pool.query<FilaPedido>(
      `UPDATE tienda.pedidos SET estado = $2, actualizado_en = now() WHERE id = $1 AND estado = $3 RETURNING *`, [p.id, estado, p.estado],
    );
    if (r.rows[0]) {
      await evento(pool, p.id, estado, quien, motivo);
      // Un envío preparado (y quizás cobrado) no se anula solo en el transporte: sale de Envíos y queda el aviso en la ficha.
      const envios = await pool.query<{ transporte: string; seguimiento: string | null }>(
        "UPDATE tienda.envios SET activo = false, estado = 'cancelado', actualizado_en = now() WHERE pedido_id = $1 AND activo AND despachado_en IS NULL AND transporte <> 'mercado_envios' RETURNING transporte, seguimiento",
        [p.id]);
      for (const e of envios.rows) {
        const nombre = NOMBRE_TRANSPORTE[e.transporte as keyof typeof NOMBRE_TRANSPORTE] ?? e.transporte;
        await evento(pool, p.id, estado, "automático", e.transporte === "correo_argentino"
          ? "Tenía el envío cargado en MiCorreo: borralo de los envíos importados para no pagarlo."
          : `Tenía el envío preparado en ${nombre}${e.seguimiento ? ` (${e.seguimiento})` : ""}: anulalo en su portal para no pagarlo.`);
      }
    }
    // El depósito lo despachó justo antes: Stocker no devuelve el stock y el paquete va en camino.
    if (c?.yaSalio) await evento(pool, p.id, estado, "stocker", "Stocker: ya se había despachado. Si vuelve, entra por devolución; avisale al cliente.");
    return r.rows[0] ?? null;
  }

  /*
   * Vencimientos (lo corre el worker cada minuto). Antes de vencer uno de
   * Mercado Pago se le pregunta a MP: el aviso de pago pudo no haber llegado.
   */
  // Gracia extra para un pedido con el comprobante subido (transferencia_informada): se verifica a mano, así que no se
  // cancela apenas vence. Pasado este margen sin confirmar, se libera igual (un comprobante falso no retiene stock para
  // siempre; si la plata llegó de verdad, el pago entra como pagado_tarde y una persona lo resuelve).
  const GRACIA_INFORMADA_HORAS = 72;
  async function vencer(limite = 50) {
    const { rows } = await pool.query<FilaPedido>(
      `SELECT * FROM tienda.pedidos
        WHERE (estado IN ('esperando_pago','esperando_transferencia','a_pagar_en_local','error_reserva') AND vence_en < now())
           OR (estado = 'transferencia_informada' AND vence_en < now() - make_interval(hours => $2))
        ORDER BY vence_en LIMIT $1`, [limite, GRACIA_INFORMADA_HORAS],
    );
    let vencidos = 0;
    for (const p of rows) {
      try {
        if (p.estado === "esperando_pago") {
          await consultarMp(p.numero);
          const ahora = (await pool.query<{ estado: string }>("SELECT estado FROM tienda.pedidos WHERE id = $1", [p.id])).rows[0];
          if (ahora?.estado !== "esperando_pago") continue;
        }
        // Transferencia que se confirma sola (esperando o ya informada): antes de vencer, se mira si llegó y no se procesó.
        if (["esperando_transferencia", "transferencia_informada"].includes(p.estado) && (p.transferencia_via === "talo" || p.transferencia_via === "mercadopago")) {
          await (p.transferencia_via === "talo" ? transferencias.conciliarTalo(p.id) : transferencias.conciliarMp());
          const ahora = (await pool.query<{ estado: string }>("SELECT estado FROM tienda.pedidos WHERE id = $1", [p.id])).rows[0];
          if (ahora?.estado !== p.estado) continue;
        }
        if (p.estado === "error_reserva") {
          // Por si Stocker sí había apartado: se cancela del otro lado (no existe = nada que hacer).
          await (await stockerOError()).cancelarPedido(p.numero, "La tienda no pudo confirmar el pedido");
          await pool.query("UPDATE tienda.pedidos SET estado = 'sin_confirmar', actualizado_en = now() WHERE id = $1", [p.id]);
          await evento(pool, p.id, "sin_confirmar", "vencimientos", "Se liberó cualquier reserva que hubiera quedado en Stocker");
          continue;
        }
        const motivoVenc = p.estado === "transferencia_informada" ? "Pasaron 72 h con el comprobante sin confirmar: se liberó la mercadería" : "No se pagó a tiempo";
        const v = await liberar(p, "vencido", motivoVenc, "vencimientos");
        if (v) {
          vencidos++;
          await deps.colas.email("pedido_vencido", v.email, await datosMail(v, null));
        }
      } catch (e) {
        deps.log.warn({ err: (e as Error).message, pedido: p.numero }, "no se pudo vencer el pedido; se reintenta en la próxima pasada");
      }
    }
    return { revisados: rows.length, vencidos };
  }

  /** Mercado Pago sin aviso todavía: repasa los que están esperando (cada 10 min). */
  async function conciliarMp() {
    const { rows } = await pool.query<{ numero: string }>(
      "SELECT numero FROM tienda.pedidos WHERE estado = 'esperando_pago' AND creado_en > now() - interval '5 days' ORDER BY creado_en LIMIT 100",
    );
    for (const r of rows) await consultarMp(r.numero).catch(() => {});
    return { revisados: rows.length };
  }

  /*
   * ¿La caja todavía no salió del depósito? (para cancelar un pedido ya cobrado)
   *
   * Stocker ya no contesta por un pedido suelto: se lee el feed de novedades
   * desde donde lo dejó el worker, sin moverle el cursor. Lo que el worker ya
   * leyó está en la base (el pedido pasó a enviado o retirado). Sin cursor
   * todavía, o con Stocker caído, no se sabe: se contesta que no (falla cerrado).
   */
  async function sigueEnDeposito(numero: string) {
    const stocker = await stockerOError();
    const { rows } = await pool.query<{ estado: string }>("SELECT estado FROM tienda.pedidos WHERE numero = $1", [numero]);
    if (!rows[0] || !["pagado", "listo_para_retirar"].includes(rows[0].estado)) return false;
    let desde = await leerAjuste<string | null>(pool, CLAVE_CURSOR_NOVEDADES, null);
    if (typeof desde !== "string" || !desde) return false;
    for (let vuelta = 0; vuelta < 20; vuelta++) {
      const r = await stocker.resoluciones(desde, 500);
      for (const x of r.cambios) {
        if (x.pedidoExterno === numero && (x.despachadoEn || x.canceladoEn || x.estadoEnvio === "despachado")) return false;
      }
      if (!r.hayMas || r.cursor === desde) return true;
      desde = r.cursor;
    }
    return false;
  }

  return { sigueEnDeposito, crear, delDueno, publico, pagar, aplicarPagoMp, consultarMp, linkDePago, liberar, vencer, conciliarMp, datosMail, evento, transferencias };
}
export type ServicioPedidos = ReturnType<typeof crearServicioPedidos>;
export { ErrorStocker };
