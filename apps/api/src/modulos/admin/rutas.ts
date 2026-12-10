import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type pg from "pg";
import type { Redis } from "ioredis";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { hash } from "@node-rs/argon2";
import { claveNueva, procesarFoto, FotoInvalida, type Almacen } from "@isu/almacen";
import { ConfigPublica, ESTADOS_PENDIENTES, HORAS_MAXIMAS_PAGO, Local, MEDIOS_PAGO, MedioPago, parteDe, slug as esquemaSlug } from "@isu/shared";
import type { Entorno } from "../../entorno.js";
import type { CacheCorta } from "../../lib/cache.js";
import type { Colas } from "../../lib/colas.js";
import { ErrorHttp } from "../../lib/errores.js";
import { ipDe } from "../../lib/cliente.js";
import { iguales } from "../../lib/cripto.js";
import { leerTiendaCerrada } from "../../lib/tienda.js";
import { conRebaja, descuentoMaximo } from "../../lib/descuentos.js";
import { NO_TERMINADO_DE_P } from "../productos/consultas.js";
import { topeDelEvento } from "./eventos.js";
import { leerAjustes } from "../pedidos/cotizar.js";
import type { ServicioPedidos } from "../pedidos/servicio.js";
import { ARGON_ADMIN } from "./ingreso.js";
import { rutasGuiasAdmin } from "./talles.js";
import { auditar, exigir, registrarAcceso, type Admin } from "./sesion.js";
import { clienteIa, COLUMNAS_SEO, FALTANTES_SQL, generarUno, type ProductoSeo } from "./seo-ia.js";
import { AjusteChatbot, AjusteDirecciones, AjusteChatbotIa, AjusteTransportes, EnvioMoto, EnviosEnElDia, OrigenEnvios, PaqueteEnvios } from "@isu/shared";

/*
 * Backoffice. Todo exige sesión con doble factor y un rol:
 *   lectura   GET
 *   operador  pedidos, pagos, productos, fotos, categorías, descuentos, clientes
 *   dueno     ajustes, usuarios, auditoría
 * Cada cambio queda auditado (quién, qué, cuándo, desde qué IP).
 * Lo que cambia la vidriera tira la caché de la API y regenera las páginas.
 */
export interface DepsAdmin {
  pool: pg.Pool; redis: Redis; env: Entorno; colas: Colas; cache: CacheCorta; servicio: ServicioPedidos;
  fotos: Almacen | null; comprobantes: Almacen | null; canalInvalidar: string;
  /** Videos de producto: el mismo lugar público que las fotos (FOTOS_DIR o R2). */
  videos?: Almacen | null;
}

/** null si es un MP4 que los navegadores reproducen; si no, por qué no se acepta. */
export function videoInvalido(b: Buffer): string | null {
  if (b.length < 12 || b.toString("latin1", 4, 8) !== "ftyp") return "Subí un video MP4.";
  if (b.toString("latin1", 8, 12) === "qt  ") return "Es un video .mov (QuickTime): exportalo como MP4 (H.264).";
  if (!b.includes("avc1") && (b.includes("hvc1") || b.includes("hev1"))) return "El video está en HEVC (H.265), que muchos navegadores no reproducen: exportalo en H.264.";
  return null;
}
const MAX_VIDEO = 50 * 1024 * 1024;

const Id = z.coerce.number().int().positive().max(2_147_483_647);
const NUMERO = z.string().regex(/^ISU-\d{4,10}$/);
const Pagina = z.coerce.number().int().min(1).max(10_000).default(1);
const POR_PAGINA = 50;
const ESTADOS_ENTREGA = ["listo_para_retirar", "retirado", "enviado", "entregado"] as const;

// Etapas que agrupan varios estados en el filtro de pedidos.
const ETAPAS: Record<string, string[]> = {
  cobrados: ["pagado", "pagado_tarde", "listo_para_retirar"],
  enviados: ["enviado"],
  recibidos: ["entregado", "retirado"],
};

export async function rutasAdmin(app: FastifyInstance, deps: DepsAdmin) {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const { pool } = deps;
  const ip = (req: FastifyRequest) => ipDe(req, deps.env.INTERNO_TOKEN);
  app.addHook("onSend", async (req, reply) => { if (req.url.startsWith("/v1/admin")) reply.header("cache-control", "no-store"); });

  /** La vidriera cambió: caché de esta réplica, de las demás, y las páginas de la tienda. */
  async function invalidar(slugs: string[]) {
    deps.cache.limpiar();
    await deps.redis.publish(deps.canalInvalidar, JSON.stringify({ etiquetas: ["catalogo"] })).catch(() => 0);
    await deps.colas.stocker("invalidar", { slugs: slugs.slice(0, 500) });
    // Cambiaron colores, nombre, guía o fotos: la guía de talles y la tarjeta de colores se dibujan de nuevo (si cambiaron los datos).
    await deps.colas.fotosAuto(slugs);
  }
  const slugsDe = async (ids: number[]) => (await pool.query<{ slug: string }>("SELECT slug FROM tienda.productos WHERE id = ANY($1::int[])", [ids])).rows.map((r) => r.slug);

  // ── Panel ────────────────────────────────────────────────────────
  api.get("/v1/admin/resumen", async (req) => {
    await exigir(pool, req);
    const [ped, rev, cat, sinc] = await Promise.all([
      pool.query<{ hoy: number; ventas_hoy: number; ventas_mes: number }>(
        `SELECT count(*) FILTER (WHERE creado_en::date = (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date)::int AS hoy,
                COALESCE(sum(total) FILTER (WHERE estado IN ('pagado','enviado','entregado','listo_para_retirar','retirado') AND pagado_en > date_trunc('day', now() AT TIME ZONE 'America/Argentina/Buenos_Aires') AT TIME ZONE 'America/Argentina/Buenos_Aires'), 0)::bigint AS ventas_hoy,
                COALESCE(sum(total) FILTER (WHERE estado IN ('pagado','enviado','entregado','listo_para_retirar','retirado') AND pagado_en > date_trunc('month', now())), 0)::bigint AS ventas_mes
           FROM tienda.pedidos`),
      pool.query<{ estado: string; n: number }>(
        `SELECT estado, count(*)::int AS n FROM tienda.pedidos
          WHERE estado IN ('esperando_pago','esperando_transferencia','transferencia_informada','a_pagar_en_local','pagado','pagado_tarde','listo_para_retirar','contracargo') GROUP BY estado`),
      pool.query<{ publicados: number; sin_fotos: number; agotados: number; sin_medidas: number }>(
        `SELECT count(*) FILTER (WHERE p.visible AND p.en_stocker)::int AS publicados,
                -- Etapa 15: sin peso o medidas se cotizan con la prenda por defecto de Ajustes.
                count(*) FILTER (WHERE p.visible AND p.en_stocker AND p.eliminado_en IS NULL AND (p.peso_gramos IS NULL OR p.alto_cm IS NULL OR p.ancho_cm IS NULL OR p.largo_cm IS NULL))::int AS sin_medidas,
                count(*) FILTER (WHERE p.visible AND p.en_stocker AND NOT EXISTS (SELECT 1 FROM tienda.fotos f WHERE f.producto_id = p.id))::int AS sin_fotos,
                count(*) FILTER (WHERE p.visible AND p.en_stocker AND NOT EXISTS (SELECT 1 FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo AND v.stock > 0))::int AS agotados
           FROM tienda.productos p`),
      pool.query<{ tipo: string; inicio: Date; fin: Date | null; error: string | null; cambios: number | null }>(
        "SELECT DISTINCT ON (tipo) tipo, inicio, fin, error, cambios FROM tienda.sincronizaciones ORDER BY tipo, inicio DESC"),
    ]);
    const resenas = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM tienda.resenas WHERE estado = 'pendiente'");
    const transferencias = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM tienda.transferencias_recibidas WHERE estado IN ('sin_pedido', 'monto_distinto')");
    const p = ped.rows[0]!;
    return {
      pedidosHoy: p.hoy, ventasHoy: Number(p.ventas_hoy), ventasMes: Number(p.ventas_mes),
      porEstado: Object.fromEntries(rev.rows.map((r) => [r.estado, r.n])),
      catalogo: cat.rows[0],
      sincronizacion: sinc.rows.map((s) => ({ tipo: s.tipo, inicio: s.inicio.toISOString(), fin: s.fin?.toISOString() ?? null, error: s.error, cambios: s.cambios })),
      resenasPorModerar: resenas.rows[0]?.n ?? 0,
      transferenciasPorResolver: transferencias.rows[0]?.n ?? 0,
    };
  });

  // ── Pedidos ──────────────────────────────────────────────────────
  api.get("/v1/admin/pedidos", { schema: { querystring: z.object({ estado: z.string().regex(/^[a-z_]{3,30}$/).optional(), envio: z.string().regex(/^[a-z_]{3,20}$/).optional(), pago: z.string().regex(/^[a-z]{3,20}$/).optional(), q: z.string().trim().max(80).optional(), pagina: Pagina }).strict() } }, async (req) => {
    const a = await exigir(pool, req);
    await registrarAcceso(pool, deps.redis, a, "pedidos", req.query.q ? `buscar:${req.query.q.slice(0, 40)}` : `${req.query.estado ?? "todos"}:${req.query.pagina}`, ip(req));
    const { estado, envio, pago, q, pagina } = req.query;
    const filtro: string[] = ["estado NOT IN ('reservando')"];
    const params: unknown[] = [];
    if (estado) { params.push(ETAPAS[estado] ?? [estado]); filtro.push(`estado = ANY($${params.length})`); }
    if (envio === "retiro") filtro.push("entrega = 'retiro'");
    else if (envio) { params.push(envio); filtro.push(`entrega = 'envio' AND transporte = $${params.length}`); }
    if (pago) { params.push(pago); filtro.push(`medio_pago = $${params.length}`); }
    if (q) { params.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`); filtro.push(`(numero ILIKE $${params.length} OR email ILIKE $${params.length} OR (nombre || ' ' || apellido) ILIKE $${params.length} OR dni ILIKE $${params.length})`); }
    params.push(POR_PAGINA, (pagina - 1) * POR_PAGINA);
    const { rows } = await pool.query(
      `SELECT numero, estado, medio_pago AS "medioPago", entrega, transporte, total, nombre, apellido, email, creado_en AS "creadoEn", vence_en AS "venceEn", pagado_en AS "pagadoEn", origen,
              count(*) OVER()::int AS "totalFilas"
         FROM tienda.pedidos WHERE ${filtro.join(" AND ")} ORDER BY creado_en DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { pedidos: rows.map(({ totalFilas: _t, ...r }) => r), total: rows[0]?.totalFilas ?? 0, porPagina: POR_PAGINA };
  });

  api.get("/v1/admin/pedidos/:numero", { schema: { params: z.object({ numero: NUMERO }) } }, async (req) => {
    const a = await exigir(pool, req);
    await registrarAcceso(pool, deps.redis, a, "pedido", req.params.numero, ip(req));
    const { rows } = await pool.query("SELECT * FROM tienda.pedidos WHERE numero = $1", [req.params.numero]);
    const p = rows[0];
    if (!p) throw new ErrorHttp(404, "no_encontrado", "No existe ese pedido.");
    const [items, pagos, eventos, comprobantes] = await Promise.all([
      pool.query("SELECT sku, nombre, color, talle, precio, precio_lista AS \"precioLista\", cantidad FROM tienda.pedido_items WHERE pedido_id = $1 ORDER BY id", [p.id]),
      pool.query(`SELECT proveedor, externo, estado, monto, registrado_por AS "registradoPor", creado_en AS "creadoEn",
                         stocker_en AS "stockerEn", stocker_aplicado AS "stockerAplicado", stocker_motivo AS "stockerMotivo"
                    FROM tienda.pagos WHERE pedido_id = $1 ORDER BY id`, [p.id]),
      pool.query("SELECT estado, detalle, actor, creado_en AS \"creadoEn\" FROM tienda.pedido_eventos WHERE pedido_id = $1 ORDER BY id", [p.id]),
      // `n`: el número del comprobante dentro del pedido (1, 2…): va en la dirección de descarga en vez del id.
      pool.query("SELECT row_number() OVER (ORDER BY id)::int AS n, tipo, bytes, creado_en AS \"creadoEn\" FROM tienda.comprobantes WHERE pedido_id = $1 ORDER BY id", [p.id]),
    ]);
    const { acceso_hash: _a, ip: _ip, ...publico } = p;
    return { pedido: publico, items: items.rows, pagos: pagos.rows, eventos: eventos.rows, comprobantes: comprobantes.rows };
  });

  // Registrar un pago (transferencia acreditada, cobro en el local).
  api.post("/v1/admin/pedidos/:numero/pago", {
    schema: { params: z.object({ numero: NUMERO }), body: z.object({ medio: z.enum(["transferencia", "local"]), monto: z.number().int().positive(), referencia: z.string().trim().min(3).max(80) }).strict() },
  }, async (req) => {
    // Deja el pedido pagado sin que nadie haya cobrado de forma automática: sólo el dueño (2026-11-30).
    const a = await exigir(pool, req, "dueno");
    const r = await deps.servicio.pagar(req.params.numero, { proveedor: req.body.medio, externo: req.body.referencia, monto: req.body.monto, detalle: { desde: "backoffice" }, quien: a.email });
    await auditar(pool, a, "registrar_pago", "pedido", req.params.numero, req.body, ip(req));
    return r;
  });

  api.post("/v1/admin/pedidos/:numero/cancelar", { schema: { params: z.object({ numero: NUMERO }), body: z.object({ motivo: z.string().trim().min(3).max(300) }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query("SELECT * FROM tienda.pedidos WHERE numero = $1", [req.params.numero]);
    const p = rows[0];
    if (!p) throw new ErrorHttp(404, "no_encontrado", "No existe ese pedido.");
    const cancelable = (ESTADOS_PENDIENTES as readonly string[]).includes(p.estado) || (p.estado === "pagado" && await deps.servicio.sigueEnDeposito(p.numero).catch(() => false));
    if (!cancelable) throw new ErrorHttp(409, "no_cancelable", "Este pedido ya no se puede cancelar desde acá (ya salió o ya estaba cerrado).");
    const c = await deps.servicio.liberar(p, "cancelado", `Cancelado por ${a.nombre}: ${req.body.motivo}`, a.email);
    if (!c) throw new ErrorHttp(409, "cambio", "El pedido cambió de estado mientras tanto. Recargá.");
    await auditar(pool, a, "cancelar_pedido", "pedido", p.numero, { motivo: req.body.motivo, estadoAnterior: p.estado }, ip(req));
    return { numero: p.numero, estado: "cancelado", reembolsar: p.estado === "pagado" };
  });

  // Entrega (hasta que la etapa 4 lo haga con los correos).
  api.post("/v1/admin/pedidos/:numero/entrega", { schema: { params: z.object({ numero: NUMERO }), body: z.object({ estado: z.enum(ESTADOS_ENTREGA), detalle: z.string().trim().max(300).optional() }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const validos: Record<string, string[]> = {
      listo_para_retirar: ["pagado"], retirado: ["listo_para_retirar", "pagado"], enviado: ["pagado"], entregado: ["enviado"],
    };
    /*
     * Con transporte (etapa 4) el "enviado" lo marca el despacho en Stocker y
     * el "entregado" el seguimiento del transporte: a mano, sólo el envío
     * estándar, la moto y el retiro. Un pedido de envío no se marca "retirado" ni al revés.
     */
    const { rows } = await pool.query<{ id: number; estado: string; entrega: string }>(
      `UPDATE tienda.pedidos SET estado = $2, actualizado_en = now()
        WHERE numero = $1 AND estado = ANY($3::text[])
          AND CASE WHEN $2 IN ('enviado', 'entregado') THEN entrega = 'envio' AND COALESCE(transporte, 'estandar') IN ('estandar', 'moto') ELSE entrega = 'retiro' END
        RETURNING id, estado, entrega`,
      [req.params.numero, req.body.estado, validos[req.body.estado]],
    );
    if (!rows[0]) throw new ErrorHttp(409, "transicion", "Ese cambio de estado no corresponde para este pedido (los envíos con transporte se actualizan solos desde Envíos).");
    await deps.servicio.evento(pool, rows[0].id, req.body.estado, a.email, req.body.detalle);
    await auditar(pool, a, "entrega", "pedido", req.params.numero, req.body, ip(req));
    return { numero: req.params.numero, estado: req.body.estado };
  });

  api.post("/v1/admin/pedidos/:numero/notas", { schema: { params: z.object({ numero: NUMERO }), body: z.object({ notas: z.string().trim().max(1000) }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const r = await pool.query("UPDATE tienda.pedidos SET notas_internas = NULLIF($2, '') WHERE numero = $1", [req.params.numero, req.body.notas]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese pedido.");
    await auditar(pool, a, "notas", "pedido", req.params.numero, null, ip(req));
    return { ok: true };
  });

  // Comprobante: se descarga (nunca se muestra en línea: un PDF o una imagen ajena no se ejecuta en nuestro dominio).
  api.get("/v1/admin/pedidos/:numero/comprobantes/:n", { schema: { params: z.object({ numero: NUMERO, n: z.coerce.number().int().min(1).max(1000) }) } }, async (req, reply) => {
    const a = await exigir(pool, req);
    if (!deps.comprobantes) throw new ErrorHttp(503, "sin_almacen", "No hay almacén de comprobantes configurado.");
    const { rows } = await pool.query<{ clave: string; tipo: string }>(
      "SELECT c.clave, c.tipo FROM tienda.comprobantes c JOIN tienda.pedidos p ON p.id = c.pedido_id WHERE p.numero = $1 ORDER BY c.id OFFSET $2 LIMIT 1", [req.params.numero, req.params.n - 1]);
    if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese comprobante.");
    const datos = await deps.comprobantes.leer(rows[0].clave);
    if (!datos) throw new ErrorHttp(404, "no_encontrado", "El archivo no está.");
    await auditar(pool, a, "ver_comprobante", "pedido", req.params.numero, { n: req.params.n }, ip(req));
    return reply
      .header("content-type", rows[0].tipo)
      .header("content-disposition", `attachment; filename="comprobante-${req.params.numero}-${req.params.n}.${rows[0].tipo === "application/pdf" ? "pdf" : "webp"}"`)
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(datos);
  });

  // ── Productos ────────────────────────────────────────────────────
  api.get("/v1/admin/productos", {
    schema: {
      querystring: z.object({
        q: z.string().trim().max(80).optional(),
        categoria: Id.optional(),
        filtro: z.enum(["todos", "visibles", "ocultos", "sin_fotos", "agotados", "destacados", "nuevos", "packs", "sin_descripcion", "sin_seo", "sin_medidas", "de_baja", "eliminados"]).default("todos"),
        pagina: Pagina,
      }).strict(),
    },
  }, async (req) => {
    await exigir(pool, req);
    const { q, categoria, filtro, pagina } = req.query;
    const w: string[] = [];
    const params: unknown[] = [];
    if (q) { params.push(`%${q.replace(/[%_\\]/g, "\\$&")}%`); w.push(`(p.nombre ILIKE $${params.length} OR p.stocker_padre ILIKE $${params.length})`); }
    if (categoria) { params.push(categoria); w.push(`EXISTS (SELECT 1 FROM tienda.producto_categorias pc JOIN tienda.categorias c ON c.id = pc.categoria_id WHERE pc.producto_id = p.id AND (c.id = $${params.length} OR c.padre_id = $${params.length}))`); }
    const filtros: Record<string, string> = {
      todos: "p.en_stocker", visibles: "p.en_stocker AND p.visible", ocultos: "p.en_stocker AND NOT p.visible", de_baja: "NOT p.en_stocker",
      sin_fotos: "p.en_stocker AND NOT EXISTS (SELECT 1 FROM tienda.fotos f WHERE f.producto_id = p.id)",
      agotados: "p.en_stocker AND NOT EXISTS (SELECT 1 FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo AND v.stock > 0)",
      destacados: "p.destacado", nuevos: "p.nuevo", packs: "p.pack",
      sin_descripcion: "p.en_stocker AND p.descripcion IS NULL AND p.stocker_descripcion IS NULL",
      sin_seo: "p.en_stocker AND p.seo_titulo IS NULL",
      // Etapa 15: peso y medidas para cotizar el envío.
      sin_medidas: "p.en_stocker AND (p.peso_gramos IS NULL OR p.alto_cm IS NULL OR p.ancho_cm IS NULL OR p.largo_cm IS NULL)",
    };
    // Los eliminados sólo aparecen en su filtro (para restaurarlos).
    w.push(filtro === "eliminados" ? "p.eliminado_en IS NOT NULL" : `(${filtros[filtro]}) AND p.eliminado_en IS NULL`);
    params.push(POR_PAGINA, (pagina - 1) * POR_PAGINA);
    const { rows } = await pool.query(
      `SELECT p.id, p.slug, p.nombre, p.stocker_padre AS sku, p.visible, p.en_stocker AS "enStocker", p.destacado, p.destacado_orden AS "destacadoOrden", p.nuevo,
              p.pack, p.resenas_cantidad AS "resenas", p.resenas_promedio::float AS "estrellas", p.eliminado_en AS "eliminadoEn",
              NOT (p.peso_gramos IS NULL OR p.alto_cm IS NULL OR p.ancho_cm IS NULL OR p.largo_cm IS NULL) AS "conMedidas",
              p.stocker_categoria AS "categoriaStocker", p.stocker_genero AS "generoStocker", p.categorias_fijas AS "categoriasFijas",
              (SELECT COALESCE(sum(v.stock), 0)::int FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo) AS stock,
              (SELECT min(v.precio) FROM tienda.variantes v WHERE v.producto_id = p.id AND v.activo) AS precio,
              (SELECT count(*)::int FROM tienda.fotos f WHERE f.producto_id = p.id) AS fotos,
              (SELECT count(*)::int FROM tienda.producto_colores c WHERE c.producto_id = p.id AND c.activo) AS colores,
              (SELECT f.clave FROM tienda.fotos f WHERE f.producto_id = p.id ORDER BY (f.tipo = 'exhibicion') DESC, f.orden, f.id LIMIT 1) AS foto,
              COALESCE((SELECT array_agg(pc.categoria_id ORDER BY pc.categoria_id) FROM tienda.producto_categorias pc WHERE pc.producto_id = p.id), '{}') AS categorias,
              count(*) OVER()::int AS "totalFilas"
         FROM tienda.productos p WHERE ${w.join(" AND ")}
        ORDER BY p.creado_en DESC, p.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { productos: rows.map(({ totalFilas: _t, ...r }) => r), total: rows[0]?.totalFilas ?? 0, porPagina: POR_PAGINA };
  });

  // El backoffice abre cada producto por su nombre en la dirección (/productos/remera-basica), no por el id.
  api.get("/v1/admin/productos/s/:slug", { schema: { params: z.object({ slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(160) }) } }, async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query("SELECT * FROM tienda.productos WHERE slug = $1", [req.params.slug]);
    if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese producto.");
    return detalleProducto(rows[0]);
  });
  api.get("/v1/admin/productos/:id", { schema: { params: z.object({ id: Id }) } }, async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query("SELECT * FROM tienda.productos WHERE id = $1", [req.params.id]);
    if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese producto.");
    return detalleProducto(rows[0]);
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- la fila completa de tienda.productos
  async function detalleProducto(p: any) {
    const [colores, fotos, variantes, cats] = await Promise.all([
      pool.query("SELECT id, clave, nombre, hex, orden, activo, nombre_fijo AS \"nombreFijo\" FROM tienda.producto_colores WHERE producto_id = $1 ORDER BY orden, id", [p.id]),
      pool.query("SELECT id, tipo, color_id AS \"colorId\", orden, clave, ancho, alto, alt, origen FROM tienda.fotos WHERE producto_id = $1 ORDER BY tipo, color_id NULLS FIRST, orden, id", [p.id]),
      pool.query("SELECT sku, talle, precio, stock, activo, oculta, color_id AS \"colorId\" FROM tienda.variantes WHERE producto_id = $1 ORDER BY orden, id", [p.id]),
      pool.query<{ categoria_id: number }>("SELECT categoria_id FROM tienda.producto_categorias WHERE producto_id = $1", [p.id]),
    ]);
    const nColores = colores.rows.filter((c) => c.activo).length;
    return {
      producto: {
        id: p.id, slug: p.slug, nombre: p.nombre, nombreFijo: p.nombre_fijo, sku: p.stocker_padre, visible: p.visible, enStocker: p.en_stocker,
        pesoGramos: p.peso_gramos, altoCm: p.alto_cm, anchoCm: p.ancho_cm, largoCm: p.largo_cm,
        descripcion: p.descripcion, descripcionStocker: p.stocker_descripcion, seoTitulo: p.seo_titulo, seoDescripcion: p.seo_descripcion,
        categoriaStocker: p.stocker_categoria, generoStocker: p.stocker_genero, categoriasFijas: p.categorias_fijas,
        destacado: p.destacado, destacadoOrden: p.destacado_orden, nuevo: p.nuevo, categorias: cats.rows.map((c) => c.categoria_id),
        guiaTallesId: p.guia_talles_id, parteOutfit: p.parte_outfit, parteOutfitSugerida: parteDe(p.stocker_categoria, p.nombre),
        pack: p.pack, packOrden: p.pack_orden, composicion: p.composicion, eliminadoEn: p.eliminado_en, eliminadoPor: p.eliminado_por,
        resenas: { cantidad: p.resenas_cantidad, promedio: p.resenas_promedio === null ? null : Number(p.resenas_promedio) },
        video: p.video_clave ? { clave: p.video_clave as string, publicado: p.video_publicado as boolean } : null,
      },
      colores: colores.rows, fotos: fotos.rows, variantes: variantes.rows,
      // 5 por cada color + 5 generales (las automáticas no cuentan).
      topeFotos: nColores * 5 + 5,
    };
  }

  const CambiosProducto = z.object({
    nombre: z.string().trim().min(2).max(150).optional(),
    nombreFijo: z.boolean().optional(),
    descripcion: z.string().trim().max(5000).nullable().optional(),
    seoTitulo: z.string().trim().max(70).nullable().optional(),
    seoDescripcion: z.string().trim().max(160).nullable().optional(),
    visible: z.boolean().optional(),
    destacado: z.boolean().optional(),
    destacadoOrden: z.number().int().min(-1000).max(1000).optional(),
    nuevo: z.boolean().optional(),
    categorias: z.array(Id).max(20).optional(),
    guiaTallesId: Id.nullable().optional(),
    // null = automático (según la categoría).
    parteOutfit: z.enum(["arriba", "abajo", "abrigo", "ninguna"]).nullable().optional(),
    // Etapa 4: para cotizar el envío. null = el de la prenda por defecto de Ajustes.
    pesoGramos: z.number().int().min(10).max(30_000).nullable().optional(),
    // Etapa 15: la prenda doblada como va en la bolsa (alto = el grosor), en cm.
    altoCm: z.number().int().min(1).max(100).nullable().optional(),
    anchoCm: z.number().int().min(1).max(150).nullable().optional(),
    largoCm: z.number().int().min(1).max(150).nullable().optional(),
    // Etapa 8: se vende en pack de 2 a 5, su orden en "Packs" y de qué está hecha.
    pack: z.boolean().optional(),
    packOrden: z.number().int().min(-1000).max(1000).optional(),
    composicion: z.string().trim().max(200).nullable().optional(),
  }).strict();

  async function aplicarCambios(cli: pg.PoolClient, ids: number[], c: z.infer<typeof CambiosProducto>) {
    const sets: string[] = [];
    const params: unknown[] = [ids];
    const poner = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
    if (c.nombre !== undefined) { poner("nombre", c.nombre); sets.push("nombre_fijo = true"); }
    if (c.nombreFijo !== undefined && c.nombre === undefined) poner("nombre_fijo", c.nombreFijo);
    if (c.descripcion !== undefined) poner("descripcion", c.descripcion || null);
    if (c.seoTitulo !== undefined) poner("seo_titulo", c.seoTitulo || null);
    if (c.seoDescripcion !== undefined) poner("seo_descripcion", c.seoDescripcion || null);
    if (c.visible !== undefined) poner("visible", c.visible);
    if (c.destacado !== undefined) poner("destacado", c.destacado);
    if (c.destacadoOrden !== undefined) poner("destacado_orden", c.destacadoOrden);
    if (c.parteOutfit !== undefined) poner("parte_outfit", c.parteOutfit);
    if (c.pesoGramos !== undefined) poner("peso_gramos", c.pesoGramos);
    if (c.altoCm !== undefined) poner("alto_cm", c.altoCm);
    if (c.anchoCm !== undefined) poner("ancho_cm", c.anchoCm);
    if (c.largoCm !== undefined) poner("largo_cm", c.largoCm);
    if (c.pack !== undefined) poner("pack", c.pack);
    if (c.packOrden !== undefined) poner("pack_orden", c.packOrden);
    if (c.composicion !== undefined) poner("composicion", c.composicion || null);
    if (c.guiaTallesId !== undefined) {
      if (c.guiaTallesId !== null && !(await cli.query("SELECT 1 FROM tienda.guias_talles WHERE id = $1", [c.guiaTallesId])).rowCount) throw new ErrorHttp(400, "guia", "Esa guía de talles no existe.");
      poner("guia_talles_id", c.guiaTallesId);
    }
    if (c.nuevo !== undefined) {
      poner("nuevo", c.nuevo);
      // La fecha en que se marcó: los recién marcados van primero en "Nuevos".
      sets.push(c.nuevo ? "nuevo_desde = CASE WHEN nuevo THEN nuevo_desde ELSE now() END" : "nuevo_desde = NULL");
    }
    // Un producto eliminado no se edita (ni se publica): primero se restaura.
    if (sets.length) await cli.query(`UPDATE tienda.productos SET ${sets.join(", ")}, actualizado_en = now() WHERE id = ANY($1::int[]) AND eliminado_en IS NULL`, params);
    if (c.categorias) {
      const validas = (await cli.query<{ id: number }>("SELECT id FROM tienda.categorias WHERE id = ANY($1::int[])", [c.categorias])).rows.map((r) => r.id);
      if (validas.length !== new Set(c.categorias).size) throw new ErrorHttp(400, "categoria", "Alguna categoría no existe.");
      await cli.query("DELETE FROM tienda.producto_categorias WHERE producto_id = ANY($1::int[])", [ids]);
      if (validas.length) await cli.query("INSERT INTO tienda.producto_categorias SELECT p, c FROM unnest($1::int[]) p, unnest($2::int[]) c", [ids, validas]);
      // Corregidas a mano: la sincronización con Stocker no las vuelve a tocar.
      await cli.query("UPDATE tienda.productos SET categorias_fijas = true, categoria_id = $2 WHERE id = ANY($1::int[])", [ids, validas[0] ?? null]);
    }
  }

  api.patch("/v1/admin/productos/:id", { schema: { params: z.object({ id: Id }), body: CambiosProducto } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const cli = await pool.connect();
    try {
      await cli.query("BEGIN");
      const ex = await cli.query("SELECT 1 FROM tienda.productos WHERE id = $1 FOR UPDATE", [req.params.id]);
      if (!ex.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese producto.");
      await aplicarCambios(cli, [req.params.id], req.body);
      await auditar(cli, a, "editar_producto", "producto", req.params.id, req.body, ip(req));
      await cli.query("COMMIT");
    } catch (e) { await cli.query("ROLLBACK").catch(() => {}); throw e; } finally { cli.release(); }
    await invalidar(await slugsDe([req.params.id]));
    return { ok: true };
  });

  // Edición masiva: los mismos cambios a muchos productos a la vez (visible, destacado, nuevo, categorías, peso y medidas).
  api.post("/v1/admin/productos/masivo", {
    schema: {
      body: z.object({
        ids: z.array(Id).min(1).max(500),
        cambios: CambiosProducto.pick({
          visible: true, destacado: true, nuevo: true, categorias: true, guiaTallesId: true, parteOutfit: true, pesoGramos: true, altoCm: true, anchoCm: true, largoCm: true, pack: true, composicion: true,
        }).extend({
          agregarCategoria: Id.optional(), quitarCategoria: Id.optional(),
        }).strict(),
      }).strict(),
    },
  }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const ids = [...new Set(req.body.ids)];
    const { agregarCategoria, quitarCategoria, ...cambios } = req.body.cambios;
    const cli = await pool.connect();
    try {
      await cli.query("BEGIN");
      await aplicarCambios(cli, ids, cambios);
      if (agregarCategoria) {
        if (!(await cli.query("SELECT 1 FROM tienda.categorias WHERE id = $1", [agregarCategoria])).rowCount) throw new ErrorHttp(400, "categoria", "Esa categoría no existe.");
        await cli.query("INSERT INTO tienda.producto_categorias SELECT unnest($1::int[]), $2 ON CONFLICT DO NOTHING", [ids, agregarCategoria]);
        await cli.query("UPDATE tienda.productos SET categorias_fijas = true, categoria_id = COALESCE(categoria_id, $2) WHERE id = ANY($1::int[])", [ids, agregarCategoria]);
      }
      if (quitarCategoria) {
        await cli.query("DELETE FROM tienda.producto_categorias WHERE producto_id = ANY($1::int[]) AND categoria_id = $2", [ids, quitarCategoria]);
        await cli.query(`UPDATE tienda.productos p SET categorias_fijas = true,
          categoria_id = (SELECT min(categoria_id) FROM tienda.producto_categorias pc WHERE pc.producto_id = p.id) WHERE id = ANY($1::int[])`, [ids]);
      }
      await auditar(cli, a, "edicion_masiva", "producto", null, { ids, cambios: req.body.cambios }, ip(req));
      await cli.query("COMMIT");
    } catch (e) { await cli.query("ROLLBACK").catch(() => {}); throw e; } finally { cli.release(); }
    await invalidar(await slugsDe(ids));
    return { ok: true, productos: ids.length };
  });

  /*
   * Eliminar productos (etapa 10). Baja suave: sale de la tienda y de las
   * listas, la sincronización con Stocker no lo vuelve a publicar y los
   * pedidos viejos lo siguen nombrando. Se restaura desde el filtro
   * «Eliminados» (vuelve oculto: se publica a mano).
   */
  api.post("/v1/admin/productos/eliminar", { schema: { body: z.object({ ids: z.array(Id).min(1).max(500) }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const ids = [...new Set(req.body.ids)];
    const slugs = await slugsDe(ids);
    const cli = await pool.connect();
    let n: number;
    try {
      await cli.query("BEGIN");
      n = (await cli.query(
        `UPDATE tienda.productos SET eliminado_en = now(), eliminado_por = $2, visible = false, destacado = false, nuevo = false, pack = false, actualizado_en = now()
          WHERE id = ANY($1::int[]) AND eliminado_en IS NULL`, [ids, a.email])).rowCount ?? 0;
      await auditar(cli, a, "eliminar_productos", "producto", null, { ids }, ip(req));
      await cli.query("COMMIT");
    } catch (e) { await cli.query("ROLLBACK").catch(() => {}); throw e; } finally { cli.release(); }
    await invalidar(slugs);
    return { ok: true, productos: n };
  });
  api.post("/v1/admin/productos/restaurar", { schema: { body: z.object({ ids: z.array(Id).min(1).max(500) }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const ids = [...new Set(req.body.ids)];
    const cli = await pool.connect();
    let n: number;
    try {
      await cli.query("BEGIN");
      n = (await cli.query("UPDATE tienda.productos SET eliminado_en = NULL, eliminado_por = NULL, actualizado_en = now() WHERE id = ANY($1::int[]) AND eliminado_en IS NOT NULL", [ids])).rowCount ?? 0;
      await auditar(cli, a, "restaurar_productos", "producto", null, { ids }, ip(req));
      await cli.query("COMMIT");
    } catch (e) { await cli.query("ROLLBACK").catch(() => {}); throw e; } finally { cli.release(); }
    return { ok: true, productos: n };
  });

  // Color: el hex de la muestra y, si hace falta, otro nombre ("Único" → "Negro"). Un nombre puesto a mano
  // queda fijo (la sincronización con Stocker no lo pisa); null lo devuelve al de Stocker en la próxima pasada.
  api.patch("/v1/admin/colores/:id", {
    schema: {
      params: z.object({ id: Id }),
      body: z.object({ hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(), nombre: z.string().trim().min(2).max(60).nullable().optional() }).strict(),
    },
  }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { hex, nombre } = req.body;
    const { rows } = await pool.query<{ producto_id: number }>(
      `UPDATE tienda.producto_colores SET
          hex = CASE WHEN $2 THEN $3 ELSE hex END,
          nombre = COALESCE($4, nombre),
          nombre_fijo = CASE WHEN $5 THEN $4 IS NOT NULL ELSE nombre_fijo END
        WHERE id = $1 RETURNING producto_id`,
      [req.params.id, hex !== undefined, hex ?? null, nombre ?? null, nombre !== undefined]);
    if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese color.");
    await auditar(pool, a, nombre !== undefined ? "color_nombre" : "color_hex", "color", req.params.id, req.body, ip(req));
    await invalidar(await slugsDe([rows[0].producto_id]));
    return { ok: true };
  });

  // Talle que existe en Stocker pero la tienda no vende (queda oculto aunque Stocker lo tenga).
  api.patch("/v1/admin/variantes/:sku", {
    schema: { params: z.object({ sku: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/) }), body: z.object({ oculta: z.boolean() }).strict() },
  }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ producto_id: number }>(
      `UPDATE tienda.variantes v SET oculta = $2,
          -- al volver a mostrarla, activa sólo si el producto sigue en Stocker (la sincronización lo confirma igual)
          activo = CASE WHEN $2 THEN false ELSE (SELECT p.en_stocker FROM tienda.productos p WHERE p.id = v.producto_id) END,
          actualizado_en = now()
        WHERE sku = $1 RETURNING producto_id`, [req.params.sku, req.body.oculta]);
    if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese SKU.");
    await auditar(pool, a, req.body.oculta ? "ocultar_talle" : "mostrar_talle", "variante", req.params.sku, req.body, ip(req));
    await invalidar(await slugsDe([rows[0].producto_id]));
    return { ok: true };
  });

  /** Sube una foto a un producto (backoffice y carpeta isu-fotos): procesa, guarda los tres tamaños y registra la fila. */
  async function subirFoto(a: { email: string }, ipCliente: string, f: { productoId: number; tipo: "color" | "exhibicion"; colorId: number | null; alt?: string | undefined; archivo: Buffer; origen?: string; reemplazarViejas?: boolean }) {
    if (!deps.fotos) throw new ErrorHttp(503, "sin_almacen", "No hay almacén de fotos configurado (FOTOS_DIR o R2).");
    const { tipo, colorId: color, alt } = f;
    if (tipo === "color" && !color) throw new ErrorHttp(400, "color", "Una foto de color necesita el color.");
    let proc;
    try { proc = await procesarFoto(f.archivo); } catch (e) {
      throw new ErrorHttp(400, "foto_invalida", e instanceof FotoInvalida ? e.message : "No se pudo procesar la imagen.");
    }
    // Sin el id del producto: la dirección de la foto es pública.
    const clave = claveNueva("p");
    const p = await pool.query<{ nombre: string }>("SELECT nombre FROM tienda.productos WHERE id = $1", [f.productoId]);
    if (!p.rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese producto.");
    const borrar = async (c = clave) => { for (const w of [400, 800, 1200]) await deps.fotos!.borrar(`${c}-${w}.webp`).catch(() => {}); };
    // Primero se suben los archivos y DESPUÉS entra la fila, en una transacción corta: el trigger de los
    // topes bloquea el producto, y tenerlo bloqueado durante la subida a R2 trababa la sincronización.
    try {
      for (const t of proc.tamanos) await deps.fotos.guardar(`${clave}-${t.ancho}.webp`, t.datos, "image/webp");
    } catch (e) {
      await borrar();
      throw e;
    }
    const cli = await pool.connect();
    let id: number;
    let reemplazada: string | null = null;
    let viejas: string[] = [];
    try {
      await cli.query("BEGIN");
      await cli.query("SET LOCAL lock_timeout = '5s'");
      // Misma foto de la carpeta isu-fotos ya subida: sale la vieja y entra la nueva (en su mismo lugar de orden).
      let orden: number | null = null;
      if (f.origen) {
        const vieja = (await cli.query<{ clave: string; orden: number }>("DELETE FROM tienda.fotos WHERE producto_id = $1 AND origen = $2 RETURNING clave, orden", [f.productoId, f.origen])).rows[0];
        if (vieja) { reemplazada = vieja.clave; orden = vieja.orden; }
      }
      // Las fotos de isu-fotos reemplazan las que el color traía de antes (las que no vienen de isu-fotos, con o sin origen de la importación): si no, el tope de 5 por color no deja entrar las nuevas.
      // También salen las generales viejas del producto (con modelo y sin color).
      if (f.reemplazarViejas && color) viejas = (await cli.query<{ clave: string }>("DELETE FROM tienda.fotos WHERE producto_id = $1 AND (color_id = $2 OR (tipo = 'exhibicion' AND color_id IS NULL)) AND (origen IS NULL OR (origen NOT LIKE 'ia/%' AND origen NOT LIKE 'auto/%')) RETURNING clave", [f.productoId, color])).rows.map((r) => r.clave);
      if (orden === null) {
        orden = (await cli.query<{ n: number }>(
          "SELECT COALESCE(max(orden) + 1, 0)::int AS n FROM tienda.fotos WHERE producto_id = $1 AND tipo = $2 AND color_id IS NOT DISTINCT FROM $3", [f.productoId, tipo, color])).rows[0]!.n;
      }
      // El trigger de la base aplica los topes (5 por color y 5 generales).
      id = (await cli.query<{ id: number }>(
        "INSERT INTO tienda.fotos (producto_id, tipo, color_id, orden, clave, ancho, alto, alt, origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
        [f.productoId, tipo, color, orden, clave, proc.ancho, proc.alto, (alt || p.rows[0].nombre).slice(0, 160), f.origen ?? null])).rows[0]!.id;
      await auditar(cli, a, "subir_foto", "producto", f.productoId, { foto: id, tipo, color, origen: f.origen }, ipCliente);
      await cli.query("COMMIT");
    } catch (e) {
      await cli.query("ROLLBACK").catch(() => {});
      await borrar();
      const pg = e as { code?: string; message: string };
      if (pg.code === "23514") throw new ErrorHttp(409, "tope_fotos", pg.message);
      if (pg.code === "55P03" || pg.code === "57014") throw new ErrorHttp(503, "ocupado", "El producto se está actualizando. Probá de nuevo en unos segundos.");
      if (pg.code === "23503") throw new ErrorHttp(400, "color", "Ese color no es de este producto.");
      throw e;
    } finally { cli.release(); }
    await invalidar(await slugsDe([f.productoId]));
    // La foto reemplazada se borra después de regenerar las páginas (así nunca se ve una foto rota).
    if (reemplazada) setTimeout(() => void borrar(reemplazada!), 60_000).unref();
    for (const v of viejas) setTimeout(() => void borrar(v), 60_000).unref();
    return { id, clave };
  }

  // ── Fotos ────────────────────────────────────────────────────────
  await app.register(async (sub) => {
    const TIPOS = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/avif"];
    sub.addContentTypeParser(TIPOS, { parseAs: "buffer", bodyLimit: 26 * 1024 * 1024 }, (_r, cuerpo, hecho) => hecho(null, cuerpo));
    sub.withTypeProvider<ZodTypeProvider>().post("/v1/admin/productos/:id/fotos", {
      bodyLimit: 26 * 1024 * 1024,
      schema: { params: z.object({ id: Id }), querystring: z.object({ tipo: z.enum(["color", "exhibicion"]), color: Id.optional(), alt: z.string().trim().max(160).optional() }).strict() },
    }, async (req, reply) => {
      const a = await exigir(pool, req, "operador");
      const { tipo, color, alt } = req.query;
      return reply.code(201).send(await subirFoto(a, ip(req), { productoId: req.params.id, tipo, colorId: color ?? null, alt, archivo: req.body as Buffer }));
    });

    // isu-fotos saca una foto que subió (p. ej. unisex: quedan sólo las elegidas). Sólo las de origen «ia/».
    sub.withTypeProvider<ZodTypeProvider>().delete("/v1/interno/fotos/:slug", {
      schema: { params: z.object({ slug: z.string().regex(/^[a-z0-9-]{1,100}$/) }), querystring: z.object({ origen: z.string().regex(/^ia\/[A-Za-z0-9_\/-]{1,100}$/) }).strict() },
    }, async (req) => {
      const h = req.headers.authorization;
      if (!deps.env.FOTOS_TOKEN || typeof h !== "string" || !iguales(h, `Bearer ${deps.env.FOTOS_TOKEN}`)) throw new ErrorHttp(401, "credencial", "Credencial inválida.");
      const { rows } = await pool.query<{ clave: string; producto_id: number }>(
        "DELETE FROM tienda.fotos WHERE origen = $2 AND producto_id = (SELECT id FROM tienda.productos WHERE slug = $1) RETURNING clave, producto_id", [req.params.slug, req.query.origen]);
      if (rows[0]) {
        await invalidar(await slugsDe([rows[0].producto_id]));
        setTimeout(() => { for (const w of [400, 800, 1200]) void deps.fotos?.borrar(`${rows[0]!.clave}-${w}.webp`).catch(() => {}); }, 60_000).unref();
      }
      return { ok: true, borradas: rows.length };
    });

    /*
     * Fotos generadas con IA (la carpeta local isu-fotos): entran con FOTOS_TOKEN, sin sesión del backoffice. Siempre
     * «con modelo» (exhibicion) del color pedido. `origen` es la foto de la carpeta (p. ej. «ia/Negro/Frente»): subir de
     * nuevo la misma la REEMPLAZA (la vieja se borra a los 60 s), así regenerar no duplica.
     */
    sub.withTypeProvider<ZodTypeProvider>().post("/v1/interno/fotos/:slug", {
      bodyLimit: 26 * 1024 * 1024,
      schema: { params: z.object({ slug: z.string().regex(/^[a-z0-9-]{1,100}$/) }), querystring: z.object({ color: z.string().regex(/^[a-z0-9-]{1,40}$/), origen: z.string().regex(/^ia\/[A-Za-z0-9_\/-]{1,100}$/), alt: z.string().trim().max(160).optional(), tipo: z.enum(["color", "exhibicion"]).default("exhibicion"), reemplazar: z.literal("1").optional() }).strict() },
    }, async (req, reply) => {
      const h = req.headers.authorization;
      if (!deps.env.FOTOS_TOKEN || typeof h !== "string" || !iguales(h, `Bearer ${deps.env.FOTOS_TOKEN}`)) throw new ErrorHttp(401, "credencial", "Credencial inválida.");
      const { rows } = await pool.query<{ id: number; color_id: number | null }>(
        "SELECT p.id, (SELECT c.id FROM tienda.producto_colores c WHERE c.producto_id = p.id AND c.clave = $2) AS color_id FROM tienda.productos p WHERE p.slug = $1", [req.params.slug, req.query.color]);
      if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe ese producto.");
      if (!rows[0].color_id) throw new ErrorHttp(404, "color", "Ese producto no tiene ese color.");
      return reply.code(201).send(await subirFoto({ email: "isu-fotos (IA)" }, req.ip, {
        productoId: rows[0].id, tipo: req.query.tipo, colorId: rows[0].color_id, alt: req.query.alt, archivo: req.body as Buffer, origen: req.query.origen, reemplazarViejas: req.query.reemplazar === "1",
      }));
    });
  });

  api.delete("/v1/admin/fotos/:id", { schema: { params: z.object({ id: Id }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ clave: string; producto_id: number }>("DELETE FROM tienda.fotos WHERE id = $1 RETURNING clave, producto_id", [req.params.id]);
    if (!rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe esa foto.");
    await auditar(pool, a, "borrar_foto", "producto", rows[0].producto_id, { foto: req.params.id }, ip(req));
    await invalidar(await slugsDe([rows[0].producto_id]));
    // Los archivos se borran después de regenerar las páginas (así nunca se ve una foto rota).
    setTimeout(() => { for (const w of [400, 800, 1200]) void deps.fotos?.borrar(`${rows[0]!.clave}-${w}.webp`).catch(() => {}); }, 60_000).unref();
    return { ok: true };
  });

  api.patch("/v1/admin/fotos/:id", { schema: { params: z.object({ id: Id }), body: z.object({ alt: z.string().trim().max(160).optional(), colorId: Id.nullable().optional(), tipo: z.enum(["color", "exhibicion"]).optional() }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const sets: string[] = []; const params: unknown[] = [req.params.id];
    if (req.body.alt !== undefined) { params.push(req.body.alt || null); sets.push(`alt = $${params.length}`); }
    if (req.body.colorId !== undefined) { params.push(req.body.colorId); sets.push(`color_id = $${params.length}`); }
    // Al sacarle el color a una foto de tipo "color" hay que pasarla a exhibición: la base no admite color sin color_id.
    if (req.body.tipo !== undefined) { params.push(req.body.tipo); sets.push(`tipo = $${params.length}`); }
    if (!sets.length) return { ok: true };
    let r;
    try { r = await pool.query<{ producto_id: number }>(`UPDATE tienda.fotos SET ${sets.join(", ")} WHERE id = $1 RETURNING producto_id`, params); } catch (e) {
      const pg = e as { code?: string; message: string };
      if (pg.code === "23514") throw new ErrorHttp(409, "tope_fotos", pg.message);
      if (pg.code === "23503") throw new ErrorHttp(400, "color", "Ese color no es de este producto.");
      throw e;
    }
    if (!r.rows[0]) throw new ErrorHttp(404, "no_encontrado", "No existe esa foto.");
    await auditar(pool, a, "editar_foto", "producto", r.rows[0].producto_id, { foto: req.params.id, ...req.body }, ip(req));
    await invalidar(await slugsDe([r.rows[0].producto_id]));
    return { ok: true };
  });

  api.post("/v1/admin/productos/:id/fotos/orden", { schema: { params: z.object({ id: Id }), body: z.object({ ids: z.array(Id).min(1).max(100) }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const r = await pool.query(
      "UPDATE tienda.fotos f SET orden = x.o FROM unnest($2::int[]) WITH ORDINALITY AS x(id, o) WHERE f.id = x.id AND f.producto_id = $1", [req.params.id, req.body.ids]);
    await auditar(pool, a, "ordenar_fotos", "producto", req.params.id, { ids: req.body.ids }, ip(req));
    await invalidar(await slugsDe([req.params.id]));
    return { ok: true, ordenadas: r.rowCount };
  });

  /** Pasada para todos: dibuja de nuevo la guía de talles y los colores de cada producto publicado (los que no cambiaron no se tocan). */
  api.post("/v1/admin/fotos-auto/regenerar", async (req) => {
    const a = await exigir(pool, req, "operador");
    const slugs = (await pool.query<{ slug: string }>("SELECT slug FROM tienda.productos WHERE visible AND en_stocker ORDER BY id")).rows.map((r) => r.slug);
    await auditar(pool, a, "regenerar_fotos_auto", "producto", null, { productos: slugs.length }, ip(req));
    await deps.colas.fotosAuto(slugs);
    return { ok: true, productos: slugs.length };
  });

  // ── Video del producto: uno por producto, entra como borrador y se publica a mano ──
  await app.register(async (sub) => {
    sub.addContentTypeParser("video/mp4", { parseAs: "buffer", bodyLimit: MAX_VIDEO }, (_r, cuerpo, hecho) => hecho(null, cuerpo));
    sub.withTypeProvider<ZodTypeProvider>().post("/v1/admin/productos/:id/video", { bodyLimit: MAX_VIDEO, schema: { params: z.object({ id: Id }) } }, async (req, reply) => {
      const a = await exigir(pool, req, "operador");
      if (!deps.videos) throw new ErrorHttp(503, "sin_almacen", "No hay dónde guardar videos (FOTOS_DIR o R2).");
      const datos = req.body as Buffer;
      const malo = videoInvalido(datos);
      if (malo) throw new ErrorHttp(400, "video_invalido", malo);
      if (!(await pool.query("SELECT 1 FROM tienda.productos WHERE id = $1", [req.params.id])).rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese producto.");
      // Primero el archivo y después la fila: si la fila falla, se borra el archivo.
      const clave = `${claveNueva("v")}.mp4`;
      await deps.videos.guardar(clave, datos, "video/mp4");
      let vieja: string | null;
      try {
        vieja = (await pool.query<{ vieja: string | null }>(
          `UPDATE tienda.productos p SET video_clave = $2, video_publicado = false FROM tienda.productos antes
            WHERE p.id = $1 AND antes.id = p.id RETURNING antes.video_clave AS vieja`, [req.params.id, clave])).rows[0]?.vieja ?? null;
      } catch (e) {
        await deps.videos.borrar(clave).catch(() => {});
        throw e;
      }
      await auditar(pool, a, "subir_video", "producto", req.params.id, { bytes: datos.length }, ip(req));
      await invalidar(await slugsDe([req.params.id]));
      // El anterior se borra después de regenerar las páginas (nunca se ve un video roto).
      if (vieja) setTimeout(() => void deps.videos?.borrar(vieja).catch(() => {}), 60_000).unref();
      return reply.code(201).send({ clave, publicado: false });
    });
  });

  api.patch("/v1/admin/productos/:id/video", { schema: { params: z.object({ id: Id }), body: z.object({ publicado: z.boolean() }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const r = await pool.query("UPDATE tienda.productos SET video_publicado = $2 WHERE id = $1 AND video_clave IS NOT NULL", [req.params.id, req.body.publicado]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "Este producto no tiene video.");
    await auditar(pool, a, req.body.publicado ? "publicar_video" : "ocultar_video", "producto", req.params.id, {}, ip(req));
    await invalidar(await slugsDe([req.params.id]));
    return { ok: true };
  });

  api.delete("/v1/admin/productos/:id/video", { schema: { params: z.object({ id: Id }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const { rows } = await pool.query<{ vieja: string | null }>(
      `UPDATE tienda.productos p SET video_clave = NULL, video_publicado = false FROM tienda.productos antes
        WHERE p.id = $1 AND antes.id = p.id AND antes.video_clave IS NOT NULL RETURNING antes.video_clave AS vieja`, [req.params.id]);
    const vieja = rows[0]?.vieja;
    if (!vieja) throw new ErrorHttp(404, "no_encontrado", "Este producto no tiene video.");
    await auditar(pool, a, "borrar_video", "producto", req.params.id, {}, ip(req));
    await invalidar(await slugsDe([req.params.id]));
    setTimeout(() => void deps.videos?.borrar(vieja).catch(() => {}), 60_000).unref();
    return { ok: true };
  });

  // Descarga como adjunto, con el nombre del producto (el backoffice la pasa tal cual).
  api.get("/v1/admin/productos/:id/video/descarga", { schema: { params: z.object({ id: Id }) } }, async (req, reply) => {
    await exigir(pool, req);
    const { rows } = await pool.query<{ slug: string; video_clave: string | null }>("SELECT slug, video_clave FROM tienda.productos WHERE id = $1", [req.params.id]);
    const datos = rows[0]?.video_clave && deps.videos ? await deps.videos.leer(rows[0].video_clave) : null;
    if (!datos) throw new ErrorHttp(404, "no_encontrado", "Este producto no tiene video.");
    return reply.header("content-type", "video/mp4").header("content-disposition", `attachment; filename="${rows[0]!.slug}.mp4"`).send(datos);
  });

  // ── Categorías ───────────────────────────────────────────────────
  // Sin valores por defecto acá: en el PATCH (partial) un default pisaría lo que no se mandó (orden → 0, visible → true).
  const CamposCategoria = z.object({
    nombre: z.string().trim().min(2).max(60),
    slug: esquemaSlug,
    padreId: Id.nullable(),
    orden: z.number().int().min(0).max(1000),
    visible: z.boolean(),
    seoTitulo: z.string().trim().max(70).nullable().optional(),
    seoDescripcion: z.string().trim().max(160).nullable().optional(),
    // Texto abajo de la grilla (lo leen Google y el cliente). Párrafos separados por una línea en blanco.
    texto: z.string().trim().max(3000).nullable().optional(),
  }).strict();
  const Categoria = CamposCategoria.extend({ orden: CamposCategoria.shape.orden.default(0), visible: CamposCategoria.shape.visible.default(true) });
  const errorCategoria = (e: unknown) => {
    const pg = e as { code?: string; message: string };
    if (pg.code === "23505") return new ErrorHttp(409, "slug", "Ya hay una categoría con esa dirección en ese nivel.");
    if (pg.code === "23514") return new ErrorHttp(400, "niveles", pg.message);
    if (pg.code === "23503") return new ErrorHttp(400, "padre", "La categoría de arriba no existe.");
    return e;
  };
  api.get("/v1/admin/categorias", async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query(
      `SELECT c.id, c.nombre, c.slug, c.padre_id AS "padreId", c.orden, c.visible, c.seo_titulo AS "seoTitulo", c.seo_descripcion AS "seoDescripcion", c.texto,
              (SELECT count(*)::int FROM tienda.producto_categorias pc WHERE pc.categoria_id = c.id) AS productos
         FROM tienda.categorias c ORDER BY c.padre_id NULLS FIRST, c.orden, c.nombre`);
    return { categorias: rows };
  });
  api.post("/v1/admin/categorias", { schema: { body: Categoria } }, async (req, reply) => {
    const a = await exigir(pool, req, "operador");
    const b = req.body;
    try {
      const { rows } = await pool.query<{ id: number }>(
        "INSERT INTO tienda.categorias (nombre, slug, padre_id, orden, visible, seo_titulo, seo_descripcion, texto) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
        [b.nombre, b.slug, b.padreId, b.orden, b.visible, b.seoTitulo || null, b.seoDescripcion || null, b.texto || null]);
      await auditar(pool, a, "crear_categoria", "categoria", rows[0]!.id, b, ip(req));
      await invalidar([]);
      return reply.code(201).send({ id: rows[0]!.id });
    } catch (e) { throw errorCategoria(e); }
  });
  api.patch("/v1/admin/categorias/:id", { schema: { params: z.object({ id: Id }), body: CamposCategoria.partial() } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const mapa: Record<string, string> = { nombre: "nombre", slug: "slug", padreId: "padre_id", orden: "orden", visible: "visible", seoTitulo: "seo_titulo", seoDescripcion: "seo_descripcion", texto: "texto" };
    const sets: string[] = []; const params: unknown[] = [req.params.id];
    for (const [k, v] of Object.entries(req.body)) { params.push(v === "" ? null : v ?? null); sets.push(`${mapa[k]} = $${params.length}`); }
    if (!sets.length) return { ok: true };
    try {
      const r = await pool.query(`UPDATE tienda.categorias SET ${sets.join(", ")} WHERE id = $1`, params);
      if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe esa categoría.");
    } catch (e) { throw errorCategoria(e); }
    await auditar(pool, a, "editar_categoria", "categoria", req.params.id, req.body, ip(req));
    await invalidar([]);
    return { ok: true };
  });
  api.delete("/v1/admin/categorias/:id", { schema: { params: z.object({ id: Id }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const uso = await pool.query<{ hijas: number; productos: number }>(
      "SELECT (SELECT count(*)::int FROM tienda.categorias WHERE padre_id = $1) AS hijas, (SELECT count(*)::int FROM tienda.producto_categorias WHERE categoria_id = $1) AS productos", [req.params.id]);
    const u = uso.rows[0]!;
    if (u.hijas || u.productos) throw new ErrorHttp(409, "en_uso", `No se puede borrar: tiene ${u.hijas} subcategorías y ${u.productos} productos. Movelos u ocultala.`);
    const r = await pool.query("DELETE FROM tienda.categorias WHERE id = $1", [req.params.id]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe esa categoría.");
    await auditar(pool, a, "borrar_categoria", "categoria", req.params.id, null, ip(req));
    await invalidar([]);
    return { ok: true };
  });

  // ── Descuentos masivos ───────────────────────────────────────────
  const Descuento = z.object({
    nombre: z.string().trim().min(2).max(80),
    porcentaje: z.number().int().min(1).max(90),
    alcance: z.enum(["todo", "categorias", "productos"]),
    categoriaIds: z.array(Id).max(100).default([]),
    productoIds: z.array(Id).max(2000).default([]),
    desde: z.iso.datetime({ offset: true }).nullable().default(null),
    hasta: z.iso.datetime({ offset: true }).nullable().default(null),
    activo: z.boolean().default(true),
    // Etapa 9: sus productos salen en la sección Liquidación (fin de temporada o lo que se elija liquidar).
    liquidacion: z.boolean().default(false),
    // Sólo con liquidación: sale en /liquidacion/invierno o /liquidacion/verano. Sin elegir, sólo en «Toda la liquidación».
    temporada: z.enum(["invierno", "verano"]).nullable().default(null),
  }).strict()
    .refine((d) => !d.temporada || d.liquidacion, { message: "La temporada es sólo para liquidaciones", path: ["temporada"] }).refine((d) => d.alcance !== "categorias" || d.categoriaIds.length > 0, { message: "Elegí al menos una categoría", path: ["categoriaIds"] })
    .refine((d) => d.alcance !== "productos" || d.productoIds.length > 0, { message: "Elegí al menos un producto", path: ["productoIds"] })
    .refine((d) => !d.desde || !d.hasta || new Date(d.hasta) > new Date(d.desde), { message: "La fecha de fin tiene que ser posterior", path: ["hasta"] });
  const aFila = (d: z.infer<typeof Descuento>) => [d.nombre, d.porcentaje, d.alcance, d.alcance === "categorias" ? d.categoriaIds : [], d.alcance === "productos" ? d.productoIds : [], d.desde, d.hasta, d.activo, d.liquidacion, d.temporada];
  api.get("/v1/admin/descuentos", async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query(
      `SELECT id, nombre, porcentaje, alcance, categoria_ids AS "categoriaIds", producto_ids AS "productoIds", desde, hasta, activo, liquidacion, temporada, creado_por AS "creadoPor",
              (activo AND (desde IS NULL OR desde <= now()) AND (hasta IS NULL OR hasta > now())) AS vigente
         FROM tienda.descuentos WHERE NOT relampago ORDER BY activo DESC, id DESC`);
    return { descuentos: rows };
  });
  api.post("/v1/admin/descuentos", { schema: { body: Descuento } }, async (req, reply) => {
    const a = await exigir(pool, req, "dueno");
    const { rows } = await pool.query<{ id: number }>(
      "INSERT INTO tienda.descuentos (nombre, porcentaje, alcance, categoria_ids, producto_ids, desde, hasta, activo, liquidacion, temporada, creado_por) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
      [...aFila(req.body), a.email]);
    await auditar(pool, a, "crear_descuento", "descuento", rows[0]!.id, req.body, ip(req));
    await invalidar([]);
    return reply.code(201).send({ id: rows[0]!.id });
  });
  api.put("/v1/admin/descuentos/:id", { schema: { params: z.object({ id: Id }), body: Descuento } }, async (req) => {
    const a = await exigir(pool, req, "dueno");
    const r = await pool.query(
      "UPDATE tienda.descuentos SET nombre=$2, porcentaje=$3, alcance=$4, categoria_ids=$5, producto_ids=$6, desde=$7, hasta=$8, activo=$9, liquidacion=$10, temporada=$11, actualizado_en=now() WHERE id = $1 AND NOT relampago",
      [req.params.id, ...aFila(req.body)]).catch((e) => { throw topeDelEvento(e); });
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese descuento.");
    await auditar(pool, a, "editar_descuento", "descuento", req.params.id, req.body, ip(req));
    await invalidar([]);
    return { ok: true };
  });
  api.delete("/v1/admin/descuentos/:id", { schema: { params: z.object({ id: Id }) } }, async (req) => {
    const a = await exigir(pool, req, "dueno");
    const r = await pool.query("DELETE FROM tienda.descuentos WHERE id = $1 AND NOT relampago", [req.params.id]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese descuento.");
    await auditar(pool, a, "borrar_descuento", "descuento", req.params.id, null, ip(req));
    await invalidar([]);
    return { ok: true };
  });

  // ── Relámpagos: descuentos por tiempo limitado (máx. 48 h), programables por adelantado ──
  const HORAS_MAX_RELAMPAGO = 48;
  const Relampago = z.object({
    nombre: z.string().trim().min(2).max(80),
    porcentaje: z.number().int().min(1).max(90),
    productoIds: z.array(Id).min(1).max(500),
    // Sin inicio: empieza ya. Con inicio futuro queda programado y no se muestra hasta entonces.
    desde: z.iso.datetime({ offset: true }).nullable().default(null),
    hasta: z.iso.datetime({ offset: true }),
    activo: z.boolean().default(true),
  }).strict().refine((d) => {
    const ini = d.desde ? Date.parse(d.desde) : Date.now(), fin = Date.parse(d.hasta);
    return fin > ini && fin - ini <= HORAS_MAX_RELAMPAGO * 3_600_000;
  }, { message: `Un relámpago dura como máximo ${HORAS_MAX_RELAMPAGO} horas y tiene que terminar después de empezar`, path: ["hasta"] });
  const filaRelampago = (d: z.infer<typeof Relampago>) => [d.nombre, d.porcentaje, d.productoIds, d.desde ?? new Date().toISOString(), d.hasta, d.activo];
  api.get("/v1/admin/relampagos", async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query<{ id: number; nombre: string; porcentaje: number; productoIds: number[]; desde: Date; hasta: Date; activo: boolean; estado: string }>(
      `SELECT id, nombre, porcentaje, producto_ids AS "productoIds", desde, hasta, activo,
              CASE WHEN NOT activo THEN 'desactivado' WHEN desde > now() THEN 'programado' WHEN hasta > now() THEN 'en_curso' ELSE 'terminado' END AS estado
         FROM tienda.descuentos WHERE relampago ORDER BY (hasta > now() AND activo) DESC, desde DESC, id DESC LIMIT 200`);
    // Por producto: precio final y margen sobre el piso mayorista (dato interno, sólo del backoffice) en la variante más ajustada.
    const ids = [...new Set(rows.flatMap((r) => r.productoIds))];
    const vs = ids.length ? (await pool.query<{ producto_id: number; nombre: string; precio: number; mayorista: number | null }>(
      `SELECT p.id AS producto_id, p.nombre, v.precio, v.precio_mayorista AS mayorista FROM tienda.productos p
         LEFT JOIN tienda.variantes v ON v.producto_id = p.id AND v.activo AND v.stock > 0 WHERE p.id = ANY($1::int[])`, [ids])).rows : [];
    const productos = (pct: number, pids: number[]) => pids.map((id) => {
      const filas = vs.filter((v) => v.producto_id === id);
      const conPrecio = filas.filter((v) => v.precio !== null);
      const peor = conPrecio.map((v) => ({ v, final: conRebaja(v.precio, pct, v.mayorista) })).sort((a, b) => (a.final - (a.v.mayorista ?? 0)) - (b.final - (b.v.mayorista ?? 0)))[0];
      return { id, nombre: filas[0]?.nombre ?? `#${id}`, precio: peor?.v.precio ?? null, precioFinal: peor?.final ?? null, mayorista: peor?.v.mayorista ?? null,
        margenSobrePiso: peor && peor.v.mayorista !== null ? peor.final - peor.v.mayorista : null };
    });
    return { relampagos: rows.map((r) => ({ ...r, productos: productos(r.porcentaje, r.productoIds) })) };
  });
  api.post("/v1/admin/relampagos", { schema: { body: Relampago } }, async (req, reply) => {
    const a = await exigir(pool, req, "dueno");
    const { rows } = await pool.query<{ id: number }>(
      "INSERT INTO tienda.descuentos (nombre, porcentaje, alcance, producto_ids, desde, hasta, activo, relampago, creado_por) VALUES ($1,$2,'productos',$3,$4,$5,$6,true,$7) RETURNING id",
      [...filaRelampago(req.body), a.email]);
    await auditar(pool, a, "crear_relampago", "descuento", rows[0]!.id, req.body, ip(req));
    await invalidar([]);
    return reply.code(201).send({ id: rows[0]!.id });
  });
  api.put("/v1/admin/relampagos/:id", { schema: { params: z.object({ id: Id }), body: Relampago } }, async (req) => {
    const a = await exigir(pool, req, "dueno");
    const r = await pool.query(
      "UPDATE tienda.descuentos SET nombre=$2, porcentaje=$3, producto_ids=$4, desde=$5, hasta=$6, activo=$7, actualizado_en=now() WHERE id = $1 AND relampago",
      [req.params.id, ...filaRelampago(req.body)]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese relámpago.");
    await auditar(pool, a, "editar_relampago", "descuento", req.params.id, req.body, ip(req));
    await invalidar([]);
    return { ok: true };
  });
  // Productos visibles, con stock, fuera de otro descuento vigente o programado y con mayorista en todas sus variantes con stock.
  // % = 80 % del máximo que permite el piso en la variante más ajustada (mínimo 10: si no llega, no se sugiere).
  api.get("/v1/admin/relampagos/sugerencias", async (req) => {
    await exigir(pool, req);
    const { rows } = await pool.query<{ id: number; nombre: string; sku: string | null; precio: number; mayorista: number | null; stock: number }>(
      `SELECT p.id, p.nombre, p.stocker_padre AS sku, v.precio, v.precio_mayorista AS mayorista, v.stock
         FROM tienda.productos p JOIN tienda.variantes v ON v.producto_id = p.id AND v.activo AND v.stock > 0
        WHERE p.visible AND p.en_stocker
          AND NOT EXISTS (SELECT 1 FROM tienda.descuentos d WHERE ${NO_TERMINADO_DE_P})`);
    const por = new Map<number, typeof rows>();
    for (const r of rows) por.set(r.id, [...(por.get(r.id) ?? []), r]);
    const sugerencias = [...por.values()].flatMap((vs) => {
      if (vs.some((v) => v.mayorista === null || v.mayorista >= v.precio)) return [];
      const maximo = Math.min(...vs.map((v) => descuentoMaximo(v.precio, v.mayorista)));
      const porcentaje = Math.floor(0.8 * maximo);
      return porcentaje < 10 ? [] : [{ id: vs[0]!.id, nombre: vs[0]!.nombre, sku: vs[0]!.sku, stock: vs.reduce((t, v) => t + v.stock, 0), descuentoMaximo: maximo, porcentaje,
        precio: Math.min(...vs.map((v) => v.precio)), precioFinal: Math.min(...vs.map((v) => conRebaja(v.precio, porcentaje, v.mayorista))),
        margenSobrePiso: Math.min(...vs.map((v) => conRebaja(v.precio, porcentaje, v.mayorista) - v.mayorista!)) }];
    }).sort((a, b) => b.stock - a.stock || b.porcentaje - a.porcentaje).slice(0, 100);
    return { sugerencias };
  });

  // ── Clientes ─────────────────────────────────────────────────────
  api.get("/v1/admin/clientes", { schema: { querystring: z.object({ q: z.string().trim().max(80).optional(), pagina: Pagina }).strict() } }, async (req) => {
    const a = await exigir(pool, req);
    await registrarAcceso(pool, deps.redis, a, "clientes", req.query.q ? `buscar:${req.query.q.slice(0, 40)}` : `pagina:${req.query.pagina}`, ip(req));
    const params: unknown[] = [];
    let w = "true";
    if (req.query.q) { params.push(`%${req.query.q.replace(/[%_\\]/g, "\\$&")}%`); w = "(c.email ILIKE $1 OR (c.nombre || ' ' || COALESCE(c.apellido,'')) ILIKE $1 OR c.dni ILIKE $1 OR c.telefono ILIKE $1)"; }
    params.push(POR_PAGINA, (req.query.pagina - 1) * POR_PAGINA);
    const { rows } = await pool.query(
      `SELECT c.id, c.email, c.nombre, c.apellido, c.telefono, c.dni, c.hash IS NOT NULL AS "tieneCuenta", c.acepta_novedades AS "aceptaNovedades", c.creado_en AS "creadoEn",
              count(p.id) FILTER (WHERE p.estado IN ('pagado','enviado','entregado','listo_para_retirar','retirado'))::int AS compras,
              COALESCE(sum(p.total) FILTER (WHERE p.estado IN ('pagado','enviado','entregado','listo_para_retirar','retirado')), 0)::bigint AS gastado,
              max(p.creado_en) AS "ultimaCompra", count(*) OVER()::int AS "totalFilas"
         FROM tienda.clientes c LEFT JOIN tienda.pedidos p ON p.cliente_id = c.id
        WHERE ${w} GROUP BY c.id ORDER BY max(p.creado_en) DESC NULLS LAST, c.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { clientes: rows.map(({ totalFilas: _t, ...r }) => ({ ...r, gastado: Number(r.gastado) })), total: rows[0]?.totalFilas ?? 0, porPagina: POR_PAGINA };
  });
  // ── Ajustes (sólo el dueño) ──────────────────────────────────────
  const Transferencia = z.object({
    titular: z.string().trim().max(100), cuit: z.string().trim().regex(/^$|^\d{2}-?\d{8}-?\d$/, "CUIT inválido"),
    banco: z.string().trim().max(60), cbu: z.string().trim().regex(/^$|^\d{22}$/, "El CBU/CVU tiene 22 números"),
    alias: z.string().trim().regex(/^$|^[A-Za-z0-9.-]{6,20}$/, "El alias tiene de 6 a 20 letras, números, puntos o guiones"),
  }).strict();
  const AJUSTES: Record<string, z.ZodType> = {
    // hayPacks, packsEn, hayLiquidacion y liquidacionEn no se guardan: salen de los productos y los descuentos.
    ...Object.fromEntries(Object.entries(ConfigPublica.shape).filter(([k]) => !["mediosPago", "hayPacks", "packsEn", "hayLiquidacion", "liquidacionEn", "liquidacionTemporadas", "relampago", "direcciones", "evento", "hayRuleta"].includes(k))),
    locales: z.array(Local).max(20),
    costoEnvio: z.number().int().min(0).max(100_000_000),
    horasPagoOnline: z.number().int().min(1).max(72),
    // Stocker libera sola la mercadería que no se cobró en 7 días: más no sirve.
    horasPagoFacil: z.number().int().min(24).max(HORAS_MAXIMAS_PAGO),
    horasTransferencia: z.number().int().min(2).max(HORAS_MAXIMAS_PAGO),
    horasPagoLocal: z.number().int().min(24).max(HORAS_MAXIMAS_PAGO),
    datosTransferencia: Transferencia,
    publicarNuevos: z.boolean(),
    // Etapa 4
    transportes: AjusteTransportes,
    origenEnvios: OrigenEnvios,
    paqueteEnvios: PaqueteEnvios,
    enviosEnElDia: EnviosEnElDia,
    envioMoto: EnvioMoto,
    avisosWhatsapp: z.boolean(),
    // Preparar solo el envío (Correo, Andreani, OCA) apenas el pedido queda pagado.
    prepararEnviosSolos: z.boolean(),
    // Etapa 5
    chatbot: AjusteChatbot,
    chatbotIa: AjusteChatbotIa,
    // Etapa 8: reseñas (publicar sin revisar, a los cuántos días de entregado se pide la opinión).
    resenas: z.object({ publicarSolas: z.boolean(), pedirDias: z.number().int().min(1).max(60) }).strict(),
    // Transferencias que se confirman solas: CVU por pedido (Talo) y/o alias de la cuenta de Mercado Pago con centavos únicos.
    transferenciasAuto: z.object({ talo: z.boolean(), mercadoPago: z.boolean() }).strict(),
    // Medios de pago que la tienda no ofrece (Medios de pago). Siempre queda al menos uno ofrecido.
    mediosPagoApagados: z.array(MedioPago).max(MEDIOS_PAGO.length)
      .refine((l) => new Set(l).size < MEDIOS_PAGO.length, "Tiene que quedar al menos un medio de pago ofrecido")
      .transform((l) => [...new Set(l)]),
    // Etapa 11: ayudas para la dirección del checkout (Google con topes por día, Georef).
    direcciones: AjusteDirecciones,
  };
  // Cualquier rol: el marco del backoffice avisa en todas las pantallas que la tienda está apagada. Se prende y apaga con PUT /v1/admin/ajustes (sólo el dueño).
  api.get("/v1/admin/tienda", async (req) => {
    await exigir(pool, req);
    return { tiendaCerrada: await leerTiendaCerrada(pool) };
  });
  // Medios de pago: qué está configurado y qué se apagó. Cualquier rol; sólo booleanos, nunca valores de credenciales.
  api.get("/v1/admin/medios-pago", async (req) => {
    await exigir(pool, req);
    const a = await leerAjustes(pool);
    return {
      mercadopago: { credencial: !!deps.env.MP_ACCESS_TOKEN, webhook: !!deps.env.MP_WEBHOOK_SECRET },
      transferencia: { datos: !!(a.datosTransferencia.cbu || a.datosTransferencia.alias) },
      local: { locales: a.locales.some((l) => l.retiro) },
      apagados: a.mediosPagoApagados,
    };
  });
  api.get("/v1/admin/ajustes", async (req) => {
    await exigir(pool, req, "dueno");
    const { rows } = await pool.query("SELECT clave, valor, actualizado_por AS \"actualizadoPor\", actualizado_en AS \"actualizadoEn\" FROM tienda.ajustes WHERE clave = ANY($1::text[])", [Object.keys(AJUSTES)]);
    return { ajustes: rows };
  });
  api.put("/v1/admin/ajustes", { schema: { body: z.record(z.string().regex(/^[a-zA-Z]{2,40}$/), z.unknown()) } }, async (req) => {
    const a = await exigir(pool, req, "dueno");
    const limpios: Array<[string, unknown]> = [];
    const errores: Array<{ campo: string; motivo: string }> = [];
    for (const [k, v] of Object.entries(req.body)) {
      const esquema = Object.hasOwn(AJUSTES, k) ? AJUSTES[k] : undefined;
      if (!esquema) { errores.push({ campo: k, motivo: "No es un ajuste editable" }); continue; }
      const r = esquema.safeParse(v);
      if (!r.success) errores.push({ campo: k, motivo: r.error.issues[0]?.message ?? "Valor inválido" });
      else limpios.push([k, r.data]);
    }
    if (errores.length) throw new ErrorHttp(400, "validacion", `Revisá: ${errores.map((e) => `${e.campo} (${e.motivo})`).join(", ")}`, { detalles: errores });
    const cli = await pool.connect();
    try {
      await cli.query("BEGIN");
      for (const [k, v] of limpios) {
        await cli.query(
          `INSERT INTO tienda.ajustes (clave, valor, actualizado_por, actualizado_en) VALUES ($1, $2, $3, now())
           ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor, actualizado_por = EXCLUDED.actualizado_por, actualizado_en = now()`,
          [k, JSON.stringify(v), a.email]);
      }
      // Los datos bancarios son sensibles: se audita que cambiaron, y cuáles, pero el detalle queda completo para rastrear fraudes.
      await auditar(cli, a, "ajustes", "ajuste", limpios.map(([k]) => k).join(",").slice(0, 60), Object.fromEntries(limpios), ip(req));
      await cli.query("COMMIT");
    } catch (e) { await cli.query("ROLLBACK").catch(() => {}); throw e; } finally { cli.release(); }
    await invalidar([]);
    return { ok: true, guardados: limpios.map(([k]) => k) };
  });

  // ── Usuarios del backoffice (sólo el dueño) ──────────────────────
  const claveProvisoria = () => randomBytes(12).toString("base64url");
  api.get("/v1/admin/usuarios", async (req) => {
    await exigir(pool, req, "dueno");
    const { rows } = await pool.query(
      `SELECT id, email, nombre, rol, activo, totp_activo AS "dobleFactor", debe_cambiar_clave AS "claveProvisoria", ultimo_ingreso AS "ultimoIngreso",
              bloqueado_hasta > now() AS bloqueado FROM tienda.admins ORDER BY id`);
    return { usuarios: rows };
  });
  api.post("/v1/admin/usuarios", { schema: { body: z.object({ email: z.string().trim().toLowerCase().email().max(150), nombre: z.string().trim().min(2).max(100), rol: z.enum(["dueno", "operador", "lectura"]) }).strict() } }, async (req, reply) => {
    const a = await exigir(pool, req, "dueno");
    const clave = claveProvisoria();
    try {
      const { rows } = await pool.query<{ id: number }>("INSERT INTO tienda.admins (email, nombre, hash, rol) VALUES ($1,$2,$3,$4) RETURNING id",
        [req.body.email, req.body.nombre, await hash(clave, ARGON_ADMIN), req.body.rol]);
      await auditar(pool, a, "crear_usuario", "admin", rows[0]!.id, { email: req.body.email, rol: req.body.rol }, ip(req));
      // La contraseña provisoria se muestra UNA vez; al entrar, la tiene que cambiar.
      return reply.code(201).send({ id: rows[0]!.id, claveProvisoria: clave });
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new ErrorHttp(409, "email", "Ya hay un usuario con ese email.");
      throw e;
    }
  });
  api.patch("/v1/admin/usuarios/:id", { schema: { params: z.object({ id: Id }), body: z.object({ rol: z.enum(["dueno", "operador", "lectura"]).optional(), activo: z.boolean().optional() }).strict() } }, async (req) => {
    const a = await exigir(pool, req, "dueno");
    if (req.params.id === a.id) throw new ErrorHttp(400, "propio", "No podés cambiar tu propio rol ni desactivarte.");
    await asegurarOtroDueno(pool, req.params.id, req.body);
    const r = await pool.query("UPDATE tienda.admins SET rol = COALESCE($2, rol), activo = COALESCE($3, activo) WHERE id = $1", [req.params.id, req.body.rol ?? null, req.body.activo ?? null]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese usuario.");
    if (req.body.activo === false || req.body.rol) await pool.query("DELETE FROM tienda.admin_sesiones WHERE admin_id = $1", [req.params.id]);
    await auditar(pool, a, "editar_usuario", "admin", req.params.id, req.body, ip(req));
    return { ok: true };
  });
  // Perdió el celular o la contraseña: nueva clave provisoria y doble factor de cero.
  api.post("/v1/admin/usuarios/:id/restablecer", { schema: { params: z.object({ id: Id }) } }, async (req) => {
    const a = await exigir(pool, req, "dueno");
    const clave = claveProvisoria();
    const r = await pool.query(
      "UPDATE tienda.admins SET hash = $2, debe_cambiar_clave = true, totp_activo = false, totp_cifrado = NULL, totp_ultimo = NULL, intentos_fallidos = 0, bloqueado_hasta = NULL WHERE id = $1",
      [req.params.id, await hash(clave, ARGON_ADMIN)]);
    if (!r.rowCount) throw new ErrorHttp(404, "no_encontrado", "No existe ese usuario.");
    await pool.query("DELETE FROM tienda.admin_sesiones WHERE admin_id = $1", [req.params.id]);
    await auditar(pool, a, "restablecer_usuario", "admin", req.params.id, null, ip(req));
    return { claveProvisoria: clave };
  });

  api.get("/v1/admin/auditoria", { schema: { querystring: z.object({ entidad: z.string().regex(/^[a-z_]{2,30}$/).optional(), pagina: Pagina }).strict() } }, async (req) => {
    await exigir(pool, req, "dueno");
    const params: unknown[] = [];
    let w = "true";
    if (req.query.entidad) { params.push(req.query.entidad); w = "entidad = $1"; }
    params.push(POR_PAGINA, (req.query.pagina - 1) * POR_PAGINA);
    const { rows } = await pool.query(
      `SELECT id, actor, accion, entidad, entidad_id AS "entidadId", detalle, host(ip) AS ip, creado_en AS "creadoEn" FROM tienda.auditoria
        WHERE ${w} ORDER BY id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { registros: rows };
  });

  await rutasGuiasAdmin(app, { pool, ip, invalidar });

  // Sincronización con Stocker: pedir un catálogo completo ahora.
  api.post("/v1/admin/sincronizar-catalogo", async (req) => {
    const a = await exigir(pool, req, "operador");
    await deps.colas.stocker("catalogo", {}, `catalogo-manual-${Math.floor(Date.now() / 60_000)}`);
    await auditar(pool, a, "sincronizar_catalogo", "catalogo", null, null, ip(req));
    return { ok: true };
  });

  // ── Descripción y SEO con IA ─────────────────────────────────────
  const SEO_LOCK = "isu:seo:lock";
  const SEO_ESTADO = "isu:seo:estado";
  const SEO_LATIDO_MS = 120_000;
  const sinIa = () => { if (!deps.env.ANTHROPIC_API_KEY) throw new ErrorHttp(503, "falta_ia", "No hay ANTHROPIC_API_KEY configurada en la API."); return clienteIa(deps.env.ANTHROPIC_API_KEY); };
  const fotosSeo = async (id: number) => {
    const { rows } = await pool.query<{ clave: string }>("SELECT clave FROM tienda.fotos WHERE producto_id = $1 ORDER BY (tipo = 'exhibicion') DESC, orden ASC LIMIT 2", [id]);
    const fotos: Array<{ datos: Buffer }> = [];
    for (const f of rows) {
      const datos = await deps.fotos?.leer(`${f.clave}-800.webp`).catch(() => null);
      if (datos) fotos.push({ datos });
    }
    return fotos;
  };

  api.get("/v1/admin/catalogo/seo/muestra", { schema: { querystring: z.object({ n: z.coerce.number().int().min(1).max(5).default(3) }) } }, async (req) => {
    await exigir(pool, req, "operador");
    const cliente = sinIa();
    const { rows } = await pool.query<ProductoSeo>(`SELECT ${COLUMNAS_SEO} FROM tienda.productos WHERE ${FALTANTES_SQL} ORDER BY id LIMIT $1`, [req.query.n]);
    // En paralelo: el panel corta a los 30 s.
    const items = await Promise.all(rows.map(async (p) => {
      try {
        const g = await generarUno(cliente, p, await fotosSeo(p.id));
        return { id: p.id, nombre: p.nombre, ...g, largos: { seoTitulo: g.seoTitulo.length, seoDescripcion: g.seoDescripcion.length } };
      } catch (e) {
        return { id: p.id, nombre: p.nombre, error: e instanceof Error ? e.message : String(e) };
      }
    }));
    return { items };
  });

  api.post("/v1/admin/catalogo/seo/generar", { schema: { body: z.object({ limite: z.number().int().positive().optional() }) } }, async (req) => {
    const a = await exigir(pool, req, "operador");
    const cliente = sinIa();
    const { limite } = req.body;
    // Candado con latido: vence a los 2 min y cada producto lo renueva, así un reinicio lo libera solo.
    const token = randomBytes(8).toString("hex");
    if ((await deps.redis.set(SEO_LOCK, token, "PX", SEO_LATIDO_MS, "NX")) !== "OK") throw new ErrorHttp(409, "ya_corre", "Ya hay una generación en curso.");
    let total = 0;
    try {
      const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM tienda.productos WHERE ${FALTANTES_SQL}`);
      total = limite ? Math.min(limite, rows[0]!.n) : rows[0]!.n;
      await auditar(pool, a, "generar_seo", "catalogo", null, { limite: limite ?? null, total }, ip(req));
    } catch (e) { await deps.redis.del(SEO_LOCK).catch(() => 0); throw e; }

    const estado = { corriendo: true, total, hechos: 0, guardados: 0, saltados: 0, errores: 0, inicio: new Date().toISOString(), fin: null as string | null, latido: Date.now() };
    const guardar = async () => {
      estado.latido = Date.now();
      await deps.redis.set(SEO_LOCK, token, "PX", SEO_LATIDO_MS).catch(() => null);
      await deps.redis.set(SEO_ESTADO, JSON.stringify(estado), "EX", 86_400).catch(() => null);
    };
    const correr = async () => {
      try {
        await guardar();
        const { rows } = await pool.query<ProductoSeo>(`SELECT ${COLUMNAS_SEO} FROM tienda.productos WHERE ${FALTANTES_SQL} ORDER BY id LIMIT $1`, [total]);
        for (const p of rows) {
          try {
            const g = await generarUno(cliente, p, await fotosSeo(p.id));
            if (!g.descripcion && !g.seoTitulo && !g.seoDescripcion) estado.saltados++;
            else {
              // Llena solo vacíos: nunca toca (ni recorta espacios de) texto existente.
              await pool.query(
                `UPDATE tienda.productos SET
                   descripcion = CASE WHEN NULLIF(btrim(descripcion), '') IS NULL THEN $2 ELSE descripcion END,
                   seo_titulo = CASE WHEN NULLIF(btrim(seo_titulo), '') IS NULL THEN $3 ELSE seo_titulo END,
                   seo_descripcion = CASE WHEN NULLIF(btrim(seo_descripcion), '') IS NULL THEN $4 ELSE seo_descripcion END,
                   actualizado_en = now()
                 WHERE id = $1`,
                [p.id, g.descripcion || null, g.seoTitulo || null, g.seoDescripcion || null],
              );
              estado.guardados++;
            }
          } catch (e) {
            estado.errores++;
            app.log.warn({ err: e, productoId: p.id }, "seo-ia: falló un producto");
          }
          estado.hechos++;
          await guardar();
          await new Promise((r) => setTimeout(r, 400));
        }
      } finally {
        estado.corriendo = false;
        estado.fin = new Date().toISOString();
        await guardar();
        await deps.redis.del(SEO_LOCK).catch(() => 0);
      }
    };
    void correr().catch((e) => app.log.error({ err: e }, "seo-ia: la corrida falló"));
    return { arranco: true, total };
  });

  api.get("/v1/admin/catalogo/seo/estado", async (req) => {
    await exigir(pool, req);
    sinIa();
    const s = await deps.redis.get(SEO_ESTADO);
    if (!s) return { corriendo: false };
    const e = JSON.parse(s) as { corriendo: boolean; latido?: number };
    // Sin latido hace más de 2 min: la corrida murió (reinicio).
    return e.corriendo && Date.now() - (e.latido ?? 0) > SEO_LATIDO_MS ? { ...e, corriendo: false } : e;
  });
}

/* Siempre tiene que quedar al menos un dueño activo. */
async function asegurarOtroDueno(pool: pg.Pool, id: number, cambio: { rol?: string; activo?: boolean }) {
  const deja = cambio.activo === false || (cambio.rol && cambio.rol !== "dueno");
  if (!deja) return;
  const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM tienda.admins WHERE rol = 'dueno' AND activo AND id <> $1", [id]);
  if (rows[0]!.n === 0) throw new ErrorHttp(409, "ultimo_dueno", "Tiene que quedar al menos un dueño activo.");
}

export type { Admin };
