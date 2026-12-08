import { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { COLAS, OPCIONES_TRABAJO } from "@isu/shared";

/*
 * Lo que la API deja para el worker: mails y avisos a Stocker que no se
 * pueden perder (el cobro de un pedido, el número de seguimiento).
 * Si Redis no está, el pedido HTTP no falla: se registra y sigue.
 */
export type Plantilla = "bienvenida" | "restablecer" | "pedido_recibido" | "pago_confirmado" | "pedido_vencido" | "arrepentimiento" | "transferencia_informada" | "venta_tienda";

export interface Colas {
  email(plantilla: Plantilla, para: string, datos: Record<string, unknown>): Promise<void>;
  stocker(nombre: "cobro" | "stock" | "invalidar" | "catalogo" | "envio", datos: Record<string, unknown>, id?: string): Promise<void>;
  /** Etapa 4: trabajos de envíos (Mercado Envíos después del pago, seguir un envío ya, preparar solo uno recién pagado, un aviso por WhatsApp). */
  envios(nombre: "mercado-envios" | "seguir" | "preparar" | "avisar" | "empleados" | "conversion" | "ga" | "entregado", datos: Record<string, unknown>, id?: string): Promise<void>;
  /** Dibujar de nuevo la guía de talles y los colores de estos productos (un trabajo por producto; los repetidos se juntan). */
  fotosAuto(slugs: string[]): Promise<void>;
  cerrar(): Promise<void>;
}

export function crearColas(redis: Redis, log: { warn: (o: object, m: string) => void }): Colas {
  const conexion = redis.duplicate({ maxRetriesPerRequest: null, enableOfflineQueue: false, lazyConnect: true });
  conexion.on("error", () => {});
  const noti = new Queue(COLAS.notificaciones, { connection: conexion, prefix: "isu", defaultJobOptions: OPCIONES_TRABAJO });
  const stk = new Queue(COLAS.stocker, { connection: conexion, prefix: "isu", defaultJobOptions: { ...OPCIONES_TRABAJO, attempts: 12 } });
  const env = new Queue(COLAS.envios, { connection: conexion, prefix: "isu", defaultJobOptions: { ...OPCIONES_TRABAJO, attempts: 8 } });
  env.on("error", () => {});
  const fts = new Queue(COLAS.fotos, { connection: conexion, prefix: "isu", defaultJobOptions: { ...OPCIONES_TRABAJO, attempts: 3, removeOnComplete: true, removeOnFail: true } });
  fts.on("error", () => {});
  noti.on("error", () => {});
  stk.on("error", () => {});
  const seguro = async (fn: () => Promise<unknown>, que: string) => {
    try { await fn(); } catch (e) { log.warn({ err: (e as Error).message }, `no se pudo encolar ${que}`); }
  };
  return {
    email: (plantilla, para, datos) => seguro(() => noti.add("email", { plantilla, para, datos }), `el mail ${plantilla}`),
    stocker: (nombre, datos, id) => seguro(() => stk.add(nombre, datos, id ? { jobId: id } : undefined), `stocker/${nombre}`),
    envios: (nombre, datos, id) => seguro(() => env.add(nombre, datos, id ? { jobId: id } : undefined), `envios/${nombre}`),
    // Sin jobId a propósito: BullMQ descarta un add con el id de un trabajo activo y se perdería el último cambio. Los repetidos salen baratos (el hash dice "igual") y la cola corre de a uno.
    fotosAuto: (slugs) => seguro(() => fts.addBulk(slugs.slice(0, 1000).map((s) => ({ name: "auto", data: { slug: s }, opts: { delay: 5_000 } }))), "las fotos automáticas"),
    async cerrar() { await Promise.allSettled([noti.close(), stk.close(), env.close(), fts.close()]); conexion.disconnect(); },
  };
}
