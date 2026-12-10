import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type pg from "pg";
import type { Redis } from "ioredis";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { LOGO_ISUWAYA_PNG_BASE64 } from "./logo-isuwaya.js";
import { CP, NOMBRE_TRANSPORTE, type TransporteTienda } from "@isu/shared";
import { ErrorTransporte, telefonoWhatsapp, type Paquete, type Transportes } from "@isu/envios";
import type { Almacen } from "@isu/almacen";
import type { Entorno } from "../../entorno.js";
import type { Colas } from "../../lib/colas.js";
import { ErrorHttp } from "../../lib/errores.js";
import { esInterno, ipDe } from "../../lib/cliente.js";
import { leerAjuste } from "../productos/consultas.js";
import type { CotizadorEnvios, PrendaDelPaquete } from "../envios/cotizador.js";
import { auditar, exigir, registrarAcceso } from "./sesion.js";

/*
 * Backoffice de envíos (etapa 4). El circuito:
 *
 *   1. "Para preparar": pedidos pagados que salen con un transporte. Se
 *      eligen (de a muchos) y "Preparar" crea el envío en cada transporte,
 *      guarda la etiqueta y le pasa a Stocker el número de seguimiento.
 *      Correo Argentino (MiCorreo): "Preparar" lo carga en MiCorreo; el
 *      rótulo se paga e imprime allá y su número se carga acá (etapa 15).
 *   2. "Etiquetados": se imprimen las etiquetas (un solo PDF) y se arman los
 *      paquetes, todo el pedido en una bolsa (dice cuál). El depósito los
 *      despacha desde Envíos del día en Stocker: ahí se descuenta el stock y
 *      Stocker le avisa a la tienda.
 *   3. "En camino": el worker sigue cada envío y avisa al cliente.
 *   4. "Problemas": no se pudo entregar, se devolvió o el transporte no responde.
 *
 * Con Ajustes → «Preparar los envíos solos» (prendido si no se tocó), el paso 1
 * lo hace el worker apenas el pedido queda pagado (por Mercado Pago, una
 * transferencia o un pago registrado a mano), para Correo, Andreani y OCA.
 * Cabify no: preparar pide el cadete en el momento. Lo que no se pudo
 * preparar solo queda en «Para preparar», con el motivo en la ficha. Cancelar
 * un pedido pagado saca su envío de acá y avisa que hay que anularlo en el
 * portal del transporte (ver liberar en pedidos/servicio.ts).
 *
 * Mercado Envíos no se "prepara": el envío lo crea Mercado Pago con el pago;
 * acá sólo se trae (si todavía no llegó) y se baja su etiqueta.
 */
export interface DepsEnviosAdmin {
  pool: pg.Pool; redis: Redis; env: Entorno; colas: Colas; transportes: Transportes; cotizador: CotizadorEnvios; etiquetas: Almacen | null;
}

const NUMERO = z.string().regex(/^ISU-\d{4,10}$/);
const Numeros = z.array(NUMERO).min(1).max(30);
const VISTAS = ["preparar", "etiquetados", "en_camino", "problemas", "entregados"] as const;
/** Los que el worker prepara solos al cobrarse (Cabify no: pide el cadete en el momento; Mercado Envíos lo crea Mercado Pago). */
export const SE_PREPARAN_SOLOS = new Set(["correo_argentino", "andreani", "oca"]);
/** Los que reintenta el worker sin respuesta del transporte: desde acá, "problema". */
const ERRORES_PROBLEMA = 5;

const CONDICION: Record<(typeof VISTAS)[number], string> = {
  preparar: "p.estado = 'pagado' AND p.transporte NOT IN ('estandar', 'moto') AND e.id IS NULL",
  etiquetados: "p.estado = 'pagado' AND e.id IS NOT NULL AND e.despachado_en IS NULL",
  en_camino: `e.despachado_en IS NOT NULL AND e.seguimiento IS NOT NULL AND e.estado NOT IN ('entregado','no_entregado','devuelto','cancelado') AND e.errores_seguidos < ${ERRORES_PROBLEMA}`,
  // Salió sin el número del rótulo (Correo): el cliente no lo puede seguir.
  problemas: `e.id IS NOT NULL AND (e.estado IN ('no_entregado','devuelto') OR e.errores_seguidos >= ${ERRORES_PROBLEMA} OR (e.seguimiento IS NULL AND e.despachado_en IS NOT NULL AND e.estado NOT IN ('entregado','cancelado')))`,
  entregados: "e.estado = 'entregado' AND e.entregado_en > now() - interval '30 days'",
};

interface FilaPreparar {
  id: number; numero: string; estado: string; nombre: string; apellido: string; email: string; telefono: string; dni: string;
  direccion: { calle: string; numero: string; piso?: string; cp: string; localidad: string; provincia: string; indicaciones?: string } | null;
  transporte: TransporteTienda | "estandar" | "moto"; servicio_envio: "domicilio" | "sucursal" | "en_el_dia"; sucursal_envio: { id: string } | null;
  paquete_envio: Paquete | null; total: number; subtotal: number; descuento: number; prendas: number;
}

/** Corta un texto en líneas que entran en `max` puntos (pdf-lib no envuelve solo). */
function envolver(texto: string, font: PDFFont, size: number, max: number): string[] {
  const salida: string[] = [];
  for (const parrafo of texto.split("\n")) {
    let linea = "";
    for (const palabra of parrafo.split(" ")) {
      const prueba = linea ? `${linea} ${palabra}` : palabra;
      if (linea && font.widthOfTextAtSize(prueba, size) > max) { salida.push(linea); linea = palabra; }
      else linea = prueba;
    }
    if (linea) salida.push(linea);
  }
  return salida;
}

// Code 39: cada carácter son 9 elementos (barra/espacio alternados, 3 anchos). Sin dependencias, escaneable.
const CODE39: Record<string, string> = {
  "0": "NNNWWNWNN", "1": "WNNWNNNNW", "2": "NNWWNNNNW", "3": "WNWWNNNNN", "4": "NNNWWNNNW",
  "5": "WNNWWNNNN", "6": "NNWWWNNNN", "7": "NNNWNNWNW", "8": "WNNWNNWNN", "9": "NNWWNNWNN",
  A: "WNNNNWNNW", B: "NNWNNWNNW", C: "WNWNNWNNN", D: "NNNNWWNNW", E: "WNNNWWNNN", F: "NNWNWWNNN",
  G: "NNNNNWWNW", H: "WNNNNWWNN", I: "NNWNNWWNN", J: "NNNNWWWNN", K: "WNNNNNNWW", L: "NNWNNNNWW",
  M: "WNWNNNNWN", N: "NNNNWNNWW", O: "WNNNWNNWN", P: "NNWNWNNWN", Q: "NNNNNNWWW", R: "WNNNNNWWN",
  S: "NNWNNNWWN", T: "NNNNWNWWN", U: "WWNNNNNNW", V: "NWWNNNNNW", W: "WWWNNNNNN", X: "NWNNWNNNW",
  Y: "WWNNWNNNN", Z: "NWWNWNNNN", "-": "NWNNNNWNW", ".": "WWNNNNWNN", " ": "NWWNNNNWN",
  "*": "NWNNWNNWN", $: "NWNWNWNNN", "/": "NWNWNNNWN", "+": "NWNNNWNWN", "%": "NNNWNWNWN",
};
// Self-check: todo patrón Code 39 son 9 elementos con exactamente 3 anchos.
for (const [c, p] of Object.entries(CODE39)) {
  if (p.length !== 9 || [...p].filter((x) => x === "W").length !== 3) throw new Error(`Code39 inválido: ${c}`);
}

/** Dibuja un código de barras Code 39 de `texto` ocupando `ancho`, con los dígitos legibles debajo. */
function dibujarCode39(pagina: PDFPage, texto: string, font: PDFFont, x: number, y: number, ancho: number, alto: number) {
  const limpio = texto.toUpperCase().replace(/[^0-9A-Z \-.$/+%]/g, "");
  const cadena = `*${limpio}*`;
  const elems: { u: number; tinta: boolean }[] = [];
  [...cadena].forEach((c, i) => {
    [...(CODE39[c] ?? "NWNNNNWNW")].forEach((e, j) => elems.push({ u: e === "W" ? 3 : 1, tinta: j % 2 === 0 }));
    if (i < cadena.length - 1) elems.push({ u: 1, tinta: false }); // espacio entre caracteres
  });
  const unidad = ancho / elems.reduce((s, e) => s + e.u, 0);
  let cx = x;
  for (const e of elems) {
    if (e.tinta) pagina.drawRectangle({ x: cx, y, width: e.u * unidad, height: alto, color: rgb(0, 0, 0) });
    cx += e.u * unidad;
  }
  const w = font.widthOfTextAtSize(limpio, 9);
  pagina.drawText(limpio, { x: x + (ancho - w) / 2, y: y - 11, size: 9, font });
}

export async function rutasEnviosAdmin(app: FastifyInstance, deps: DepsEnviosAdmin) {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { pool } = deps;
  const ip = (req: FastifyRequest) => ipDe(req, deps.env.INTERNO_TOKEN);

  api.get("/v1/admin/envios", {
    schema: { querystring: z.object({ vista: z.enum(VISTAS).default("preparar"), q: z.string().trim().max(80).optional() }).strict() },
  }, async (req) => {
    const a = await exigir(pool, req);
    // Nombre, localidad y CP de cada cliente: queda registrado quién los vio.
    await registrarAcceso(pool, deps.redis, a, "envios", req.query.vista, ip(req));
    const params: unknown[] = [];
    let extra = "";
    if (req.query.q) { params.push(`%${req.query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); extra = ` AND (p.numero ILIKE $1 OR p.email ILIKE $1 OR (p.nombre || ' ' || p.apellido) ILIKE $1 OR e.seguimiento ILIKE $1)`; }
    const { rows } = await pool.query(
      `SELECT p.numero, p.estado, p.nombre || ' ' || p.apellido AS cliente, p.transporte, p.servicio_envio AS servicio,
              p.direccion->>'cp' AS cp, p.direccion->>'localidad' AS localidad, p.sucursal_envio->>'nombre' AS sucursal,
              p.pagado_en AS "pagadoEn", p.avisos_whatsapp AS "avisosWhatsapp",
              (SELECT COALESCE(sum(cantidad), 0)::int FROM tienda.pedido_items i WHERE i.pedido_id = p.id) AS prendas,
              e.seguimiento, e.estado AS "estadoEnvio", e.etiqueta_clave IS NOT NULL AS "tieneEtiqueta",
              (e.id IS NOT NULL AND e.seguimiento IS NULL) AS "faltaNumero",
              p.paquete_envio->>'bolsa' AS bolsa, (p.paquete_envio->>'entra') = 'false' AS "bolsaNoEntra",
              e.despachado_en AS "despachadoEn", e.entregado_en AS "entregadoEn", e.ultimo_error AS "ultimoError", e.errores_seguidos AS "erroresSeguidos"
         FROM tienda.pedidos p
         LEFT JOIN tienda.envios e ON e.pedido_id = p.id AND e.activo
        WHERE p.entrega = 'envio' AND ${CONDICION[req.query.vista]}${extra}
        ORDER BY p.servicio_envio = 'en_el_dia' DESC, p.pagado_en NULLS LAST, p.id
        LIMIT 300`, params);
    const conteo = await pool.query<{ vista: string; n: number }>(
      `SELECT v.vista, count(*)::int AS n FROM tienda.pedidos p LEFT JOIN tienda.envios e ON e.pedido_id = p.id AND e.activo,
         LATERAL (VALUES ${VISTAS.map((v) => `('${v}', ${CONDICION[v]})`).join(", ")}) AS v(vista, cumple)
        WHERE p.entrega = 'envio' AND v.cumple GROUP BY v.vista`);
    return {
      envios: rows.map((r) => ({ ...r, nombreTransporte: NOMBRE_TRANSPORTE[r.transporte as TransporteTienda] ?? r.transporte, urlSeguimiento: urlDe(r.transporte, r.seguimiento) })),
      conteo: Object.fromEntries(VISTAS.map((v) => [v, conteo.rows.find((c) => c.vista === v)?.n ?? 0])),
      transportes: Object.keys(deps.transportes.adaptadores),
      // Los que imprimen la etiqueta en su portal (MiCorreo).
      portales: Object.fromEntries(Object.entries(deps.transportes.adaptadores).filter(([, a]) => a?.portalEtiquetas).map(([t, a]) => [t, a!.portalEtiquetas!])),
    };
  });

  const urlDe = (t: string, s: string | null) => (s ? deps.transportes.adaptadores[t as TransporteTienda]?.urlSeguimiento(s) ?? null : null);

  /*
   * Preparar: por cada pedido, crear el envío en el transporte y guardar la
   * etiqueta. De a uno (los transportes no quieren ráfagas) y con un candado
   * por pedido: un doble clic no crea dos envíos (y dos cobros) en Andreani.
   */
  api.post("/v1/admin/envios/preparar", { schema: { body: z.object({ numeros: Numeros }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const cfg = await deps.cotizador.config();
    const resultados: Array<{ numero: string; ok: boolean; seguimiento?: string | null; etiqueta?: boolean; portal?: string | null; mensaje?: string }> = [];
    for (const numero of [...new Set(req.body.numeros)]) {
      const candado = `isu:preparar:${numero}`;
      if (await deps.redis.set(candado, "1", "EX", 120, "NX").catch(() => "OK") !== "OK") {
        resultados.push({ numero, ok: false, mensaje: "Ya se está preparando (esperá unos segundos)." });
        continue;
      }
      try {
        resultados.push({ numero, ok: true, ...await preparar(numero, cfg, a.email) });
      } catch (e) {
        const mensaje = e instanceof ErrorHttp ? e.message
          : e instanceof ErrorTransporte ? `${NOMBRE_TRANSPORTE[e.transporte as TransporteTienda] ?? e.transporte}: ${e.message}`
          : "No se pudo crear el envío. Probá de nuevo en un rato.";
        if (!(e instanceof ErrorHttp)) req.log.warn({ err: e, numero }, "no se pudo preparar el envío");
        resultados.push({ numero, ok: false, mensaje: mensaje.slice(0, 300) });
      } finally {
        await deps.redis.del(candado).catch(() => 0);
      }
    }
    await auditar(pool, a, "preparar_envios", "envio", null, resultados.map((r) => ({ numero: r.numero, ok: r.ok, seguimiento: r.seguimiento })), ip(req));
    return { resultados };
  });

  /*
   * El worker, cuando el pedido queda pagado. Lo que no corresponde (apagado,
   * ya preparado, otro transporte) contesta 200 y no se reintenta; si el
   * transporte falla, 503 y el worker reintenta con espera. En los dos casos el
   * pedido sigue en «Para preparar» para hacerlo a mano.
   */
  api.post<{ Params: { numero: string } }>("/v1/interno/envios/:numero/preparar", async (req) => {
    // Sin la credencial, 404 siempre (también con un número mal formado): no se deja ver que la ruta existe.
    if (!esInterno(req, deps.env.INTERNO_TOKEN) || !NUMERO.safeParse(req.params.numero).success) throw new ErrorHttp(404, "no_encontrado", "No existe.");
    if (!(await leerAjuste(pool, "prepararEnviosSolos", true))) return { preparado: false, motivo: "apagado" };
    const { numero } = req.params;
    const p = (await pool.query<{ transporte: string | null; tuvo: boolean }>(
      "SELECT transporte, EXISTS (SELECT 1 FROM tienda.envios e WHERE e.pedido_id = p.id) AS tuvo FROM tienda.pedidos p WHERE numero = $1", [numero])).rows[0];
    if (!p?.transporte || !SE_PREPARAN_SOLOS.has(p.transporte)) return { preparado: false, motivo: "no_corresponde" };
    // Ya tuvo un envío (preparado a mano, o descartado por una persona): un reintento atrasado no lo rehace.
    if (p.tuvo) return { preparado: false, motivo: "ya_tuvo_envio" };
    const candado = `isu:preparar:${numero}`;
    if (await deps.redis.set(candado, "1", "EX", 120, "NX").catch(() => "OK") !== "OK") throw new ErrorHttp(503, "ocupado", "Ya se está preparando.");
    try {
      return { preparado: true, ...await preparar(numero, await deps.cotizador.config(), "automático") };
    } catch (e) {
      if (e instanceof ErrorHttp && ["ya_preparado", "no_pagado"].includes(e.codigo)) return { preparado: false, motivo: e.codigo };
      const nombre = e instanceof ErrorTransporte ? NOMBRE_TRANSPORTE[e.transporte as TransporteTienda] ?? e.transporte : "";
      /*
       * Se reintenta sólo si el transporte contestó que no (5xx o 429): ahí no creó
       * nada. Sin respuesta (tiempo agotado, red) pudo haberlo creado y cobrado, y
       * reintentar compraría otro: queda para que una persona mire su portal.
       */
      const reintentar = e instanceof ErrorTransporte && e.reintentable && e.status !== null;
      const detalle = e instanceof ErrorHttp ? `No se pudo preparar solo el envío: ${e.message}`
        : reintentar ? `${nombre} no respondió bien (HTTP ${(e as ErrorTransporte).status}): se reintenta en unos minutos.`
        : e instanceof ErrorTransporte && e.status !== null ? `No se pudo preparar solo el envío: ${e.message}`
        : `No se pudo confirmar si ${nombre || "el transporte"} creó el envío: revisá su portal antes de prepararlo a mano (para no pagarlo dos veces).`;
      if (!(e instanceof ErrorHttp)) req.log.warn({ err: e, numero }, "no se pudo preparar solo el envío");
      // En la ficha, una vez por motivo (los reintentos no lo repiten).
      await pool.query(
        `INSERT INTO tienda.pedido_eventos (pedido_id, estado, detalle, actor)
         SELECT p.id, p.estado, $2::text, 'automático' FROM tienda.pedidos p
          WHERE p.numero = $1 AND NOT EXISTS (SELECT 1 FROM tienda.pedido_eventos x WHERE x.pedido_id = p.id AND x.detalle = $2::text)`,
        [numero, detalle.slice(0, 300)]);
      if (reintentar) throw new ErrorHttp(503, "transporte", "El transporte no respondió.");
      return { preparado: false, motivo: e instanceof ErrorHttp ? e.codigo : "revisar" };
    } finally {
      await deps.redis.del(candado).catch(() => 0);
    }
  });

  async function preparar(numero: string, cfg: Awaited<ReturnType<CotizadorEnvios["config"]>>, quien: string) {
    const { rows } = await pool.query<FilaPreparar>(
      `SELECT p.*, (SELECT COALESCE(sum(cantidad), 0)::int FROM tienda.pedido_items i WHERE i.pedido_id = p.id) AS prendas
         FROM tienda.pedidos p WHERE p.numero = $1`, [numero]);
    const p = rows[0];
    if (!p) throw new ErrorHttp(404, "no_encontrado", "No existe ese pedido.");
    if (p.estado !== "pagado") throw new ErrorHttp(409, "no_pagado", "Sólo se preparan pedidos pagados que no salieron.");
    if (!p.transporte || p.transporte === "estandar" || p.transporte === "moto") throw new ErrorHttp(409, "sin_transporte", "Este pedido va con envío estándar o en moto: se marca a mano.");
    const vigente = await pool.query("SELECT 1 FROM tienda.envios WHERE pedido_id = $1 AND activo", [p.id]);
    if (vigente.rowCount) throw new ErrorHttp(409, "ya_preparado", "Ya tiene un envío. Si hay que rehacerlo, descartalo primero.");

    const t = p.transporte;
    // El paquete con que se cotizó; uno de antes de guardarlo se arma ahora con sus prendas (todo en una bolsa).
    const paquete = p.paquete_envio ?? deps.cotizador.paqueteDe((await pool.query<PrendaDelPaquete>(
      `SELECT i.cantidad, pr.peso_gramos, pr.alto_cm, pr.ancho_cm, pr.largo_cm
         FROM tienda.pedido_items i LEFT JOIN tienda.productos pr ON pr.id = i.producto_id WHERE i.pedido_id = $1`, [p.id])).rows, p.subtotal - p.descuento, cfg);
    // El id del envío antes de crearlo: es la referencia única de este intento en el transporte (MiCorreo no acepta dos veces la misma).
    const id = (await pool.query<{ id: string }>("SELECT nextval(pg_get_serial_sequence('tienda.envios', 'id'))::text AS id")).rows[0]!.id;
    let seguimiento: string | null, externoId: string | null, etiqueta: Buffer | null;

    if (t === "mercado_envios") {
      // Lo creó Mercado Pago con el pago; si el worker no lo trajo todavía, se busca ahora.
      const me = deps.transportes.mercadoEnvios;
      if (!me) throw new ErrorHttp(409, "sin_transporte", "Mercado Envíos no está configurado.");
      const pago = await pool.query<{ externo: string }>("SELECT externo FROM tienda.pagos WHERE pedido_id = $1 AND proveedor = 'mercadopago' AND estado = 'aprobado' ORDER BY id DESC LIMIT 1", [p.id]);
      const envio = pago.rows[0] ? await me.envioDePago(pago.rows[0].externo) : null;
      if (!envio) throw new ErrorHttp(409, "me_sin_envio", "Mercado Pago todavía no generó el envío de este pedido. Probá en unos minutos.");
      seguimiento = envio.id; externoId = envio.id;
      etiqueta = await me.etiqueta({ seguimiento, externoId }).catch(() => null);
      if (envio.costo !== null) await pool.query("UPDATE tienda.pedidos SET envio_mercado_pago = $2 WHERE id = $1", [p.id, envio.costo]);
    } else {
      const ad = deps.transportes.adaptadores[t];
      if (!ad) throw new ErrorHttp(409, "sin_transporte", `${NOMBRE_TRANSPORTE[t]} no está configurado (faltan las credenciales).`);
      if (p.servicio_envio !== "sucursal" && !p.direccion) throw new ErrorHttp(409, "sin_direccion", "El pedido no tiene dirección.");
      const d = p.direccion;
      const cp = d ? CP.safeParse(d.cp) : null;
      const creado = await ad.crearEnvio({
        pedido: p.numero,
        referencia: id,
        servicio: p.servicio_envio,
        destinatario: { nombre: p.nombre, apellido: p.apellido, email: p.email, telefono: p.telefono, dni: p.dni },
        direccion: d ? { calle: d.calle, numero: d.numero, piso: d.piso || null, cp: cp?.success ? cp.data : d.cp, localidad: d.localidad, provincia: d.provincia, indicaciones: d.indicaciones || null } : null,
        sucursal: p.sucursal_envio?.id ?? null,
        paquete,
        origen: { ...cfg.origen, piso: cfg.origen.piso || null },
      });
      seguimiento = creado.seguimiento; externoId = creado.externoId;
      etiqueta = creado.etiqueta ?? (seguimiento ? await ad.etiqueta({ seguimiento, externoId }).catch(() => null) : null);
    }

    /*
     * El envío ya está creado (y cobrado) en el transporte: desde acá nada tira,
     * o se volvería a crear otro. Una etiqueta que no es PDF, o que no se pudo
     * guardar a tiempo, queda sin guardar: «Imprimir etiquetas» la vuelve a pedir.
     */
    let clave: string | null = null;
    if (etiqueta && deps.etiquetas && etiqueta.subarray(0, 5).toString("latin1") === "%PDF-") {
      const c = `e/${p.id}/${randomBytes(12).toString("hex")}.pdf`;
      let tope: NodeJS.Timeout | undefined;
      const guardada = await Promise.race([
        deps.etiquetas.guardar(c, etiqueta, "application/pdf").then(() => true),
        new Promise<false>((r) => { tope = setTimeout(() => r(false), 20_000); }),
      ]).catch(() => false).finally(() => clearTimeout(tope));
      if (guardada) clave = c;
    }
    // El mismo número otra vez (Mercado Envíos después de descartar): se reactiva. De OTRO pedido: error.
    const ins = await pool.query(
      `INSERT INTO tienda.envios (id, pedido_id, transporte, servicio, seguimiento, externo_id, etiqueta_clave, creado_por, proximo_chequeo)
       VALUES ($8, $1, $2, $3, $4, $5, $6, $7, now() + interval '30 minutes')
       ON CONFLICT (transporte, seguimiento) DO UPDATE
         SET activo = true, estado = 'creado', etiqueta_clave = COALESCE(EXCLUDED.etiqueta_clave, tienda.envios.etiqueta_clave), actualizado_en = now()
       WHERE tienda.envios.pedido_id = EXCLUDED.pedido_id`,
      [p.id, t, p.servicio_envio, seguimiento, externoId, clave, quien, id]);
    if (!ins.rowCount) throw new ErrorHttp(409, "seguimiento_repetido", `El transporte devolvió un número (${seguimiento}) que ya es de otro pedido. Revisalo en su portal.`);
    const portal = deps.transportes.adaptadores[t as Exclude<TransporteTienda, "mercado_envios">]?.portalEtiquetas ?? null;
    await pool.query("INSERT INTO tienda.pedido_eventos (pedido_id, estado, detalle, actor) VALUES ($1, 'pagado', $2, $3)",
      [p.id, seguimiento ? `Envío preparado: ${NOMBRE_TRANSPORTE[t]} ${seguimiento}` : `Envío cargado en MiCorreo: falta pagar e imprimir el rótulo y cargar su número`, quien]);
    // Stocker: el número de seguimiento sale en Envíos del día (con reintentos). Sin número (MiCorreo), cuando se cargue.
    if (seguimiento) await deps.colas.stocker("envio", { numero: p.numero, tipo: t, seguimiento }, `envio-${p.numero}-${seguimiento}`);
    return { seguimiento, etiqueta: clave !== null, portal: seguimiento ? null : portal };
  }

  /*
   * Correo Argentino (MiCorreo): el número sale en el rótulo, que se paga e
   * imprime en MiCorreo. Se carga acá (a mano o con el lector de códigos) y
   * desde ahí el envío se sigue solo y Stocker lo muestra en Envíos del día.
   * Antes de despachar se puede corregir (un número mal escrito).
   */
  api.post("/v1/admin/envios/:numero/seguimiento", {
    schema: {
      params: z.object({ numero: NUMERO }),
      body: z.object({ seguimiento: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{8,40}$/, "El número del rótulo: de 8 a 40 letras y números, sin espacios.") }).strict(),
    },
  }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const tn = req.body.seguimiento;
    const { rows } = await pool.query<{ id: number; pedido_id: number; transporte: string; seguimiento: string | null; externo_id: string | null; estado: string; despachado_en: Date | null }>(
      `SELECT e.id, e.pedido_id, e.transporte, e.seguimiento, e.externo_id, e.estado, e.despachado_en
         FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 AND e.activo`, [req.params.numero]);
    const e = rows[0];
    if (!e) throw new ErrorHttp(404, "sin_envio", "Este pedido no tiene un envío preparado.");
    if (e.transporte !== "correo_argentino") throw new ErrorHttp(409, "no_corresponde", "El número se carga a mano sólo en los envíos de Correo Argentino (MiCorreo).");
    if (["entregado", "devuelto", "cancelado"].includes(e.estado)) throw new ErrorHttp(409, "cerrado", "Este envío ya terminó: no se le puede cambiar el número.");
    if (e.seguimiento && e.despachado_en) throw new ErrorHttp(409, "ya_salio", "El envío ya salió con su número. Si está mal, avisá a Correo y descartá el envío.");
    if (e.seguimiento === tn) return { ok: true, seguimiento: tn, aviso: null };
    try {
      await pool.query(
        "UPDATE tienda.envios SET seguimiento = $2, errores_seguidos = 0, ultimo_error = NULL, proximo_chequeo = now(), actualizado_en = now() WHERE id = $1", [e.id, tn]);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") throw new ErrorHttp(409, "seguimiento_repetido", `El número ${tn} ya es de otro pedido. Revisá el rótulo.`);
      throw err;
    }
    await pool.query("INSERT INTO tienda.pedido_eventos (pedido_id, estado, detalle, actor) VALUES ($1, 'pagado', $2, $3)",
      [e.pedido_id, `Número de seguimiento de Correo Argentino: ${tn}${e.seguimiento ? ` (antes ${e.seguimiento})` : ""}`, a.email]);
    await deps.colas.stocker("envio", { numero: req.params.numero, tipo: "correo_argentino", seguimiento: tn }, `envio-${req.params.numero}-${tn}`);
    await auditar(pool, a, "cargar_seguimiento", "envio", e.id, { numero: req.params.numero, seguimiento: tn, antes: e.seguimiento }, ip(req));
    // Se le pregunta ya a MiCorreo si lo conoce, sin frenar si tarda: es para avisar un número mal escrito.
    let aviso: string | null = null;
    const ca = deps.transportes.adaptadores.correo_argentino;
    if (ca) {
      aviso = await Promise.race([
        ca.seguimiento({ seguimiento: tn, externoId: e.externo_id }).then(() => null,
          (x) => (x instanceof ErrorTransporte && x.status === 404 ? "Se guardó, pero MiCorreo todavía no encuentra ese número: revisá que esté bien escrito." : null)),
        new Promise<null>((r) => setTimeout(() => r(null), 5000).unref()),
      ]);
    }
    return { ok: true, seguimiento: tn, aviso };
  });

  // Todas las etiquetas elegidas en un solo PDF, para imprimir de una vez.
  api.get("/v1/admin/envios/etiquetas", {
    schema: { querystring: z.object({ numeros: z.string().transform((s) => s.split(",")).pipe(Numeros) }).strict() },
  }, async (req, reply) => {
    const a = await exigir(pool, req, "operador");
    if (!deps.etiquetas) throw new ErrorHttp(503, "sin_almacen", "No hay dónde guardar etiquetas (configurá R2 o COMPROBANTES_DIR).");
    const { rows } = await pool.query<{ id: number; pedido_id: number; numero: string; transporte: string; seguimiento: string | null; externo_id: string | null; etiqueta_clave: string | null }>(
      `SELECT e.id, e.pedido_id, p.numero, e.transporte, e.seguimiento, e.externo_id, e.etiqueta_clave FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id
        WHERE p.numero = ANY($1::text[]) AND e.activo ORDER BY array_position($1::text[], p.numero::text)`, [req.query.numeros]);
    const salida = await PDFDocument.create();
    const sinEtiqueta: string[] = [];
    for (const r of rows) {
      // La que no se bajó al preparar (Mercado Envíos, o el transporte tardó): se pide ahora y se guarda.
      if (!r.etiqueta_clave) {
        const ad = r.transporte === "mercado_envios" ? deps.transportes.mercadoEnvios : deps.transportes.adaptadores[r.transporte as TransporteTienda];
        const pdf = r.seguimiento ? await ad?.etiqueta({ seguimiento: r.seguimiento, externoId: r.externo_id }).catch(() => null) : null;
        if (!pdf || pdf.subarray(0, 5).toString("latin1") !== "%PDF-") { sinEtiqueta.push(r.numero); continue; }
        r.etiqueta_clave = `e/${r.pedido_id}/${randomBytes(12).toString("hex")}.pdf`;
        await deps.etiquetas.guardar(r.etiqueta_clave, pdf, "application/pdf");
        await pool.query("UPDATE tienda.envios SET etiqueta_clave = $2 WHERE id = $1", [r.id, r.etiqueta_clave]);
      }
      const datos = await deps.etiquetas.leer(r.etiqueta_clave);
      if (!datos) continue;
      try {
        const doc = await PDFDocument.load(datos, { updateMetadata: false });
        for (const pag of await salida.copyPages(doc, doc.getPageIndices())) salida.addPage(pag);
      } catch (e) {
        req.log.warn({ err: e, numero: r.numero }, "etiqueta ilegible");
      }
    }
    if (!salida.getPageCount()) {
      throw new ErrorHttp(404, "sin_etiquetas", "Ninguno de esos pedidos tiene etiqueta para imprimir (los rótulos de Correo Argentino se pagan e imprimen en MiCorreo).");
    }
    if (sinEtiqueta.length) reply.header("x-isu-sin-etiqueta", sinEtiqueta.join(","));
    await auditar(pool, a, "imprimir_etiquetas", "envio", null, rows.map((r) => r.numero), ip(req));
    reply.header("content-type", "application/pdf");
    reply.header("content-disposition", `attachment; filename="etiquetas-${new Date().toISOString().slice(0, 10)}.pdf"`);
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(await salida.save()));
  });

  // Rótulo propio 100x150 mm para pegar en la bolsa: funciona con cualquier pedido, tenga o no
  // etiqueta del transporte (moto, estándar, retiro incluidos). Se abre e imprime; no reemplaza al
  // rótulo oficial del transporte, es un respaldo para identificar el paquete.
  api.get("/v1/admin/pedidos/:numero/rotulo", { schema: { params: z.object({ numero: NUMERO }) } }, async (req, reply) => {
    const a = await exigir(pool, req);
    const { rows } = await pool.query<{
      numero: string; nombre: string; apellido: string; telefono: string; entrega: string;
      direccion: { calle: string; numero: string; piso?: string; cp: string; localidad: string; provincia: string; indicaciones?: string } | null;
      local_retiro: string | null; transporte: string | null; servicio: string | null;
      sucursal: { nombre?: string; direccion?: string } | null; bolsa: string | null; prendas: number; seguimiento: string | null;
      pesoG: string | null; alto: string | null; ancho: string | null; largo: string | null; valor: string | null; fecha: string;
    }>(
      `SELECT p.numero, p.nombre, p.apellido, p.telefono, p.entrega, p.direccion, p.local_retiro,
              p.transporte, p.servicio_envio AS servicio, p.sucursal_envio AS sucursal,
              p.paquete_envio->>'bolsa' AS bolsa,
              (p.paquete_envio->>'pesoGramos')::numeric AS "pesoG", (p.paquete_envio->>'altoCm')::numeric AS alto,
              (p.paquete_envio->>'anchoCm')::numeric AS ancho, (p.paquete_envio->>'largoCm')::numeric AS largo,
              (p.paquete_envio->>'valorDeclarado')::numeric AS valor,
              to_char(COALESCE(e.despachado_en, p.pagado_en, now()) AT TIME ZONE 'America/Argentina/Buenos_Aires', 'DD/MM/YYYY') AS fecha,
              (SELECT COALESCE(sum(cantidad), 0)::int FROM tienda.pedido_items i WHERE i.pedido_id = p.id) AS prendas,
              e.seguimiento
         FROM tienda.pedidos p LEFT JOIN tienda.envios e ON e.pedido_id = p.id AND e.activo
        WHERE p.numero = $1`, [req.params.numero]);
    const p = rows[0];
    if (!p) throw new ErrorHttp(404, "no_existe", "No existe ese pedido.");

    const pdf = await PDFDocument.create();
    const pagina = pdf.addPage([283.46, 425.2]); // 100x150 mm (1 mm = 2.8346 pt)
    const normal = await pdf.embedFont(StandardFonts.Helvetica);
    const negrita = await pdf.embedFont(StandardFonts.HelveticaBold);
    const M = 18, ANCHO = 283.46 - M * 2;
    let y = 425.2 - M;
    const linea = (txt: string, size: number, font: PDFFont = normal) => {
      for (const l of envolver(txt, font, size, ANCHO)) { y -= size * 1.25; pagina.drawText(l, { x: M, y, size, font }); }
    };
    // Cabecera de marca: isotipo + wordmark Isuwaya + dirección, con una línea divisoria.
    const MARCA = rgb(0.16, 0.36, 0.52);
    const logo = await pdf.embedPng(Buffer.from(LOGO_ISUWAYA_PNG_BASE64, "base64"));
    const LOGO = 30;
    pagina.drawImage(logo, { x: M, y: 425.2 - M - LOGO, width: LOGO, height: LOGO });
    pagina.drawText("Isuwaya", { x: M + LOGO + 8, y: 425.2 - M - LOGO + 9, size: 19, font: negrita, color: MARCA });
    y = 425.2 - M - LOGO - 2;
    linea("Bacacay 3231, Flores, CABA", 8);
    y -= 5;
    pagina.drawLine({ start: { x: M, y }, end: { x: M + ANCHO, y }, thickness: 1, color: MARCA });
    y -= 6;
    linea(p.numero, 26, negrita);
    const transp = p.entrega === "retiro" ? "RETIRA EN EL LOCAL"
      : p.transporte === "moto" ? "MOTO" : p.transporte === "estandar" ? "ENVÍO ESTÁNDAR"
      : (NOMBRE_TRANSPORTE[p.transporte as TransporteTienda] ?? p.transporte ?? "").toUpperCase();
    if (transp) linea(transp, 12, negrita);
    if (p.seguimiento) linea(`Seguimiento: ${p.seguimiento}`, 9);
    const paq: string[] = [];
    if (Number(p.pesoG) > 0) paq.push(`Peso ${(Number(p.pesoG) / 1000).toFixed(2)} kg`);
    if (Number(p.alto) > 0 && Number(p.ancho) > 0 && Number(p.largo) > 0) paq.push(`${Math.ceil(Number(p.alto))}×${Math.ceil(Number(p.ancho))}×${Math.ceil(Number(p.largo))} cm`);
    if (paq.length) linea(paq.join(" · "), 9);
    const paq2 = [`Fecha ${p.fecha}`, "Bulto 1 de 1"];
    if (Number(p.valor) > 0) paq2.unshift(`Valor declarado $${Math.round(Number(p.valor) / 100).toLocaleString("es-AR")}`);
    linea(paq2.join(" · "), 9);
    y -= 12;
    linea("PARA:", 9);
    linea(`${p.nombre} ${p.apellido}`.trim(), 18, negrita);
    if (p.telefono) linea(`Tel: ${p.telefono}`, 10);
    if (p.entrega === "retiro") linea(`Retira en: ${p.local_retiro ?? "el local"}`, 12);
    else if (p.servicio === "sucursal" && p.sucursal) linea(`Sucursal: ${[p.sucursal.nombre, p.sucursal.direccion].filter(Boolean).join(" · ")}`, 12);
    else if (p.direccion) {
      const d = p.direccion;
      linea(`${d.calle} ${d.numero}${d.piso ? ` ${d.piso}` : ""}`, 13);
      linea(`${d.localidad} (${d.cp}) · ${d.provincia}`, 12);
      if (d.indicaciones) linea(d.indicaciones, 10);
    }
    y -= 12;
    linea(`${p.prendas} ${p.prendas === 1 ? "prenda" : "prendas"}${p.bolsa ? ` · bolsa ${p.bolsa}` : ""}`, 12, negrita);

    // Código de barras del número de pedido, fijo al pie para escanear al despachar.
    dibujarCode39(pagina, p.numero, normal, M, M + 13, ANCHO, 34);

    await auditar(pool, a, "imprimir_rotulo", "pedido", null, { numero: p.numero }, ip(req));
    reply.header("content-type", "application/pdf");
    reply.header("content-disposition", `inline; filename="rotulo-${p.numero}.pdf"`);
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(await pdf.save()));
  });

  // Descartar la etiqueta (dirección mal cargada, paquete distinto): el pedido vuelve a "Para preparar".
  api.post("/v1/admin/envios/:numero/descartar", {
    schema: { params: z.object({ numero: NUMERO }), body: z.object({ motivo: z.string().trim().min(3).max(300) }).strict() },
  }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ id: number; pedido_id: number; transporte: string; seguimiento: string | null }>(
      `UPDATE tienda.envios e SET activo = false, estado = 'cancelado', actualizado_en = now()
         FROM tienda.pedidos p
        WHERE p.id = e.pedido_id AND p.numero = $1 AND e.activo AND e.despachado_en IS NULL
        RETURNING e.id, e.pedido_id, e.transporte, e.seguimiento`, [req.params.numero]);
    const e = rows[0];
    if (!e) throw new ErrorHttp(409, "no_descartable", "No hay una etiqueta sin despachar para descartar (si ya salió, se sigue desde En camino).");
    await pool.query("INSERT INTO tienda.pedido_eventos (pedido_id, estado, detalle, actor) VALUES ($1, 'pagado', $2, $3)",
      [e.pedido_id, `Etiqueta descartada (${e.seguimiento ?? "sin número"}): ${req.body.motivo}`, a.email]);
    await auditar(pool, a, "descartar_envio", "envio", e.id, { numero: req.params.numero, seguimiento: e.seguimiento, motivo: req.body.motivo }, ip(req));
    return { ok: true, aviso: e.transporte === "mercado_envios" ? null : e.transporte === "correo_argentino" ? "Borralo también de MiCorreo (envíos importados) para que no se pague dos veces." : `Si el envío llegó a cargarse en ${NOMBRE_TRANSPORTE[e.transporte as TransporteTienda]}, anulalo también en su portal.` };
  });

  // Preguntarle ya al transporte cómo viene (sin esperar la vuelta del worker).
  api.post("/v1/admin/envios/:numero/actualizar", { schema: { params: z.object({ numero: NUMERO }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ id: number }>(
      "SELECT e.id FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 AND e.activo", [req.params.numero]);
    if (!rows[0]) throw new ErrorHttp(404, "sin_envio", "Este pedido no tiene envío.");
    await pool.query("UPDATE tienda.envios SET proximo_chequeo = now(), errores_seguidos = 0 WHERE id = $1", [rows[0].id]);
    await deps.colas.envios("seguir", { envioId: rows[0].id }, `seguir-${rows[0].id}-${Math.floor(Date.now() / 60_000)}`);
    await auditar(pool, a, "actualizar_envio", "envio", rows[0].id, null, ip(req));
    return { ok: true };
  });

  // Marcar entregado a mano (Correo: la entrega sólo se ve en el portal público, no por API).
  api.post("/v1/admin/envios/:numero/entregado", { schema: { params: z.object({ numero: NUMERO }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ id: number; estado: string }>(
      "SELECT e.id, e.estado FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 AND e.activo", [req.params.numero]);
    const e = rows[0];
    if (!e) throw new ErrorHttp(404, "sin_envio", "Este pedido no tiene envío.");
    if (["entregado", "devuelto", "cancelado"].includes(e.estado)) throw new ErrorHttp(409, "cerrado", "Este envío ya terminó.");
    await deps.colas.envios("entregado", { numero: req.params.numero, quien: a.email }, `entregado-${req.params.numero}-${Math.floor(Date.now() / 60_000)}`);
    await auditar(pool, a, "marcar_entregado", "envio", e.id, { numero: req.params.numero }, ip(req));
    return { ok: true };
  });

  // Mandarle al cliente, ya, el WhatsApp que corresponde al estado del pedido (botón de la ficha).
  api.post("/v1/admin/envios/:numero/whatsapp", { schema: { params: z.object({ numero: NUMERO }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ estado: string; entrega: string; avisos_whatsapp: boolean; telefono: string; envio: string | null }>(
      `SELECT p.estado, p.entrega, p.avisos_whatsapp, p.telefono, e.estado AS envio
         FROM tienda.pedidos p LEFT JOIN tienda.envios e ON e.pedido_id = p.id AND e.activo WHERE p.numero = $1`, [req.params.numero]);
    const p = rows[0];
    if (!p) throw new ErrorHttp(404, "no_existe", "No existe ese pedido.");
    if (!p.avisos_whatsapp) throw new ErrorHttp(409, "sin_permiso", "El cliente no pidió avisos por WhatsApp en la compra.");
    if (!telefonoWhatsapp(p.telefono)) throw new ErrorHttp(409, "telefono", "El teléfono del pedido no es un celular argentino.");
    const tipo = tipoAviso(p.estado, p.entrega, p.envio);
    if (!tipo) throw new ErrorHttp(409, "sin_aviso", "En este estado del pedido no hay un aviso para mandar.");
    await deps.colas.envios("avisar", { numero: req.params.numero, tipo, quien: a.email }, `wa-${req.params.numero}-${Math.floor(Date.now() / 60_000)}`);
    await auditar(pool, a, "whatsapp_a_mano", "pedido", null, { numero: req.params.numero, tipo }, ip(req));
    return { ok: true, tipo };
  });

  // Detalle del envío de un pedido (para la ficha del pedido).
  api.get("/v1/admin/envios/:numero", { schema: { params: z.object({ numero: NUMERO }) } }, async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query(
      `SELECT e.id, e.transporte, e.servicio, e.seguimiento, e.estado, e.activo, e.etiqueta_clave IS NOT NULL AS "tieneEtiqueta", e.externo_id AS "externoId",
              e.despachado_en AS "despachadoEn", e.entregado_en AS "entregadoEn", e.ultimo_error AS "ultimoError", e.creado_por AS "creadoPor", e.creado_en AS "creadoEn"
         FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 ORDER BY e.activo DESC, e.id DESC LIMIT 10`, [req.params.numero]);
    const vigente = rows.find((r) => r.activo);
    const eventos = vigente
      ? (await pool.query("SELECT fecha, estado, descripcion, ubicacion FROM tienda.envio_eventos WHERE envio_id = $1 ORDER BY fecha DESC, id DESC LIMIT 100", [vigente.id])).rows
      : [];
    const avisos = (await pool.query(
      "SELECT a.tipo, a.canal, a.creado_en AS \"creadoEn\" FROM tienda.avisos a JOIN tienda.pedidos p ON p.id = a.pedido_id WHERE p.numero = $1 ORDER BY a.id", [req.params.numero])).rows;
    const paquete = (await pool.query("SELECT paquete_envio AS p FROM tienda.pedidos WHERE numero = $1", [req.params.numero])).rows[0]?.p ?? null;
    return {
      envios: rows.map((r) => ({ ...r, urlSeguimiento: urlDe(r.transporte, r.seguimiento), portal: deps.transportes.adaptadores[r.transporte as TransporteTienda]?.portalEtiquetas ?? null })),
      eventos, avisos, paquete,
    };
  });
}

/** El aviso que corresponde a cómo está el pedido (el botón «Mandar por WhatsApp»). */
export function tipoAviso(estado: string, entrega: string, envio: string | null) {
  if (entrega !== "envio") return null;
  if (estado === "pagado") return "pago_recibido";
  if (estado === "entregado") return "entregado";
  if (estado !== "enviado") return null;
  return envio === "en_sucursal" ? "en_sucursal" : envio === "en_reparto" ? "llega_hoy" : envio === "no_entregado" ? "no_entregado" : "en_camino";
}
