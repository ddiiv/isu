import type { Job, Queue } from "bullmq";
import type pg from "pg";
import type { Redis } from "ioredis";
import type { ClienteStocker } from "./stocker/cliente.js";
import { MAX_SKUS_POR_PEDIDO } from "./stocker/cliente.js";
import { aplicarCatalogo, aplicarStock, registrar } from "./stocker/sincronizar.js";
import { crearCobros } from "./stocker/cobros.js";
import { crearNovedades } from "./stocker/novedades.js";
import type { Invalidador } from "./stocker/invalidar.js";
import { TIPOS_AVISO, type Envios, type TipoAviso } from "./envios/envios.js";
import type { Carritos } from "./correo/carritos.js";
import type { Whatsapp } from "@isu/envios";
import type { Conversiones } from "./meta/conversiones.js";
import type { CompraGa } from "./ga/compra.js";
import { regenerarFotosAuto } from "./fotos/auto.js";
import type { Almacen } from "@isu/almacen";

/*
 * Qué hace cada trabajo de cada cola.
 *
 * stocker/catalogo  catálogo completo: al arrancar, cada 10 minutos y cuando
 *                   aparece un SKU que la tienda no conoce.
 * stocker/stock     stock de unas variantes (aviso stock_cambio de Stocker) o SKU (pedido).
 * stocker/latido    prueba de punta a punta (Redis → cola → worker).
 * stocker/cobro     los cobros de un pedido a Stocker (sin esto no se despacha).
 * stocker/novedades cada minuto: el feed de Stocker (despachado, falta mercadería,
 *                   cancelado) y el barrido de cobros que Stocker no confirmó.
 * stocker/invalidar el backoffice cambió la vidriera: regenerar páginas (ISR).
 * stocker/envio    el número de seguimiento al pedido de Stocker (Envíos del día).
 * notificaciones/email · notificaciones/whatsapp   avisos al cliente.
 * envios/despachado      Stocker despachó (o le falta mercadería): el pedido sale
 *                        (trabajos viejos; ahora lo aplica stocker/novedades).
 * envios/seguimiento     cada 10 minutos, los envíos a los que les toca.
 * envios/seguir          uno ya (botón "Actualizar" del backoffice).
 * envios/revisar-despachos  (viejo) lo mismo que stocker/novedades.
 * envios/pedir-resenas   cada hora: el mail para opinar de las compras ya entregadas.
 * envios/carritos-abandonados  cada 10 minutos: purga los carritos viejos y manda el recordatorio (un solo mail) a quien lo pidió.
 * envios/mercado-envios  trae el envío que creó Mercado Pago con el pago.
 * envios/conversion      la compra pagada a la API de conversiones de Meta (la encola la API).
 * envios/ga              la compra pagada a Google Analytics 4 (Measurement Protocol; la encola la API).
 * envios/empleados       venta pagada: al grupo de WhatsApp de los empleados, por el portal mayorista (API).
 * envios/avisar          un WhatsApp: «pago recibido» (API) o el que se manda a mano desde el pedido.
 * envios/preparar        prepara solo el envío de un pedido recién pagado (lo hace la API).
 * fotos/auto            dibuja la guía de talles y la tarjeta de colores de un producto (fotos generales «auto/…»); lo encola la API al
 *                        cambiar guías, colores, nombre o fotos, y este worker al sincronizar el catálogo.
 * pagos/vencer · pagos/conciliar-mp · pagos/conciliar-transferencias   los corre la API (tiene la lógica del pedido);
 *                   el worker sólo marca el ritmo (cada 1 y 10 minutos).
 */
export type Procesador = (trabajo: Job) => Promise<unknown>;

export interface Dependencias {
  pool: pg.Pool;
  redis: Redis;
  stocker: ClienteStocker;
  invalidar: Invalidador;
  cola: Pick<Queue, "add">;
}

export const CLAVE_NEGOCIO = "isu:stocker:negocio";

export interface Extras {
  correo?: (datos: unknown) => Promise<unknown>;
  /** POST a una ruta interna de la API (con la credencial interna). */
  api?: (ruta: string) => Promise<unknown>;
  envios?: Envios;
  carritos?: Carritos;
  whatsapp?: Whatsapp | null;
  /** API de conversiones de Meta (sin META_PIXEL_ID y META_CAPI_TOKEN no hay). */
  conversiones?: Conversiones;
  /** La compra a Google Analytics desde el servidor (sin GA_API_SECRET no hay). */
  compraGa?: CompraGa;
  /** El PDF del pedido para el cliente (cabecera de «aviso_pedido_pagado»); null si el pedido no existe. */
  pdfPedido?: (numero: string) => Promise<Buffer | null>;
  /** Dónde están las fotos (FOTOS_DIR o R2) y a quién avisar cuando una imagen cambia; sin almacén no se dibujan. */
  fotosAuto?: { pool: pg.Pool; fotos: Almacen | null; invalidar: Invalidador; encolar: (slugs: string[]) => Promise<unknown> };
}

const NUMERO = /^ISU-\d{4,10}$/;
const sinReintento = (m: string) => Object.assign(new Error(m), { sinReintento: true });

export function crearProcesadores(deps?: Dependencias, extras: Extras = {}): Record<string, Record<string, Procesador>> {
  const necesita = () => {
    if (!deps) throw Object.assign(new Error("Falta configurar Stocker (STOCKER_API_URL / STOCKER_TOKEN)"), { sinReintento: true });
    return deps;
  };
  const cobros = deps ? crearCobros({ pool: deps.pool, stocker: deps.stocker }) : null;
  const novedades = deps && extras.envios ? crearNovedades({ pool: deps.pool, stocker: deps.stocker, despachado: extras.envios.despachado }) : null;
  /** El feed de Stocker y, de paso, los cobros que quedaron sin confirmar. */
  const leerNovedades = async () => {
    necesita();
    if (!novedades) throw sinReintento("Envíos sin configurar");
    const n = await novedades.leer();
    const c = await cobros!.pendientes();
    return { ...n, cobros: c };
  };
  /** stocker/cobro y los stocker/pagado que hayan quedado de antes. */
  const cobro = async (t: Job) => {
    necesita();
    const numero = String(t.data?.numero ?? "");
    if (!NUMERO.test(numero)) throw sinReintento("Número de pedido inválido");
    return cobros!.delPedido(numero);
  };

  return {
    stocker: {
      latido: async (t) => ({ ok: true, recibido: t.data, en: new Date().toISOString() }),

      catalogo: async () => {
        const d = necesita();
        const cat = await d.stocker.catalogo();
        await d.redis.set(CLAVE_NEGOCIO, String(cat.negocio));
        const r = await registrar(d.pool, "catalogo", () => aplicarCatalogo(d.pool, cat));
        if (r.cambios > 0) { await d.invalidar(r.afectados); await extras.fotosAuto?.encolar(r.afectados); }
        // Los renglones de stock son muchos (uno por venta): se guardan una semana.
        await d.pool.query("DELETE FROM tienda.sincronizaciones WHERE tipo = 'stock' AND inicio < now() - interval '7 days'");
        if (cat.truncado) console.warn(`[stocker] el catálogo vino cortado (truncado): se aplicaron ${cat.productos.length} productos y no se dio de baja ninguno.`);
        if (r.frenado) console.warn(`[stocker] bajas frenadas (${r.frenado}): ${r.frenado === "vacio" ? "el catálogo no trajo ninguna variante vendible" : "baja masiva, se aplica si la próxima pasada pide lo mismo"}.`);
        return { ...r, afectados: r.afectados.length, sinLocalesOnline: cat.sinLocalesOnline, truncado: cat.truncado };
      },

      stock: async (t) => {
        const d = necesita();
        // El aviso de Stocker (stock_cambio) trae ids de variante; la API, después de un pedido, manda SKU.
        const ids = Array.isArray(t.data?.variantes) ? (t.data.variantes as unknown[]).filter((n): n is number => Number.isInteger(n) && (n as number) > 0).slice(0, MAX_SKUS_POR_PEDIDO) : [];
        const skus = Array.isArray(t.data?.skus) ? (t.data.skus as unknown[]).filter((s): s is string => typeof s === "string").slice(0, MAX_SKUS_POR_PEDIDO) : [];
        let variantesNuevas = 0;
        if (ids.length) {
          const { rows } = await d.pool.query<{ sku: string; stocker_id: number }>("SELECT sku, stocker_id FROM tienda.variantes WHERE stocker_id = ANY($1::int[])", [ids]);
          for (const r of rows) if (!skus.includes(r.sku)) skus.push(r.sku);
          variantesNuevas = ids.length - rows.length;
        }
        const catalogoNuevo = () => d.cola.add("catalogo", {}, { jobId: "catalogo-por-sku-nuevo", delay: 20_000, removeOnComplete: true, removeOnFail: true });
        // Una variante que la tienda no conoce: producto recién cargado en Stocker. Un solo catálogo aunque lleguen muchos avisos.
        if (variantesNuevas) await catalogoNuevo();
        if (!skus.length) return { cambios: 0, variantesNuevas };
        const s = await d.stocker.stock(skus.slice(0, MAX_SKUS_POR_PEDIDO));
        const r = await registrar(d.pool, "stock", async () => ({ ...(await aplicarStock(d.pool, s)), variantes: skus.length }));
        if (r.cambios > 0) await d.invalidar(r.afectados);
        if (r.desconocidos.length && !variantesNuevas) await catalogoNuevo();
        if (s.desconocidos.length) {
          // Stocker no conoce un SKU que la tienda tiene: no es «sin stock», es un error de catálogo
          // (un SKU corregido en Stocker). El stock de esa variante no se toca; el próximo catálogo la da de baja.
          console.warn(`[stocker] SKU que Stocker no conoce: ${s.desconocidos.slice(0, 10).join(", ")}${s.desconocidos.length > 10 ? ` y ${s.desconocidos.length - 10} más` : ""}. Se pide el catálogo.`);
          await catalogoNuevo();
        }
        return { cambios: r.cambios, desconocidos: r.desconocidos.length, desconocidosEnStocker: s.desconocidos.length, variantesNuevas };
      },

      cobro,
      pagado: cobro,
      novedades: leerNovedades,

      invalidar: async (t) => {
        const d = necesita();
        const slugs = Array.isArray(t.data?.slugs) ? (t.data.slugs as unknown[]).filter((s): s is string => typeof s === "string" && /^[a-z0-9-]{1,80}$/.test(s)).slice(0, 500) : [];
        await d.invalidar(slugs);
        return { slugs: slugs.length };
      },

      envio: async (t) => {
        const d = necesita();
        const numero = String(t.data?.numero ?? "");
        const tipo = String(t.data?.tipo ?? "");
        const seguimiento = t.data?.seguimiento === undefined || t.data.seguimiento === null ? undefined : String(t.data.seguimiento);
        if (!NUMERO.test(numero) || !/^[a-z_]{3,20}$/.test(tipo)) throw sinReintento("Datos de envío inválidos");
        try {
          const r = await d.stocker.cargarEnvio(numero, { tipo, seguimiento });
          return { envioTipo: r.envioTipo, seguimiento: r.seguimiento };
        } catch (e) {
          // El pedido no está en Stocker, o no vino nada que guardar: reintentar no lo arregla.
          if ([400, 404, 409].includes((e as { status?: number }).status ?? 0)) throw Object.assign(e as Error, { sinReintento: true });
          throw e;
        }
      },

      // Stocker ya no recibe clientes (el comprador viaja en el pedido): los que hayan quedado en la cola se descartan.
      cliente: async () => ({ omitido: "Stocker no recibe clientes de la tienda" }),
    },
    fotos: {
      auto: async (t) => {
        const f = extras.fotosAuto;
        const slug = String(t.data?.slug ?? "");
        if (!f?.fotos) throw sinReintento("Sin dónde guardar las fotos (FOTOS_DIR o R2)");
        if (!/^[a-z0-9-]{1,100}$/.test(slug)) throw sinReintento("Producto inválido");
        return regenerarFotosAuto({ pool: f.pool, fotos: f.fotos, invalidar: f.invalidar }, slug);
      },
    },
    notificaciones: {
      email: async (t) => {
        if (!extras.correo) throw Object.assign(new Error("Correo sin configurar"), { sinReintento: true });
        return extras.correo(t.data);
      },
      whatsapp: async (t) => {
        if (!extras.whatsapp) throw sinReintento("WhatsApp sin configurar");
        const tel = String(t.data?.telefono ?? "");
        const plantilla = String(t.data?.plantilla ?? "");
        const parametros = Array.isArray(t.data?.parametros) ? (t.data.parametros as unknown[]).map((p) => String(p).slice(0, 600)).slice(0, 10) : [];
        const boton = typeof t.data?.boton === "string" ? t.data.boton.slice(0, 200) : undefined;
        const respaldo = t.data?.respaldo as { plantilla?: unknown; parametros?: unknown; boton?: unknown } | undefined;
        const documento = typeof t.data?.documento === "string" && NUMERO.test(t.data.documento) ? t.data.documento : null;
        if (!/^549\d{10}$/.test(tel)) throw sinReintento("Teléfono inválido");
        const wa = extras.whatsapp;
        try {
          // El PDF del pedido para la cabecera; si no se puede armar, sale el respaldo (sin PDF).
          const pdf = documento ? await extras.pdfPedido?.(documento).catch(() => null) : null;
          if (documento && !pdf) throw Object.assign(new Error("No se pudo armar el PDF del pedido"), { reintentable: false });
          return await wa.plantilla(tel, plantilla, parametros, boton, pdf ? { contenido: pdf, archivo: `pedido-${documento}.pdf` } : undefined);
        } catch (e) {
          // Meta rechaza (plantilla no aprobada, número sin WhatsApp): reintentar no lo arregla.
          if ((e as { reintentable?: boolean }).reintentable !== false) throw e;
          // La plantilla nueva todavía en revisión (o pausada): sale la de antes.
          if (respaldo && typeof respaldo.plantilla === "string" && Array.isArray(respaldo.parametros)) {
            try {
              const b = typeof respaldo.boton === "string" ? respaldo.boton.slice(0, 200) : undefined;
              return { ...await wa.plantilla(tel, respaldo.plantilla, respaldo.parametros.map((p) => String(p).slice(0, 600)).slice(0, 10), b), respaldo: true };
            } catch (e2) {
              if ((e2 as { reintentable?: boolean }).reintentable === false) throw Object.assign(e2 as Error, { sinReintento: true });
              throw e2;
            }
          }
          throw Object.assign(e as Error, { sinReintento: true });
        }
      },
    },
    envios: {
      despachado: async (t) => {
        const e = extras.envios ?? (() => { throw sinReintento("Envíos sin configurar"); })();
        const numero = String(t.data?.numero ?? "");
        const que = t.data?.evento === "faltante" ? "faltante" : "despachado";
        if (!NUMERO.test(numero)) throw sinReintento("Número de pedido inválido");
        return e.despachado(numero, que);
      },
      seguimiento: async () => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        return extras.envios.seguirPendientes();
      },
      seguir: async (t) => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        const id = Number(t.data?.envioId);
        if (!Number.isInteger(id) || id <= 0) throw sinReintento("Envío inválido");
        return extras.envios.seguir(id);
      },
      "revisar-despachos": leerNovedades,
      // Etapa 8: "¿Qué te pareció tu compra?" (una vez por pedido).
      "pedir-resenas": async () => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        return extras.envios.pedirResenas();
      },
      "carritos-abandonados": async () => {
        if (!extras.carritos) throw sinReintento("Carritos sin configurar");
        return extras.carritos.recordar();
      },
      "mercado-envios": async (t) => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        const numero = String(t.data?.numero ?? "");
        const pagoId = String(t.data?.pagoId ?? "");
        if (!NUMERO.test(numero) || !/^\d{1,20}$/.test(pagoId)) throw sinReintento("Datos inválidos");
        return extras.envios.mercadoEnvios(numero, pagoId);
      },
      // La compra pagada, a la API de conversiones de Meta (lo encola la API; sin configurar, se omite).
      conversion: async (t) => {
        if (!extras.conversiones) return { omitido: "sin META_PIXEL_ID o META_CAPI_TOKEN" };
        const numero = String(t.data?.numero ?? "");
        if (!NUMERO.test(numero)) throw sinReintento("Datos inválidos");
        return extras.conversiones.compra(numero);
      },
      // La compra pagada, a Google Analytics (Measurement Protocol; sin GA_API_SECRET, se omite).
      ga: async (t) => {
        if (!extras.compraGa) return { omitido: "sin GA_API_SECRET" };
        const numero = String(t.data?.numero ?? "");
        if (!NUMERO.test(numero)) throw sinReintento("Datos inválidos");
        return extras.compraGa.compra(numero);
      },
      // Venta pagada de la tienda: al grupo de WhatsApp de los empleados (lo encola la API).
      empleados: async (t) => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        const numero = String(t.data?.numero ?? "");
        if (!NUMERO.test(numero)) throw sinReintento("Datos inválidos");
        return extras.envios.avisarEmpleados(numero);
      },
      // Un aviso por WhatsApp: «pago recibido» (lo encola la API) o el que se manda a mano desde la ficha del pedido.
      avisar: async (t) => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        const numero = String(t.data?.numero ?? "");
        const tipo = String(t.data?.tipo ?? "");
        if (!NUMERO.test(numero) || !TIPOS_AVISO.includes(tipo as TipoAviso)) throw sinReintento("Datos inválidos");
        const quien = typeof t.data?.quien === "string" ? t.data.quien.slice(0, 120) : null;
        return extras.envios.avisarPedido(numero, tipo as TipoAviso, quien);
      },
      // «Marcar entregado» del backoffice: cierra el envío y manda el aviso de entrega.
      entregado: async (t) => {
        if (!extras.envios) throw sinReintento("Envíos sin configurar");
        const numero = String(t.data?.numero ?? "");
        if (!NUMERO.test(numero)) throw sinReintento("Datos inválidos");
        const quien = typeof t.data?.quien === "string" ? t.data.quien.slice(0, 120) : null;
        return extras.envios.marcarEntregado(numero, quien);
      },
      preparar: async (t) => {
        if (!extras.api) throw sinReintento("Falta API_URL / INTERNO_TOKEN en el worker");
        const numero = String(t.data?.numero ?? "");
        if (!NUMERO.test(numero)) throw sinReintento("Datos inválidos");
        return extras.api(`/v1/interno/envios/${numero}/preparar`);
      },
    },
    pagos: {
      vencer: async () => {
        if (!extras.api) throw Object.assign(new Error("Falta API_URL / INTERNO_TOKEN en el worker"), { sinReintento: true });
        return extras.api("/v1/interno/vencer");
      },
      "conciliar-mp": async () => {
        if (!extras.api) throw Object.assign(new Error("Falta API_URL / INTERNO_TOKEN en el worker"), { sinReintento: true });
        return extras.api("/v1/interno/conciliar-mp");
      },
      "conciliar-transferencias": async () => {
        if (!extras.api) throw Object.assign(new Error("Falta API_URL / INTERNO_TOKEN en el worker"), { sinReintento: true });
        return extras.api("/v1/interno/conciliar-transferencias");
      },
    },
  };
}

export function crearProcesar(deps?: Dependencias, extras: Extras = {}) {
  const tabla = crearProcesadores(deps, extras);
  return async function procesar(cola: string, trabajo: Job) {
    const p = Object.hasOwn(tabla, cola) ? tabla[cola]?.[trabajo.name] : undefined;
    // Un trabajo desconocido falla sin reintentos: reintentarlo no lo va a arreglar.
    if (!p || !Object.hasOwn(tabla[cola]!, trabajo.name)) {
      throw Object.assign(new Error(`Trabajo desconocido: ${cola}/${trabajo.name}`), { sinReintento: true });
    }
    return p(trabajo);
  };
}

/* Sin dependencias: sólo el latido (lo usan las pruebas de la cola). */
export const procesar = crearProcesar();
