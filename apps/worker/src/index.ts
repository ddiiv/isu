import { Queue, Worker, UnrecoverableError } from "bullmq";
import { Redis } from "ioredis";
import { z } from "zod";
import { crearPool } from "@isu/db";
import { COLAS, OPCIONES_TRABAJO } from "@isu/shared";
import { crearProcesar, CLAVE_NEGOCIO, type Dependencias } from "./procesadores.js";
import { crearClienteStocker, MAX_SKUS_POR_PEDIDO } from "./stocker/cliente.js";
import { escucharStocker } from "./stocker/escucha.js";
import { crearCorreo } from "./correo/enviar.js";
import { crearCarritos } from "./correo/carritos.js";
import { crearInvalidador } from "./stocker/invalidar.js";
import { crearTransportes } from "@isu/envios";
import { almacenDeFotos } from "@isu/almacen";
import { crearEnvios } from "./envios/envios.js";
import { cargarPedido } from "./correo/pedido.js";
import { crearConversiones } from "./meta/conversiones.js";
import { crearCompraGa } from "./ga/compra.js";
import { pdfPedido } from "./correo/pdf.js";

/*
 * Worker: procesa las colas en segundo plano. Es un servicio aparte en
 * Railway para que un trabajo pesado nunca le robe CPU a la API.
 */
const env = z.object({
  REDIS_URL: z.string().url(),
  DATABASE_URL: z.string().url(),
  DB_SSL: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  CONCURRENCIA: z.coerce.number().int().min(1).max(50).default(5),
  STOCKER_API_URL: z.string().url().optional(),
  STOCKER_TOKEN: z.string().min(20).optional(),
  CATALOGO_CADA_MINUTOS: z.coerce.number().int().min(1).max(1440).default(10),
  // Cada cuánto se lee el feed de novedades de Stocker (despachos, cancelaciones).
  NOVEDADES_CADA_SEGUNDOS: z.coerce.number().int().min(5).max(3600).default(60),
  // Para regenerar las páginas de la tienda al cambiar el stock (red privada de Railway).
  WEB_INTERNAL_URL: z.string().url().optional(),
  REVALIDAR_TOKEN: z.string().min(32).optional(),
  // Etapa 2: la API (red privada) para vencimientos y conciliación de pagos.
  API_URL: z.string().url().optional(),
  INTERNO_TOKEN: z.string().min(32).optional(),
  // Correo: smtp://usuario:clave@host:puerto (en local, Mailpit: smtp://localhost:1025)
  SMTP_URL: z.string().min(8).optional(),
  CORREO_DE: z.string().min(3).default("Isuwaya <isu.isuwaya@gmail.com>"),
  CORREO_RESPONDER: z.string().email().optional(),
  // API de conversiones de Meta: la compra pagada, desde el servidor (sólo de quien aceptó las cookies). Las dos juntas.
  META_PIXEL_ID: z.string().regex(/^\d{8,20}$/).optional(),
  META_CAPI_TOKEN: z.string().min(20).optional(),
  // Para probar en Eventos de prueba del Administrador de eventos (los eventos salen marcados de prueba).
  META_CAPI_TEST_CODE: z.string().regex(/^[A-Za-z0-9]{4,20}$/).optional(),
  META_API_VERSION: z.string().regex(/^v\d{1,3}\.\d$/).default("v22.0"),
  META_GRAPH_URL: z.string().url().default("https://graph.facebook.com"),
  // Google Analytics desde el servidor: el ID de medición (G-…, el mismo de la web) y un secreto de Measurement Protocol
  // (GA → Administrar → Flujos de datos → la web → Secretos de la API de Measurement Protocol).
  GA_ID: z.string().regex(/^G-[A-Z0-9]{4,}$/).optional(),
  NEXT_PUBLIC_GA_ID: z.string().optional(),
  GA_API_SECRET: z.string().min(10).max(100).optional(),
  GA_URL: z.string().url().default("https://www.google-analytics.com"),
  // Cada venta pagada va al grupo de WhatsApp de los empleados, por el portal mayorista (POST /api/avisos/grupo).
  // La clave es la AVISOS_TOKEN del portal; sin ella no se avisa al grupo.
  PORTAL_AVISOS_URL: z.string().url().default("https://isumayoristapedidos-production.up.railway.app"),
  PORTAL_AVISOS_TOKEN: z.string().min(32).optional(),
  // A dónde va el aviso interno de cada venta de la tienda (con el PDF). Sin ella no se manda.
  CORREO_VENTAS: z.string().email().optional(),
  // Para el link al pedido en el backoffice dentro de ese aviso.
  ADMIN_URL: z.string().url().optional(),
  // Etapa 4: el enlace de seguimiento de los avisos (los transportes se configuran con sus propias variables).
  SITIO_URL: z.string().url().optional(),
  // De dónde salen las fotos (la misma variable que usa la web): para las fotos del mail de carrito abandonado.
  NEXT_PUBLIC_CDN_IMAGENES: z.string().optional(),
  // "CLAVE=" en el .env es lo mismo que no ponerla.
}).parse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined && v !== "")));

// BullMQ exige maxRetriesPerRequest: null en la conexión de los workers.
const conexion = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, family: 0 });
/*
 * El Redis es compartido con las otras plataformas (docs/redis-compartido.md) y tiene
 * las colas: si borra datos al llenarse o no guarda en disco, se pueden perder avisos
 * a Stocker. Se revisa al arrancar y se avisa en el log (un Redis administrado puede
 * no dejar leer la configuración: entonces no se dice nada).
 */
void Promise.all([conexion.config("GET", "maxmemory-policy"), conexion.config("GET", "appendonly")])
  .then(([politica, aof]) => {
    const valor = (r: unknown) => (Array.isArray(r) ? String(r[1] ?? "") : "");
    if (valor(politica) && valor(politica) !== "noeviction") {
      console.warn(`[redis] maxmemory-policy=${valor(politica)}: puede borrar trabajos de las colas al llenarse. Tiene que ser noeviction (docs/redis-compartido.md § 4).`);
    }
    if (valor(aof) === "no") console.warn("[redis] appendonly=no: ante un reinicio del Redis se pueden perder los trabajos de los últimos minutos (docs/redis-compartido.md § 4).");
  })
  .catch(() => {});
const pool = crearPool({ url: env.DATABASE_URL, ssl: env.DB_SSL, max: 4, nombreApp: "isu-tienda-worker" });
const colaStocker = new Queue(COLAS.stocker, { connection: conexion, prefix: "isu", defaultJobOptions: OPCIONES_TRABAJO });

const invalidador = crearInvalidador({ redis: conexion, webUrl: env.WEB_INTERNAL_URL, token: env.REVALIDAR_TOKEN });
const colaFotos = new Queue(COLAS.fotos, { connection: conexion, prefix: "isu", defaultJobOptions: { ...OPCIONES_TRABAJO, attempts: 3, removeOnComplete: true, removeOnFail: true } });
// Sin FOTOS_DIR ni R2 no hay dónde dejar la guía de talles ni los colores: se avisa y esos trabajos fallan sin reintentos.
const almacenFotos = (() => { try { return almacenDeFotos(process.env); } catch { console.warn("Sin FOTOS_DIR ni R2: no se dibujan la guía de talles ni los colores."); return null; } })();

let deps: Dependencias | undefined;
if (env.STOCKER_API_URL && env.STOCKER_TOKEN) {
  deps = {
    pool,
    redis: conexion,
    stocker: crearClienteStocker({ url: env.STOCKER_API_URL, token: env.STOCKER_TOKEN }),
    invalidar: invalidador,
    cola: colaStocker,
  };
} else {
  console.warn("Stocker sin configurar (STOCKER_API_URL / STOCKER_TOKEN): no se sincroniza el catálogo.");
}
const api = env.API_URL && env.INTERNO_TOKEN
  ? async (ruta: string) => {
    const r = await fetch(`${env.API_URL!.replace(/\/+$/, "")}${ruta}`, {
      method: "POST", headers: { "x-isu-interno": env.INTERNO_TOKEN! }, signal: AbortSignal.timeout(120_000), redirect: "error",
    });
    if (!r.ok) throw new Error(`API ${ruta}: ${r.status}`);
    return r.json();
  }
  : undefined;
// ── Etapa 4: envíos ──
const transportes = crearTransportes(process.env);
const colaNotificaciones = new Queue(COLAS.notificaciones, { connection: conexion, prefix: "isu", defaultJobOptions: OPCIONES_TRABAJO });
const colaEnvios = new Queue(COLAS.envios, { connection: conexion, prefix: "isu", defaultJobOptions: { ...OPCIONES_TRABAJO, attempts: 8 } });
const envios = crearEnvios({
  pool,
  transportes,
  encolar: (nombre, datos, id) => colaNotificaciones.add(nombre, datos, { jobId: id }),
  encolarStocker: (nombre, datos, id) => colaStocker.add(nombre, datos, { jobId: id, attempts: 12 }),
  sitio: env.SITIO_URL,
  secreto: env.INTERNO_TOKEN,
  grupo: env.PORTAL_AVISOS_TOKEN
    ? async ({ texto, pdf, archivo }) => {
      const r = await fetch(`${env.PORTAL_AVISOS_URL.replace(/\/+$/, "")}/api/avisos/grupo`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${env.PORTAL_AVISOS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ texto, pdf: pdf.toString("base64"), archivo }),
      });
      if (!r.ok) throw new Error(`Portal mayorista ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
    }
    : undefined,
});
if (!env.SITIO_URL || !env.INTERNO_TOKEN) console.warn("Sin SITIO_URL / INTERNO_TOKEN: los avisos de envío van sin enlace de seguimiento.");

const cdnFotos = env.NEXT_PUBLIC_CDN_IMAGENES?.split(",")[0]?.trim();
const carritos = crearCarritos({
  pool,
  encolar: (nombre, datos, id) => colaNotificaciones.add(nombre, datos, { jobId: id }),
  sitio: env.SITIO_URL,
  smtp: !!env.SMTP_URL,
  fotos: cdnFotos?.startsWith("https://") ? cdnFotos : env.SITIO_URL ? `${env.SITIO_URL.replace(/\/+$/, "")}/fotos` : undefined,
});

const procesar = crearProcesar(deps, {
  fotosAuto: {
    pool, fotos: almacenFotos, invalidar: invalidador,
    encolar: (slugs) => colaFotos.addBulk(slugs.slice(0, 1000).map((s) => ({ name: "auto", data: { slug: s }, opts: { delay: 5_000 } }))),
  },
  correo: crearCorreo({ smtp: env.SMTP_URL, de: env.CORREO_DE, responder: env.CORREO_RESPONDER, pool, ventas: env.CORREO_VENTAS, adminUrl: env.ADMIN_URL }),
  api,
  envios,
  carritos,
  whatsapp: transportes.whatsapp,
  conversiones: env.META_PIXEL_ID && env.META_CAPI_TOKEN && env.SITIO_URL
    ? crearConversiones({ pool, sitio: env.SITIO_URL, meta: { pixelId: env.META_PIXEL_ID, token: env.META_CAPI_TOKEN, version: env.META_API_VERSION, url: env.META_GRAPH_URL, codigoDePrueba: env.META_CAPI_TEST_CODE } })
    : undefined,
  compraGa: (() => {
    const medicionId = env.GA_ID ?? (/^G-[A-Z0-9]{4,}$/.test(env.NEXT_PUBLIC_GA_ID ?? "") ? env.NEXT_PUBLIC_GA_ID : undefined);
    return medicionId && env.GA_API_SECRET ? crearCompraGa({ pool, ga: { medicionId, apiSecret: env.GA_API_SECRET, url: env.GA_URL } }) : undefined;
  })(),
  pdfPedido: async (numero) => { const p = await cargarPedido(pool, numero); return p ? pdfPedido(p) : null; },
});

const workers = Object.values(COLAS).map((cola) =>
  new Worker(
    cola,
    async (trabajo) => {
      try {
        return await procesar(cola, trabajo);
      } catch (err) {
        if ((err as { sinReintento?: boolean }).sinReintento) throw new UnrecoverableError((err as Error).message);
        throw err;
      }
    },
    // El catálogo y el stock escriben las mismas filas: de a uno en la cola de Stocker.
    { connection: conexion, concurrency: cola === COLAS.stocker || cola === COLAS.fotos ? 1 : env.CONCURRENCIA, prefix: "isu" },
  ).on("failed", (t, err) => console.error(`[${cola}] ${t?.name} falló (intento ${t?.attemptsMade}):`, err.message)),
);
console.warn(`worker escuchando: ${Object.values(COLAS).join(", ")}`);

// Vencimientos de pedidos sin pagar y repaso de Mercado Pago.
const colaPagos = new Queue(COLAS.pagos, { connection: conexion, prefix: "isu", defaultJobOptions: { removeOnComplete: { count: 100 }, removeOnFail: { count: 500 } } });
if (api) {
  await colaPagos.upsertJobScheduler("vencer", { every: 60_000 }, { name: "vencer" });
  await colaPagos.upsertJobScheduler("conciliar-mp", { every: 10 * 60_000 }, { name: "conciliar-mp" });
  // Transferencias que se confirman solas (Talo y la cuenta de Mercado Pago), por si se perdió un aviso.
  await colaPagos.upsertJobScheduler("conciliar-transferencias", { every: 2 * 60_000 }, { name: "conciliar-transferencias" });
} else {
  console.warn("Sin API_URL / INTERNO_TOKEN: los pedidos sin pagar no vencen solos y los envíos no se preparan solos.");
}

// Seguimiento de los envíos (una sola programación aunque haya varias réplicas).
await colaEnvios.upsertJobScheduler("seguimiento", { every: 10 * 60_000 }, { name: "seguimiento" });
// El repaso de despachos le preguntaba a Stocker pedido por pedido; ahora lo hace el feed de novedades.
await colaEnvios.removeJobScheduler("revisar-despachos").catch(() => false);
// Etapa 8: pedir la opinión de las compras entregadas.
await colaEnvios.upsertJobScheduler("pedir-resenas", { every: 60 * 60_000 }, { name: "pedir-resenas" });
// Recordatorio de carritos abandonados (sólo mail, con consentimiento) y purga de los viejos.
await colaEnvios.upsertJobScheduler("carritos-abandonados", { every: 10 * 60_000 }, { name: "carritos-abandonados" });

let escucha: ReturnType<typeof escucharStocker> | null = null;
if (deps) {
  // Una sola programación aunque haya varias réplicas (el id la hace única). La primera corre ya.
  await colaStocker.upsertJobScheduler("catalogo-periodico", { every: env.CATALOGO_CADA_MINUTOS * 60_000 }, { name: "catalogo" });
  // Qué despachó o canceló Stocker, y los cobros que no confirmó (contrato v1 § 5 b).
  await colaStocker.upsertJobScheduler("novedades", { every: env.NOVEDADES_CADA_SEGUNDOS * 1000 }, { name: "novedades" });

  const pedirCatalogo = () => colaStocker.add("catalogo", {}, { jobId: `catalogo-reconexion-${Math.floor(Date.now() / 60_000)}` }).then(() => {});
  escucha = escucharStocker({
    url: env.DATABASE_URL,
    ssl: env.DB_SSL,
    negocio: async () => {
      const v = await conexion.get(CLAVE_NEGOCIO);
      return v ? Number(v) : null;
    },
    alCambiar: async (variantes) => {
      for (let i = 0; i < variantes.length; i += MAX_SKUS_POR_PEDIDO) {
        await colaStocker.add("stock", { variantes: variantes.slice(i, i + MAX_SKUS_POR_PEDIDO) });
      }
    },
    alReconectar: async () => {
      await pedirCatalogo();
      await colaStocker.add("novedades", {}, { jobId: `novedades-reconexion-${Math.floor(Date.now() / 60_000)}` });
    },
  });
}

async function apagar() {
  // Termina los trabajos en curso antes de salir: ninguno queda a medias.
  await escucha?.parar();
  await Promise.allSettled(workers.map((w) => w.close()));
  await colaStocker.close();
  await colaPagos.close();
  await colaNotificaciones.close();
  await colaEnvios.close();
  await pool.end();
  await conexion.quit();
  process.exit(0);
}
process.on("SIGTERM", () => void apagar());
process.on("SIGINT", () => void apagar());
