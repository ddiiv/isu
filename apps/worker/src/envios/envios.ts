import type pg from "pg";
import { avanza, enlaceOpinar, enlaceSeguimiento, firmaSeguimiento, telefonoWhatsapp, type Adaptador, type EstadoEnvio, type Transportes } from "@isu/envios";
import { NOMBRE_TRANSPORTE, type TransporteTienda } from "@isu/shared";
import { cargarPedido, type PedidoVenta } from "../correo/pedido.js";
import { pdfPedido } from "../correo/pdf.js";

/*
 * Envíos del lado del worker (etapa 4):
 *
 *   despachado      el feed de novedades de Stocker dice que el depósito
 *                   despachó el pedido (stocker/novedades.ts): pasa a
 *                   "enviado" y se avisa al cliente.
 *   seguir          se le pregunta al transporte cómo viene cada envío; los
 *                   eventos nuevos se guardan y los cambios importantes se avisan.
 *   mercadoEnvios   después del pago, trae el envío que creó Mercado Pago.
 *   pedirResenas    (etapa 8) unos días después de entregado o retirado, el
 *                   mail "¿Qué te pareció?" con el enlace para opinar.
 *
 * Los avisos (mail y WhatsApp) pasan por tienda.avisos: uno por pedido, tipo
 * y canal. Un reintento o dos réplicas nunca mandan dos veces el mismo.
 */
export const TIPOS_AVISO = ["pago_recibido", "en_camino", "en_sucursal", "llega_hoy", "entregado", "no_entregado"] as const;
export type TipoAviso = (typeof TIPOS_AVISO)[number];

/*
 * Plantillas de WhatsApp (en Meta). Las «aviso_*» traen el botón «Seguir mi
 * envío» (https://www.isuwaya.com/seguimiento/{{1}}, con {{1}} = ISU-1042?t=…)
 * y el código de seguimiento en el texto. Mientras Meta no las apruebe, el
 * worker manda la «pedido_*» de antes (respaldo, sin botón).
 * «aviso_pedido_pagado» lleva además el PDF del pedido (lo arma el trabajo de
 * WhatsApp); su respaldo es «aviso_pago_recibido», con botón y sin PDF.
 */
const PLANTILLA_WA: Record<TipoAviso, { nueva: string | null; vieja: string | null }> = {
  pago_recibido: { nueva: "aviso_pedido_pagado", vieja: "aviso_pago_recibido" },
  en_camino: { nueva: "aviso_en_camino", vieja: "pedido_en_camino" },
  en_sucursal: { nueva: "aviso_en_sucursal", vieja: "pedido_en_sucursal" },
  llega_hoy: { nueva: "aviso_llega_hoy", vieja: "pedido_llega_hoy" },
  entregado: { nueva: null, vieja: "pedido_entregado" },
  no_entregado: { nueva: "aviso_no_entregado", vieja: "pedido_no_entregado" },
};

export interface DepsEnvios {
  pool: pg.Pool;
  transportes: Transportes;
  /** Encola en notificaciones (email / whatsapp). */
  encolar: (nombre: "email" | "whatsapp", datos: Record<string, unknown>, id: string) => Promise<unknown>;
  /** Encola en stocker (cargar el número de seguimiento). */
  encolarStocker: (nombre: "envio", datos: Record<string, unknown>, id: string) => Promise<unknown>;
  sitio: string | undefined;
  secreto: string | undefined;
  /** Publica en el grupo de WhatsApp de los empleados (por el portal mayorista); sin él no se avisa. Tira error si no salió. */
  grupo?: (m: { texto: string; pdf: Buffer; archivo: string }) => Promise<void>;
  log?: Pick<Console, "warn">;
}

interface FilaPedido {
  id: number; numero: string; estado: string; entrega: string; nombre: string; email: string; telefono: string;
  transporte: string | null; servicio_envio: string | null; sucursal_envio: { nombre?: string; direccion?: string } | null; avisos_whatsapp: boolean;
}

const TITULO_AVISO: Record<TipoAviso, string> = {
  pago_recibido: "pago recibido", en_camino: "en camino", en_sucursal: "en sucursal", llega_hoy: "llega hoy", entregado: "entregado", no_entregado: "no entregado",
};

/** El mensaje de una venta para el grupo de los empleados (va con el PDF del pedido). */
export function textoParaElGrupo(p: PedidoVenta) {
  const entrega = p.entrega === "retiro" ? `Retira en el local${p.local ? ` ${p.local}` : ""}`
    : `${p.transporte ?? "Envío"}${p.sucursal ? ` a sucursal · ${p.sucursal}` : ` a domicilio · ${p.direccion ?? ""}`}`;
  return [
    `*Venta ${p.numero} · tienda minorista (isuwaya.com)* — pagada, para armar`,
    `${p.nombre} · Tel. ${p.telefono}`,
    `Entrega: ${entrega}`,
    ...p.items.map((i) => `· ${[i.nombre, i.color, i.talle].filter(Boolean).join(" ")} x${i.cantidad}`),
  ].join("\n").slice(0, 2900);
}

const FINALES: EstadoEnvio[] = ["entregado", "devuelto", "cancelado"];

export function crearEnvios(d: DepsEnvios) {
  const log = d.log ?? console;

  const adaptadorDe = (t: string): Adaptador | null =>
    t === "mercado_envios" ? d.transportes.mercadoEnvios : d.transportes.adaptadores[t as Exclude<TransporteTienda, "mercado_envios">] ?? null;

  async function avisosWhatsappActivos() {
    const { rows } = await d.pool.query<{ valor: unknown }>("SELECT valor FROM tienda.ajustes WHERE clave = 'avisosWhatsapp'");
    return rows[0]?.valor !== false;
  }

  /**
   * Avisa al cliente (una sola vez por tipo y canal). «Pago recibido» va sólo
   * por WhatsApp: el mail del pago lo manda la API.
   * aMano: el botón de la ficha del pedido; sólo WhatsApp, aunque ya se haya mandado
   * o estén apagados en Ajustes (lo decide la persona del backoffice).
   */
  async function avisar(pedidoId: number, tipo: TipoAviso, aMano: { quien: string | null } | null = null) {
    const { rows } = await d.pool.query<FilaPedido & { seguimiento: string | null }>(
      `SELECT p.id, p.numero, p.estado, p.entrega, p.nombre, p.email, p.telefono, p.transporte, p.servicio_envio, p.sucursal_envio, p.avisos_whatsapp,
              e.seguimiento
         FROM tienda.pedidos p LEFT JOIN tienda.envios e ON e.pedido_id = p.id AND e.activo WHERE p.id = $1`, [pedidoId]);
    const p = rows[0];
    if (!p) return { email: false, whatsapp: false };
    const transporte = NOMBRE_TRANSPORTE[(p.transporte ?? "estandar") as TransporteTienda] ?? "el correo";
    const enlace = d.sitio && d.secreto ? enlaceSeguimiento(d.sitio, p.numero, d.secreto) : `${d.sitio ?? ""}/cuenta`;
    // El número de Mercado Libre y el id del viaje de Cabify no le sirven al cliente.
    const seguimiento = p.transporte && !["mercado_envios", "cabify"].includes(p.transporte) ? p.seguimiento : null;
    const sucursal = p.sucursal_envio?.nombre ? `${p.sucursal_envio.nombre}${p.sucursal_envio.direccion ? ` (${p.sucursal_envio.direccion})` : ""}` : null;
    const primerNombre = p.nombre.split(" ")[0] ?? p.nombre;
    const nuevo = async (canal: "email" | "whatsapp") =>
      (await d.pool.query("INSERT INTO tienda.avisos (pedido_id, tipo, canal) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [p.id, tipo, canal])).rowCount === 1;

    let email = false, wa = false;
    if (!aMano && tipo !== "pago_recibido" && await nuevo("email")) {
      await d.encolar("email", { plantilla: `envio_${tipo}`, para: p.email, datos: { numero: p.numero, nombre: primerNombre, transporte, seguimiento, sucursal, enlace } }, `aviso-${p.id}-${tipo}-email`);
      email = true;
    }
    const tel = p.avisos_whatsapp && d.transportes.whatsapp ? telefonoWhatsapp(p.telefono) : null;
    const plantillas = PLANTILLA_WA[tipo];
    // El botón lleva el enlace firmado: sin el secreto, sale la plantilla de antes (con el enlace en el texto).
    const boton = d.secreto && plantillas.nueva ? `${encodeURIComponent(p.numero)}?t=${firmaSeguimiento(p.numero, d.secreto)}` : null;
    const codigo = seguimiento ?? "lo ves con el botón de abajo";
    const nueva: Record<TipoAviso, string[]> = {
      pago_recibido: [primerNombre, p.numero],
      en_camino: [primerNombre, p.numero, transporte, codigo],
      en_sucursal: [primerNombre, p.numero, sucursal ?? transporte, codigo],
      llega_hoy: [primerNombre, p.numero],
      entregado: [],
      no_entregado: [primerNombre, p.numero, transporte],
    };
    const vieja: Record<TipoAviso, string[]> = {
      pago_recibido: [primerNombre, p.numero],
      en_camino: [primerNombre, p.numero, transporte, enlace],
      en_sucursal: [primerNombre, p.numero, sucursal ?? transporte, enlace],
      llega_hoy: [primerNombre, p.numero, enlace],
      entregado: [primerNombre, p.numero],
      no_entregado: [primerNombre, p.numero, transporte, enlace],
    };
    // Una «aviso_*» de respaldo también lleva el botón (y sin el botón no se puede mandar).
    const respaldo = plantillas.vieja ? { plantilla: plantillas.vieja, parametros: vieja[tipo], ...plantillas.vieja.startsWith("aviso_") ? { boton } : {} } : undefined;
    const mensaje = boton
      ? { plantilla: plantillas.nueva, parametros: nueva[tipo], boton, respaldo, ...tipo === "pago_recibido" ? { documento: p.numero } : {} }
      : respaldo && !respaldo.plantilla.startsWith("aviso_") ? respaldo : null;
    if (tel && mensaje && (aMano || (await avisosWhatsappActivos() && await nuevo("whatsapp")))) {
      if (aMano) await nuevo("whatsapp");
      await d.encolar("whatsapp", { telefono: tel, ...mensaje }, aMano ? `aviso-${p.id}-${tipo}-wa-${Date.now()}` : `aviso-${p.id}-${tipo}-wa`);
      wa = true;
      if (aMano) await evento(d.pool, p.id, p.estado, `WhatsApp mandado a mano: ${TITULO_AVISO[tipo]}`, aMano.quien ?? "backoffice");
    }
    return { email, whatsapp: wa };
  }

  /**
   * Venta pagada: al grupo de WhatsApp de los empleados, para armarla, con el
   * PDF del pedido. Una sola vez por pedido; si el grupo no está (WhatsApp
   * desconectado), el trabajo reintenta.
   */
  async function avisarEmpleados(numero: string) {
    if (!d.grupo) return { omitido: "sin PORTAL_AVISOS_TOKEN" };
    const p = await cargarPedido(d.pool, numero);
    if (!p) return { motivo: "no_existe" };
    const ya = await d.pool.query("SELECT 1 FROM tienda.avisos a JOIN tienda.pedidos p ON p.id = a.pedido_id WHERE p.numero = $1 AND a.tipo = 'empleados'", [numero]);
    if (ya.rowCount) return { repetido: true };
    await d.grupo({ texto: textoParaElGrupo(p), pdf: await pdfPedido(p, true), archivo: `${p.numero}-pedido.pdf` });
    await d.pool.query("INSERT INTO tienda.avisos (pedido_id, tipo, canal) SELECT id, 'empleados', 'whatsapp' FROM tienda.pedidos WHERE numero = $1 ON CONFLICT DO NOTHING", [numero]);
    return { grupo: true };
  }

  /** El trabajo envios/avisar: por número de pedido. */
  async function avisarPedido(numero: string, tipo: TipoAviso, quien: string | null) {
    const { rows } = await d.pool.query<{ id: number }>("SELECT id FROM tienda.pedidos WHERE numero = $1", [numero]);
    if (!rows[0]) return { motivo: "no_existe" };
    // Sin quien: «pago recibido» automático (una sola vez). Con quien: el botón del backoffice.
    return avisar(rows[0].id, tipo, quien ? { quien } : null);
  }

  const evento = (db: pg.Pool | pg.PoolClient, pedidoId: number, estado: string, detalle: string, actor = "envios") =>
    db.query("INSERT INTO tienda.pedido_eventos (pedido_id, estado, detalle, actor) VALUES ($1, $2, $3, $4)", [pedidoId, estado, detalle.slice(0, 300), actor.slice(0, 120)]);

  /**
   * Stocker despachó el pedido (o avisó que falta mercadería). Idempotente:
   * el feed repite el cambio con cada novedad del pedido y la segunda vez no
   * cambia nada.
   */
  async function despachado(numero: string, que: "despachado" | "faltante") {
    const cli = await d.pool.connect();
    let aviso!: TipoAviso;
    let pedidoId: number;
    try {
      await cli.query("BEGIN");
      const { rows } = await cli.query<FilaPedido>("SELECT * FROM tienda.pedidos WHERE numero = $1 FOR UPDATE", [numero]);
      const p = rows[0];
      if (!p) { await cli.query("ROLLBACK"); return { cambio: false, motivo: "no_existe" }; }
      pedidoId = p.id;
      if (que === "faltante") {
        const FALTA = "Stocker: falta mercadería para despachar este pedido. Revisalo en Envíos del día.";
        const ultimo = await cli.query<{ detalle: string | null }>("SELECT detalle FROM tienda.pedido_eventos WHERE pedido_id = $1 ORDER BY id DESC LIMIT 1", [p.id]);
        if (ultimo.rows[0]?.detalle === FALTA) { await cli.query("ROLLBACK"); return { cambio: false, motivo: "ya_avisado" }; }
        await evento(cli, p.id, p.estado, FALTA);
        await cli.query("UPDATE tienda.envios SET ultimo_error = 'Falta mercadería en el depósito', actualizado_en = now() WHERE pedido_id = $1 AND activo", [p.id]);
        await cli.query("COMMIT");
        return { cambio: true, faltante: true };
      }
      if (p.entrega === "retiro") {
        // Retiro en el local: el depósito lo entrega en el mostrador.
        if (!["pagado", "listo_para_retirar"].includes(p.estado)) { await cli.query("ROLLBACK"); return { cambio: false, motivo: p.estado }; }
        await cli.query("UPDATE tienda.pedidos SET estado = 'retirado', actualizado_en = now() WHERE id = $1", [p.id]);
        await evento(cli, p.id, "retirado", "Entregado en el local (despachado en Stocker)");
        await cli.query("COMMIT");
        return { cambio: true, estado: "retirado" };
      }
      const envio = await cli.query<{ id: number; estado: EstadoEnvio }>(
        `UPDATE tienda.envios SET despachado_en = COALESCE(despachado_en, now()), ultimo_error = NULL,
                estado = CASE WHEN estado = 'creado' THEN 'en_camino' ELSE estado END,
                proximo_chequeo = LEAST(proximo_chequeo, now() + interval '20 minutes'), actualizado_en = now()
          WHERE pedido_id = $1 AND activo RETURNING id, estado`, [p.id]);
      if (p.estado !== "pagado") { await cli.query("COMMIT"); return { cambio: false, motivo: p.estado }; }
      await cli.query("UPDATE tienda.pedidos SET estado = 'enviado', actualizado_en = now() WHERE id = $1", [p.id]);
      const nombre = NOMBRE_TRANSPORTE[(p.transporte ?? "estandar") as TransporteTienda];
      await evento(cli, p.id, "enviado", envio.rows[0] ? `Despachado con ${nombre}` : "Despachado");
      await cli.query("COMMIT");
      aviso = p.servicio_envio === "en_el_dia" ? "llega_hoy" : "en_camino";
    } catch (e) {
      await cli.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      cli.release();
    }
    await avisar(pedidoId!, aviso);
    return { cambio: true, estado: "enviado" };
  }

  /** Le pregunta al transporte por un envío y guarda lo nuevo. */
  async function seguir(envioId: number) {
    const { rows } = await d.pool.query<{ id: number; pedido_id: number; transporte: string; seguimiento: string | null; externo_id: string | null; estado: EstadoEnvio; despachado_en: Date | null; errores_seguidos: number; servicio: string }>(
      "SELECT * FROM tienda.envios WHERE id = $1 AND activo", [envioId]);
    const e = rows[0];
    if (!e || FINALES.includes(e.estado)) return { eventos: 0 };
    // Correo Argentino (MiCorreo) sin el número del rótulo todavía: no hay qué preguntar.
    if (!e.seguimiento) return { eventos: 0, motivo: "sin_numero" };
    const ad = adaptadorDe(e.transporte);
    if (!ad) return { eventos: 0, motivo: "sin_transporte" };

    let eventos;
    try {
      eventos = await ad.seguimiento({ seguimiento: e.seguimiento, externoId: e.externo_id });
    } catch (err) {
      // Espera creciente: 15 min, 30, 1 h… hasta 12 h. En "Problemas" a partir del quinto.
      const espera = Math.min(12 * 60, 15 * 2 ** Math.min(e.errores_seguidos, 6));
      await d.pool.query(
        "UPDATE tienda.envios SET errores_seguidos = errores_seguidos + 1, ultimo_error = $2, proximo_chequeo = now() + make_interval(mins => $3) WHERE id = $1",
        [e.id, String((err as Error).message).slice(0, 300), espera]);
      throw err;
    }

    let nuevos = 0;
    for (const ev of eventos) {
      const r = await d.pool.query(
        "INSERT INTO tienda.envio_eventos (envio_id, fecha, estado, descripcion, ubicacion) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING",
        [e.id, ev.fecha, ev.estado, ev.descripcion.slice(0, 300), ev.ubicacion?.slice(0, 120) ?? null]);
      nuevos += r.rowCount ?? 0;
    }
    // El estado es el del último evento (si avanza: un evento viejo que llega tarde no hace retroceder).
    const ultimo = [...eventos].sort((a, b) => a.fecha.getTime() - b.fecha.getTime()).at(-1);
    let estado = e.estado;
    if (ultimo && ultimo.estado !== e.estado && avanza(e.estado, ultimo.estado)) estado = ultimo.estado;
    // Antes de que Stocker lo despache no se avisa nada (el paquete sigue en el depósito).
    if (!e.despachado_en && estado !== "creado") estado = e.estado;

    const proximo = FINALES.includes(estado) ? 24 * 60 : estado === "en_reparto" ? 30 : 120;
    await d.pool.query(
      `UPDATE tienda.envios SET estado = $2::varchar, errores_seguidos = 0, ultimo_error = NULL, proximo_chequeo = now() + make_interval(mins => $3),
              entregado_en = CASE WHEN $2::varchar = 'entregado' THEN COALESCE(entregado_en, now()) ELSE entregado_en END, actualizado_en = now()
        WHERE id = $1`, [e.id, estado, proximo]);

    if (estado !== e.estado) await alCambiar(e.pedido_id, estado, e.transporte);
    return { eventos: nuevos, estado };
  }

  async function alCambiar(pedidoId: number, estado: EstadoEnvio, transporte: string) {
    const nombre = NOMBRE_TRANSPORTE[transporte as TransporteTienda] ?? transporte;
    if (estado === "entregado") {
      const r = await d.pool.query("UPDATE tienda.pedidos SET estado = 'entregado', actualizado_en = now() WHERE id = $1 AND estado = 'enviado'", [pedidoId]);
      if (r.rowCount) await evento(d.pool, pedidoId, "entregado", `Entregado (${nombre})`);
      await avisar(pedidoId, "entregado");
    } else if (estado === "en_sucursal") {
      await avisar(pedidoId, "en_sucursal");
    } else if (estado === "en_reparto") {
      await avisar(pedidoId, "llega_hoy");
    } else if (estado === "no_entregado") {
      await evento(d.pool, pedidoId, "enviado", `${nombre}: no se pudo entregar`);
      await avisar(pedidoId, "no_entregado");
    } else if (estado === "devuelto") {
      await evento(d.pool, pedidoId, "enviado", `${nombre}: el envío vuelve al remitente. Revisalo en Envíos → Problemas.`);
    }
  }

  /**
   * Cada 10 minutos: los envíos a los que les toca. Se "reservan" moviendo
   * proximo_chequeo, así dos réplicas del worker no preguntan por el mismo.
   */
  async function seguirPendientes(limite = 40) {
    const { rows } = await d.pool.query<{ id: number }>(
      `UPDATE tienda.envios SET proximo_chequeo = now() + interval '15 minutes'
        WHERE id IN (SELECT id FROM tienda.envios
                      WHERE activo AND estado NOT IN ('entregado', 'devuelto', 'cancelado') AND despachado_en IS NOT NULL AND seguimiento IS NOT NULL
                        AND despachado_en > now() - interval '60 days' AND proximo_chequeo <= now()
                      ORDER BY proximo_chequeo LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING id`, [limite]);
    let ok = 0, fallas = 0;
    for (const r of rows) {
      try { await seguir(r.id); ok++; } catch (e) { fallas++; log.warn(`[envios] seguimiento ${r.id}: ${(e as Error).message}`); }
    }
    return { revisados: rows.length, ok, fallas };
  }

  /** Mercado Envíos: el envío lo creó Mercado Pago con el pago. Si todavía no está, se reintenta. */
  async function mercadoEnvios(numero: string, pagoId: string) {
    const me = d.transportes.mercadoEnvios;
    if (!me) return { motivo: "sin_mercado_envios" };
    const { rows } = await d.pool.query<{ id: number; transporte: string | null }>("SELECT id, transporte FROM tienda.pedidos WHERE numero = $1", [numero]);
    const p = rows[0];
    if (!p || p.transporte !== "mercado_envios") return { motivo: "no_corresponde" };
    const e = await me.envioDePago(pagoId);
    if (!e) throw new Error(`Mercado Pago todavía no tiene el envío del pago ${pagoId}`);
    await d.pool.query(
      `INSERT INTO tienda.envios (pedido_id, transporte, servicio, seguimiento, externo_id, costo, creado_por, proximo_chequeo)
       SELECT $1, 'mercado_envios', 'domicilio', $2, $2, $3, 'mercado pago', now() + interval '30 minutes'
        WHERE NOT EXISTS (SELECT 1 FROM tienda.envios WHERE pedido_id = $1 AND activo)
       ON CONFLICT DO NOTHING`, [p.id, e.id, e.costo]);
    if (e.costo !== null) await d.pool.query("UPDATE tienda.pedidos SET envio_mercado_pago = $2 WHERE id = $1", [p.id, e.costo]);
    await d.encolarStocker("envio", { numero, tipo: "mercado_envios", seguimiento: e.id }, `envio-${numero}-${e.id}`);
    return { seguimiento: e.id };
  }

  /*
   * Pide la opinión de las compras cerradas hace `pedirDias` días (ajuste
   * resenas). Se marca ANTES de encolar, en la misma consulta: dos réplicas o
   * un reintento no mandan dos mails. Lo cerrado hace más de 30 días ya no
   * se pide (la persona no se acuerda, y llega como spam).
   */
  async function pedirResenas(limite = 50) {
    if (!d.sitio || !d.secreto) return { pedidos: 0, motivo: "Falta SITIO_URL o INTERNO_TOKEN" };
    const aj = (await d.pool.query<{ valor: { pedirDias?: number } }>("SELECT valor FROM tienda.ajustes WHERE clave = 'resenas'")).rows[0]?.valor;
    const dias = Number.isInteger(aj?.pedirDias) ? Math.min(60, Math.max(1, aj!.pedirDias!)) : 4;
    const { rows } = await d.pool.query<{ id: number; numero: string; nombre: string; email: string }>(
      `UPDATE tienda.pedidos p SET resena_pedida_en = now()
         FROM (SELECT id FROM tienda.pedidos
                WHERE cerrado_en IS NOT NULL AND resena_pedida_en IS NULL
                  AND cerrado_en <= now() - make_interval(days => $1) AND cerrado_en > now() - make_interval(days => $1 + 30)
                  AND estado IN ('entregado', 'retirado')
                ORDER BY cerrado_en LIMIT $2 FOR UPDATE SKIP LOCKED) x
        WHERE p.id = x.id
        RETURNING p.id, p.numero, p.nombre, p.email`,
      [dias, limite],
    );
    for (const p of rows) {
      const { rows: items } = await d.pool.query<{ nombre: string }>(
        "SELECT DISTINCT ON (producto_id) nombre FROM tienda.pedido_items WHERE pedido_id = $1 AND producto_id IS NOT NULL ORDER BY producto_id, id LIMIT 10", [p.id]);
      await d.encolar("email", {
        plantilla: "pedir_resena", para: p.email,
        datos: {
          numero: p.numero, nombre: p.nombre.split(" ")[0] ?? p.nombre, prendas: items.map((i) => i.nombre),
          enlace: enlaceOpinar(d.sitio, p.numero, d.secreto),
          // Una estrella = un botón: tocarla abre la página con esas estrellas ya marcadas.
          estrellas: [5, 4, 3, 2, 1].map((e) => ({ estrellas: e, enlace: enlaceOpinar(d.sitio!, p.numero, d.secreto!, e) })),
        },
      }, `resena-${p.id}`);
    }
    return { pedidos: rows.length };
  }

  /*
   * El botón «Marcar entregado» del backoffice: cierra el envío y manda el aviso de entrega. Es
   * para Correo Argentino, donde la entrega vive sólo en el portal público (el seguimiento por API
   * no la trae): el operador la ve ahí y la marca. El aviso va a mano (quien), así sale aunque los
   * avisos automáticos estén apagados.
   */
  async function marcarEntregado(numero: string, quien: string | null) {
    const { rows } = await d.pool.query<{ id: number; pedido_id: number; transporte: string }>(
      `UPDATE tienda.envios e SET estado = 'entregado', entregado_en = COALESCE(entregado_en, now()),
              errores_seguidos = 0, ultimo_error = NULL, actualizado_en = now()
         FROM tienda.pedidos p
        WHERE p.id = e.pedido_id AND p.numero = $1 AND e.activo AND e.estado NOT IN ('entregado', 'devuelto', 'cancelado')
        RETURNING e.id, e.pedido_id, e.transporte`, [numero]);
    const e = rows[0];
    if (!e) return { cambio: false, motivo: "no_marcable" };
    const nombre = NOMBRE_TRANSPORTE[e.transporte as TransporteTienda] ?? e.transporte;
    const r = await d.pool.query("UPDATE tienda.pedidos SET estado = 'entregado', actualizado_en = now() WHERE id = $1 AND estado = 'enviado'", [e.pedido_id]);
    if (r.rowCount) await evento(d.pool, e.pedido_id, "entregado", `Entregado (${nombre}, marcado a mano)`);
    await avisar(e.pedido_id, "entregado", { quien });
    return { cambio: true };
  }

  return { avisar, avisarPedido, avisarEmpleados, despachado, seguir, seguirPendientes, mercadoEnvios, pedirResenas, marcarEntregado };
}
export type Envios = ReturnType<typeof crearEnvios>;
