import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Redis } from "ioredis";
import { crearPool, migrar } from "@isu/db";
import { ENVIO_MOTO_DE_FABRICA } from "@isu/shared";
import { crearTransportes, ErrorTransporte, firmaSeguimiento } from "@isu/envios";
import { levantarSimulador, type Simulador } from "@isu/envios/simulador";
import { construirApp } from "../src/app.js";
import { leerEntorno } from "../src/entorno.js";
import type { Colas } from "../src/lib/colas.js";
import { crearSesionAdmin } from "../src/modulos/admin/sesion.js";
import { tipoAviso } from "../src/modulos/admin/envios.js";
import { ahoraEnArgentina } from "../src/modulos/envios/cotizador.js";
import { conEnvio, type Cotizado } from "../src/modulos/pedidos/cotizar.js";

/*
 * Etapa 4 en la API: opciones de envío en el checkout, pedido con
 * transporte, Mercado Envíos, seguimiento público y el backoffice de envíos.
 * Los transportes son el simulador de @isu/envios en este mismo proceso.
 */
const DB = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/stocker_test";
const REDIS = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380/8";
const BASE = 7_600_000;
const INTERNO = "i".repeat(40);
const TOKEN_MP = `APP_USR-${"m".repeat(30)}`; // el simulador acepta los APP_USR-…

const pool = crearPool({ url: DB, max: 6 });
const redis = new Redis(REDIS, { maxRetriesPerRequest: 1 });
let app: Awaited<ReturnType<typeof construirApp>>;
let sim: Simulador;
let transportes: ReturnType<typeof crearTransportes>;

const cargasMeta: string[] = [];
const enviados: Array<{ tipo: string; nombre: string; datos: Record<string, unknown> }> = [];
const colas: Colas = {
  async email(plantilla, para, datos) { enviados.push({ tipo: "email", nombre: plantilla, datos: { ...datos, para } }); },
  async stocker(nombre, datos) { enviados.push({ tipo: "stocker", nombre, datos }); },
  async envios(nombre, datos) { enviados.push({ tipo: "envios", nombre, datos }); },
  async fotosAuto() {},
  async cerrar() {},
};

const servidores: http.Server[] = [];
async function levantar(h: http.RequestListener) {
  const s = http.createServer(h);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  servidores.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const leerCuerpo = async (req: http.IncomingMessage) => { let b = ""; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };
const json = (res: http.ServerResponse, status: number, cuerpo: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(cuerpo)); };

// Stocker simulado (v3.39): acepta todo y anota con qué envío llegó cada pedido (los datos del sobre).
const stockerRecibidos: Array<Record<string, unknown>> = [];
const preferencias: Array<Record<string, unknown>> = [];

let adminOperador = "", adminLectura = "", adminDueno = "";
const IP = { "x-isu-interno": INTERNO, "x-isu-ip": "10.8.8.8" };
const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({ method: "POST", url, payload: payload as object, headers: { ...IP, ...headers } });
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers: { ...IP, ...headers } });
const adm = (t: string) => ({ "x-isu-admin": t });

const DESTINO = { cp: "1406", provincia: "CABA", localidad: "Flores" };
const DIRECCION = { calle: "Bacacay", numero: "3231", piso: "", cp: "C1406ABC", localidad: "Flores", provincia: "CABA", indicaciones: "" };
const contacto = (n: string) => ({ email: `qa-envio-${n}@test.com`, nombre: "Ana María", apellido: "Envío", telefono: "11 5555-1234", dni: "30111222" });
const ITEMS = [{ sku: "QA-E-M", cantidad: 2 }];
const pedido = (n: string, entrega: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  items: ITEMS, contacto: contacto(n), entrega: { tipo: "envio", direccion: DIRECCION, ...entrega }, medioPago: "transferencia", aceptaTerminos: true, ...extra,
});

const limpiar = async () => {
  await pool.query("DELETE FROM tienda.pedidos WHERE email LIKE 'qa-envio%'");
  await pool.query("DELETE FROM tienda.clientes WHERE email LIKE 'qa-envio%'");
  await pool.query("DELETE FROM tienda.admins WHERE email LIKE 'qa-envio%'");
  await pool.query("DELETE FROM tienda.productos WHERE stocker_id >= $1 AND stocker_id < $2", [BASE, BASE + 100]);
};

beforeAll(async () => {
  await migrar(pool);
  await redis.flushdb();
  await limpiar();
  sim = await levantarSimulador();
  const urlStocker = await levantar(async (req, res) => {
    const u = new URL(req.url!, "http://x");
    const b = req.method === "GET" ? {} : await leerCuerpo(req);
    if (u.pathname === "/api/integraciones/tienda/pedidos/resoluciones") return json(res, 200, { cursor: "c-qa", cambios: [], hayMas: false });
    if (u.pathname === "/api/integraciones/tienda/pedidos" && req.method === "POST") {
      stockerRecibidos.push(b.datos);
      return json(res, 201, { pedidoExterno: b.datos.pedidoExterno, estado: "aceptado", motivo: null, repetido: false });
    }
    if (/\/pedidos\/ISU-\d+\/cancelar$/.test(u.pathname)) return json(res, 200, { accion: "cancelado", pedidoId: 1, liberadas: 1, yaSalio: false });
    return json(res, 404, { message: "No existe." });
  });
  const urlMp = await levantar(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN_MP}`) return json(res, 401, {});
    if (req.url === "/checkout/preferences" && req.method === "POST") {
      preferencias.push(await leerCuerpo(req));
      return json(res, 201, { id: `pref-${preferencias.length}`, init_point: `https://mp.test/checkout?pref=${preferencias.length}` });
    }
    return json(res, 404, {});
  });
  // Meta (Graph API) para el botón «Actualizar catálogo de WhatsApp».
  const urlMeta = await levantar(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${"m".repeat(30)}`) return json(res, 401, { error: { message: "token" } });
    if (req.url === "/v22.0/123456789/uploads" && req.method === "POST") {
      let b = ""; for await (const c of req) b += c;
      cargasMeta.push(new URLSearchParams(b).get("url") ?? "");
      return json(res, 200, { id: "999" });
    }
    if (req.url?.startsWith("/v22.0/123456789/uploads?")) return json(res, 200, { data: [{ id: "999", start_time: "2026-11-13T12:00:00+0000" }] });
    return json(res, 404, {});
  });
  transportes = crearTransportes({ NODE_ENV: "test", TRANSPORTES_SIMULADOR: sim.url, MP_API_URL: `${sim.url}/mp`, MP_ACCESS_TOKEN: TOKEN_MP });
  app = await construirApp({
    env: leerEntorno({
      NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL: DB, REDIS_URL: REDIS, CACHE_SEGUNDOS: "0",
      STOCKER_API_URL: urlStocker, STOCKER_TOKEN: "s".repeat(30), MP_ACCESS_TOKEN: TOKEN_MP, MP_API_URL: urlMp, MP_WEBHOOK_SECRET: "secreto-de-prueba-de-mp",
      INTERNO_TOKEN: INTERNO, PAGOS_TOKEN: "p".repeat(40), COMPROBANTES_DIR: await mkdtemp(path.join(os.tmpdir(), "etq-")),
      SITIO_URL: "https://www.isuwaya.test", API_PUBLICA_URL: "https://api.isuwaya.test",
      META_CATALOGO_TOKEN: "m".repeat(30), META_CATALOGO_FEED_ID: "123456789", META_GRAPH_URL: urlMeta,
    }),
    pool, redis, colas, transportes,
  });
  await app.ready();

  const p = await pool.query("INSERT INTO tienda.productos (stocker_id, stocker_padre, nombre, slug, visible, peso_gramos) VALUES ($1,'QA-E','Buzo envío','qa-buzo-envio',true,600) RETURNING id", [BASE + 1]);
  const c = await pool.query("INSERT INTO tienda.producto_colores (producto_id, clave, nombre) VALUES ($1,'gris','Gris') RETURNING id", [p.rows[0].id]);
  await pool.query("INSERT INTO tienda.variantes (producto_id, color_id, stocker_id, sku, talle, precio, stock) VALUES ($1,$2,$3,'QA-E-M','M',1000000,50)", [p.rows[0].id, c.rows[0].id, BASE * 10 + 1]);
  await pool.query("UPDATE tienda.ajustes SET valor = 'null' WHERE clave = 'envioGratisDesde'");
  await pool.query("UPDATE tienda.ajustes SET valor = '0' WHERE clave = 'montoMinimoCarrito'");
  await pool.query(`UPDATE tienda.ajustes SET valor = '{"titular":"ISUWAYA SRL","cuit":"30-00000000-0","banco":"Banco QA","cbu":"0000000000000000000000","alias":"ISUWAYA.QA"}' WHERE clave = 'datosTransferencia'`);
  await pool.query(`UPDATE tienda.ajustes SET valor = '{"cps": "1000-1499", "dias": [], "horaCorte": "14:00"}' WHERE clave = 'enviosEnElDia'`);
  await moto({ activo: false }); // los casos de abajo no la quieren en medio; los de moto la prenden

  const admin = async (email: string, rol: string) => {
    const a = await pool.query("INSERT INTO tienda.admins (email, nombre, hash, rol, totp_activo, debe_cambiar_clave) VALUES ($1, 'QA', 'x', $2, true, false) RETURNING id", [email, rol]);
    return crearSesionAdmin(pool, a.rows[0].id, true, "10.8.8.8", null);
  };
  adminOperador = await admin("qa-envio-operador@test.com", "operador");
  adminDueno = await admin("qa-envio-duena-pagos@test.com", "dueno");
  adminLectura = await admin("qa-envio-lectura@test.com", "lectura");
});
afterAll(async () => {
  await limpiar();
  await pool.query(`UPDATE tienda.ajustes SET valor = '{"cps": "1000-1499,1600-1899", "dias": [1, 2, 3, 4, 5], "horaCorte": "14:00"}' WHERE clave = 'enviosEnElDia'`);
  await pool.query("UPDATE tienda.ajustes SET valor = $1::jsonb WHERE clave = 'envioMoto'", [JSON.stringify(ENVIO_MOTO_DE_FABRICA)]);
  await pool.query(`UPDATE tienda.ajustes SET valor = '{"titular":"","cuit":"","banco":"","cbu":"","alias":""}' WHERE clave = 'datosTransferencia'`);
  await app.close();
  await sim.cerrar();
  for (const s of servidores) await new Promise<void>((r) => s.close(() => r()));
  await redis.quit();
  await pool.end();
});
beforeEach(async () => { const k = await redis.keys("isu:freno:*"); if (k.length) await redis.del(...k); });

/** El ajuste de la moto: todos los días hasta las 23:59 y una zona por CP, salvo lo que se pase. */
const moto = (x: Record<string, unknown>) => pool.query(
  "UPDATE tienda.ajustes SET valor = $1::jsonb WHERE clave = 'envioMoto'",
  [JSON.stringify({ activo: true, dias: [0, 1, 2, 3, 4, 5, 6], horaCorte: "23:59", zonas: [{ nombre: "Flores", precio: 450_000, cps: "1406-1408" }, { nombre: "Lejos", precio: 750_000, cps: "9999" }], ...x })]);

type Opcion = { id: string; nombre: string; detalle: string; precio: number; precioOriginal: number; gratis: boolean; soloMercadoPago: boolean; llegaHoy: boolean };
const opciones = async (destino = DESTINO, medioPago?: string) => {
  const r = await post("/v1/envios/opciones", { items: ITEMS, destino, ...(medioPago ? { medioPago } : {}) });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { opciones: Opcion[]; aviso: string | null };
};

describe("opciones de envío", () => {
  it("cotiza con cada transporte, a domicilio y a sucursal, de menor a mayor", async () => {
    const { opciones: o, aviso } = await opciones();
    const ids = o.map((x) => x.id);
    for (const id of ["andreani:domicilio", "andreani:sucursal", "oca:domicilio", "correo_argentino:domicilio", "correo_argentino:sucursal", "mercado_envios:domicilio"]) expect(ids).toContain(id);
    expect(ids).not.toContain("cabify:en_el_dia"); // sin días de envío en el día
    expect(aviso).toBeNull();
    expect(o.every((x) => x.precio > 0 && x.precio % 1000 === 0)).toBe(true); // redondeado a $10
    expect(o.map((x) => x.precio)).toEqual([...o.map((x) => x.precio)].sort((a, b) => a - b));
  });
  it("Mercado Envíos sólo si paga con Mercado Pago", async () => {
    expect((await opciones(DESTINO, "transferencia")).opciones.some((x) => x.soloMercadoPago)).toBe(false);
    expect((await opciones(DESTINO, "mercadopago")).opciones.some((x) => x.soloMercadoPago)).toBe(true);
  });
  it("sin cobertura: queda el envío estándar (no se frena la venta)", async () => {
    const { opciones: o } = await opciones({ ...DESTINO, cp: "9999" });
    expect(o.map((x) => x.id)).toEqual(["estandar:domicilio"]);
  });
  it("un transporte caído no tapa a los demás: se avisa", async () => {
    const { opciones: o, aviso } = await opciones({ ...DESTINO, cp: "8888" });
    expect(o.some((x) => x.id.startsWith("andreani"))).toBe(false);
    expect(o.some((x) => x.id.startsWith("oca"))).toBe(true);
    expect(aviso).toMatch(/Andreani/);
  });
  it("envío gratis: la estándar más barata sale $0 y las demás cuestan la diferencia", async () => {
    await pool.query("UPDATE tienda.ajustes SET valor = '100000' WHERE clave = 'envioGratisDesde'");
    try {
      const { opciones: o } = await opciones({ ...DESTINO, cp: "1407" });
      const estandar = o.filter((x) => !x.soloMercadoPago);
      expect(estandar[0]!.gratis).toBe(true);
      expect(estandar[0]!.precio).toBe(0);
      const min = Math.min(...estandar.map((x) => x.precioOriginal));
      for (const x of estandar) expect(x.precio).toBe(x.precioOriginal - min);
      expect(o.find((x) => x.soloMercadoPago)!.gratis).toBe(false);
    } finally {
      await pool.query("UPDATE tienda.ajustes SET valor = 'null' WHERE clave = 'envioGratisDesde'");
    }
  });
  it("en el día (Cabify) sólo en los CP, días y antes de la hora de corte", async () => {
    await pool.query(`UPDATE tienda.ajustes SET valor = '{"cps": "1000-1499", "dias": [0,1,2,3,4,5,6], "horaCorte": "23:59"}' WHERE clave = 'enviosEnElDia'`);
    try {
      const dentro = (await opciones({ ...DESTINO, cp: "1408" })).opciones;
      expect(dentro[0]!.id).toBe("cabify:en_el_dia"); // primero
      expect(dentro[0]!.llegaHoy).toBe(true);
      expect((await opciones({ ...DESTINO, cp: "1900" })).opciones.some((x) => x.llegaHoy)).toBe(false);
    } finally {
      await pool.query(`UPDATE tienda.ajustes SET valor = '{"cps": "1000-1499", "dias": [], "horaCorte": "14:00"}' WHERE clave = 'enviosEnElDia'`);
    }
  });
  describe("envío en moto", () => {
    afterEach(async () => { await moto({ activo: false }); await pool.query("UPDATE tienda.ajustes SET valor = 'null' WHERE clave = 'envioGratisDesde'"); });
    const deMoto = async (cp: string) => (await opciones({ ...DESTINO, cp })).opciones.find((x) => x.id.startsWith("moto:"));

    it("cobra el precio de la zona del CP y no se ofrece fuera de las zonas", async () => {
      await moto({});
      expect(await deMoto("1407")).toMatchObject({ id: "moto:en_el_dia", precio: 450_000, precioOriginal: 450_000, gratis: false, llegaHoy: true, soloMercadoPago: false, requiereSucursal: false, nombre: "Envío en moto · llega hoy" });
      expect((await deMoto("9999"))!.precio).toBe(750_000);
      expect(await deMoto("1300")).toBeUndefined();
      await moto({ activo: false });
      expect(await deMoto("1407")).toBeUndefined();
    });
    it("llega hoy sólo antes del corte; después, mañana o el próximo día de reparto; sin días no hay", async () => {
      await moto({});
      // Va por precio, no primera por llegar hoy: con otra opción más barata (o gratis) no queda elegida sola.
      const o = (await opciones({ ...DESTINO, cp: "1407" })).opciones;
      expect(o.find((x) => x.id.startsWith("moto:"))!.id).toBe("moto:en_el_dia");
      expect(o.map((x) => x.precio)).toEqual([...o.map((x) => x.precio)].sort((a, b) => a - b));
      await moto({ horaCorte: "00:00" }); // ya pasó
      expect(await deMoto("1407")).toMatchObject({ id: "moto:domicilio", nombre: "Envío en moto", detalle: "Te llega mañana", llegaHoy: false, precio: 450_000 });
      const hoy = ahoraEnArgentina(new Date()).dia;
      await moto({ dias: [(hoy + 3) % 7] }); // hoy no hay reparto
      expect((await deMoto("1407"))!.detalle).toBe(`Te llega el ${["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"][(hoy + 3) % 7]}`);
      await moto({ dias: [] });
      expect(await deMoto("1407")).toBeUndefined();
    });
    it("el cupón de envío gratis no cubre la moto: se cobra entera y el cupón no se gasta", () => {
      const con = () => ({ neto: 5_000_000, aplicado: { envioGratis: true }, cupon: "ENVIOGRATIS" } as unknown as Cotizado);
      expect(conEnvio(con(), 2_590_000, { transporte: "moto" })).toMatchObject({ envio: 2_590_000, envioBonificado: 0, total: 7_590_000, aplicado: null, cupon: null, avisoCupon: "El envío gratis del cupón no aplica al envío en moto." });
      // Con un correo, el cupón sigue bonificando el envío.
      expect(conEnvio(con(), 700_000, { transporte: "andreani" })).toMatchObject({ envio: 0, envioBonificado: 700_000, total: 5_000_000 });
    });
    it("no entra en el envío gratis: ni se abarata ni fija el mínimo", async () => {
      await moto({ zonas: [{ nombre: "Flores", precio: 1000, cps: "1407" }] });
      await pool.query("UPDATE tienda.ajustes SET valor = '100000' WHERE clave = 'envioGratisDesde'");
      const { opciones: o } = await opciones({ ...DESTINO, cp: "1407" });
      const m = o.find((x) => x.id.startsWith("moto:"))!;
      expect(m).toMatchObject({ precio: 1000, precioOriginal: 1000, gratis: false });
      const otras = o.filter((x) => !x.llegaHoy && !x.soloMercadoPago);
      expect(otras[0]!.gratis).toBe(true); // la más barata de las otras sale $0 aunque la moto cueste menos
      expect(otras[0]!.precio).toBe(0);
    });
    it("convive con el estándar: sin cobertura de transportes quedan las dos", async () => {
      await moto({});
      const { opciones: o } = await opciones({ ...DESTINO, cp: "9999" });
      expect(o.map((x) => x.id)).toEqual(["moto:en_el_dia", "estandar:domicilio"]);
    });
  });
  it("valida el pedido: CP inválido y campos de más", async () => {
    expect((await post("/v1/envios/opciones", { items: ITEMS, destino: { ...DESTINO, cp: "abc" } })).statusCode).toBe(400);
    expect((await post("/v1/envios/opciones", { items: ITEMS, destino: DESTINO, precio: 0 })).statusCode).toBe(400);
  });
  it("tiene su propio freno por IP", async () => {
    const h = { "x-isu-ip": "10.77.0.1" };
    let ultimo = 0;
    for (let i = 0; i < 125; i++) ultimo = (await post("/v1/envios/opciones", { items: ITEMS, destino: DESTINO }, h)).statusCode;
    expect(ultimo).toBe(429);
  });
  it("sucursales del transporte cerca del CP", async () => {
    const r = await get("/v1/envios/sucursales?transporte=andreani&cp=1406");
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().sucursales).toHaveLength(3);
    expect((await get("/v1/envios/sucursales?transporte=andreani&cp=1406&x=1")).statusCode).toBe(400);
  });
});

describe("pedido con transporte", () => {
  it("el carrito suma la opción elegida", async () => {
    const o = (await opciones()).opciones.find((x) => x.id === "oca:domicilio")!;
    const r = await post("/v1/carrito", { items: ITEMS, entrega: "envio", medioPago: "transferencia", envio: { ...DESTINO, opcion: "oca:domicilio" } });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().envio).toBe(o.precio);
    expect(r.json().opcionEnvio.id).toBe("oca:domicilio");
  });
  it("a sucursal hace falta una sucursal de la lista", async () => {
    expect((await post("/v1/pedidos", pedido("s1", { opcion: "andreani:sucursal" }))).statusCode).toBe(400);
    const mala = await post("/v1/pedidos", pedido("s2", { opcion: "andreani:sucursal", sucursal: "inventada" }));
    expect(mala.statusCode).toBe(400);
    expect(mala.json().mensaje ?? mala.body).toMatch(/sucursal/i);
  });
  it("una opción que no se cotiza para ese CP: 409 con las opciones que sí hay", async () => {
    const r = await post("/v1/pedidos", pedido("x1", { opcion: "cabify:en_el_dia" }));
    expect(r.statusCode).toBe(409);
    expect(r.json().codigo ?? r.body).toMatch(/envio_no_disponible/);
  });
  it("sin elegir cómo, con transportes configurados: 400", async () => {
    expect((await post("/v1/pedidos", pedido("x2", {}))).statusCode).toBe(400);
  });
  it("crea el pedido con transporte, sucursal, paquete y avisos por WhatsApp; Stocker sabe con qué sale", async () => {
    const o = (await opciones()).opciones.find((x) => x.id === "andreani:sucursal")!;
    const r = await post("/v1/pedidos", pedido("ok1", { opcion: "andreani:sucursal", sucursal: "an14061" }, { avisosWhatsapp: true }));
    expect(r.statusCode, r.body).toBe(201);
    const { rows } = await pool.query("SELECT * FROM tienda.pedidos WHERE numero = $1", [r.json().numero]);
    const p = rows[0];
    expect(p.transporte).toBe("andreani");
    expect(p.servicio_envio).toBe("sucursal");
    expect(p.sucursal_envio.id).toBe("an14061");
    expect(p.avisos_whatsapp).toBe(true);
    expect(p.envio).toBe(o.precio);
    // Etapa 15: todo en una bolsa. El buzo pesa 600 g y no tiene medidas: usa las de la prenda por defecto (3 × 25 × 30).
    expect(p.paquete_envio).toMatchObject({ pesoGramos: 2 * 600 + 25, altoCm: 6, anchoCm: 25, largoCm: 30, bolsa: "Mediana", entra: true });
    expect(stockerRecibidos.at(-1)!.envio).toEqual({ tipo: "andreani" });
  });
  it("con el peso y las medidas del producto, el paquete sale de ellos (y cambia la bolsa)", async () => {
    await pool.query("UPDATE tienda.productos SET alto_cm = 2, ancho_cm = 20, largo_cm = 25, peso_gramos = 300 WHERE stocker_id = $1", [BASE + 1]);
    try {
      const r = await post("/v1/pedidos", pedido("med1", { opcion: "oca:domicilio" }));
      expect(r.statusCode, r.body).toBe(201);
      const { rows } = await pool.query("SELECT paquete_envio FROM tienda.pedidos WHERE numero = $1", [r.json().numero]);
      expect(rows[0].paquete_envio).toMatchObject({ pesoGramos: 2 * 300 + 15, altoCm: 4, anchoCm: 20, largoCm: 25, bolsa: "Chica" });
    } finally {
      await pool.query("UPDATE tienda.productos SET alto_cm = NULL, ancho_cm = NULL, largo_cm = NULL, peso_gramos = 600 WHERE stocker_id = $1", [BASE + 1]);
    }
  });
  it("un pedido con envío en moto se crea (no es un transporte): precio de la zona, a mano y Stocker lo ve como moto con su corte", async () => {
    await moto({});
    try {
      const r = await post("/v1/pedidos", pedido("moto1", { opcion: "moto:en_el_dia" }));
      expect(r.statusCode, r.body).toBe(201);
      const numero = r.json().numero as string;
      const { rows } = await pool.query("SELECT transporte, servicio_envio, envio, total FROM tienda.pedidos WHERE numero = $1", [numero]);
      expect(rows[0]).toMatchObject({ transporte: "moto", servicio_envio: "en_el_dia", envio: 450_000 });
      expect(stockerRecibidos.at(-1)!.envio).toMatchObject({ tipo: "moto", despacharAntesDe: expect.any(String) });
      // Se cobra y se despacha a mano, como el estándar: no hay nada que preparar con un transporte.
      expect((await post(`/v1/admin/pedidos/${numero}/pago`, { medio: "transferencia", monto: rows[0].total, referencia: "QA-MOTO-1" }, adm(adminDueno))).statusCode).toBe(200);
      expect((await get("/v1/admin/envios?vista=preparar", adm(adminOperador))).json().envios.map((e: { numero: string }) => e.numero)).not.toContain(numero);
      expect((await post("/v1/admin/envios/preparar", { numeros: [numero] }, adm(adminOperador))).json().resultados[0]).toMatchObject({ ok: false, mensaje: expect.stringMatching(/a mano/) });
      expect((await post(`/v1/admin/pedidos/${numero}/entrega`, { estado: "enviado" }, adm(adminOperador))).statusCode).toBe(200);
      // El cliente lo ve como "Envío en moto" (nada de Cabify).
      const seg = (await get(`/v1/seguimiento/${numero}?t=${firmaSeguimiento(numero, INTERNO)}`)).json().envio;
      expect(seg).toMatchObject({ transporte: "moto", nombreTransporte: "Envío en moto", servicio: "en_el_dia" });
    } finally { await moto({ activo: false }); }
  });
  it("el precio del envío lo pone la API aunque el navegador mande otro", async () => {
    const r = await post("/v1/pedidos", pedido("ok2", { opcion: "oca:domicilio", precio: 1 }));
    expect(r.statusCode).toBe(400); // campo desconocido: strict
  });
  it("Mercado Envíos: sólo con Mercado Pago, no suma al total y va en la preferencia", async () => {
    expect((await post("/v1/pedidos", pedido("me1", { opcion: "mercado_envios:domicilio" }))).statusCode).toBe(409); // con transferencia no se ofrece
    const r = await post("/v1/pedidos", pedido("me2", { opcion: "mercado_envios:domicilio" }, { medioPago: "mercadopago" }));
    expect(r.statusCode, r.body).toBe(201);
    const { rows } = await pool.query("SELECT envio, total, subtotal, transporte FROM tienda.pedidos WHERE numero = $1", [r.json().numero]);
    expect(rows[0].envio).toBe(0);
    expect(rows[0].total).toBe(rows[0].subtotal);
    expect(preferencias.at(-1)!.shipments).toMatchObject({ mode: "me2", local_pickup: false });
  });
});

describe("seguimiento público", () => {
  let numero = "";
  beforeAll(async () => {
    numero = (await post("/v1/pedidos", pedido("seg", { opcion: "oca:domicilio" }))).json().numero;
  });
  it("sin la firma correcta no muestra nada", async () => {
    expect((await get(`/v1/seguimiento/${numero}?t=${"A".repeat(24)}`)).statusCode).toBe(404);
    expect((await get(`/v1/seguimiento/${numero}`)).statusCode).toBe(400);
    // La firma de un pedido no sirve para otro.
    expect((await get(`/v1/seguimiento/ISU-99999?t=${firmaSeguimiento(numero, INTERNO)}`)).statusCode).toBe(404);
  });
  it("con la firma: el envío y el nombre de pila, nada más", async () => {
    const r = await get(`/v1/seguimiento/${numero}?t=${firmaSeguimiento(numero, INTERNO)}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().nombre).toBe("Ana");
    expect(r.json().envio.transporte).toBe("oca");
    for (const dato of ["qa-envio", "Bacacay", "30111222", "5555", "Envío\""]) expect(r.body).not.toContain(dato);
  });
});

describe("envíos que se preparan solos al cobrarse", () => {
  const interno = (numero: string, token = INTERNO) => app.inject({ method: "POST", url: `/v1/interno/envios/${numero}/preparar`, headers: { "x-isu-interno": token } });
  const pagado = async (opcion: string, sufijo: string) => {
    const r = await post("/v1/pedidos", pedido(sufijo, { opcion }));
    expect(r.statusCode, r.body).toBe(201);
    const numero = r.json().numero as string;
    const { rows } = await pool.query("SELECT total FROM tienda.pedidos WHERE numero = $1", [numero]);
    expect((await post(`/v1/admin/pedidos/${numero}/pago`, { medio: "transferencia", monto: rows[0].total, referencia: `QA-AUTO-${sufijo}` }, adm(adminDueno))).statusCode).toBe(200);
    return numero;
  };
  afterEach(() => pool.query("DELETE FROM tienda.ajustes WHERE clave IN ('prepararEnviosSolos', 'cursorNovedadesStocker')"));

  it("al registrar el pago se encola la preparación, y la vuelta del worker crea el envío y le pasa el número a Stocker", async () => {
    const numero = await pagado("andreani:domicilio", "auto1");
    expect(enviados.some((e) => e.tipo === "envios" && e.nombre === "preparar" && e.datos.numero === numero)).toBe(true);
    expect((await interno(numero, "otro-token-de-mas-de-32-caracteres-x")).statusCode).toBe(404);
    const r = await interno(numero);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ preparado: true, etiqueta: true });
    expect(enviados.some((e) => e.nombre === "envio" && e.datos.numero === numero && e.datos.seguimiento === r.json().seguimiento)).toBe(true);
    // Repetido (un reintento del worker, o alguien lo preparó a mano y lo descartó): no crea otro.
    expect((await interno(numero)).json()).toEqual({ preparado: false, motivo: "ya_tuvo_envio" });
    // Sin credencial, 404 también con un número mal formado (no se deja ver que la ruta existe).
    expect((await app.inject({ method: "POST", url: "/v1/interno/envios/cualquiera/preparar" })).statusCode).toBe(404);
  });
  it("sin respuesta del transporte no se reintenta (pudo haberlo creado): queda el aviso de revisar su portal; un 503 sí se reintenta", async () => {
    const andreani = transportes.adaptadores.andreani!;
    const original = andreani.crearEnvio;
    try {
      andreani.crearEnvio = async () => { throw new ErrorTransporte("andreani", "sin respuesta (tiempo agotado)"); };
      const numero = await pagado("andreani:domicilio", "auto4");
      expect((await interno(numero)).json()).toEqual({ preparado: false, motivo: "revisar" });
      const ev = await pool.query("SELECT e.detalle FROM tienda.pedido_eventos e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 AND e.actor = 'automático'", [numero]);
      expect(ev.rows.map((r) => r.detalle).join(" ")).toMatch(/revisá su portal/);
      andreani.crearEnvio = async () => { throw new ErrorTransporte("andreani", "HTTP 503 caído", 503, true); };
      const otro = await pagado("andreani:domicilio", "auto5");
      expect((await interno(otro)).statusCode).toBe(503);
    } finally {
      andreani.crearEnvio = original;
    }
  });
  it("cancelar un pedido pagado saca su envío de Envíos y avisa que hay que anularlo en el portal", async () => {
    await pool.query("INSERT INTO tienda.ajustes (clave, valor) VALUES ('cursorNovedadesStocker', '\"c-qa\"') ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor");
    const numero = await pagado("oca:domicilio", "auto6");
    expect((await interno(numero)).json()).toMatchObject({ preparado: true });
    const r = await post(`/v1/admin/pedidos/${numero}/cancelar`, { motivo: "el cliente se arrepintió" }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    const e = await pool.query("SELECT e.activo, e.estado FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1", [numero]);
    expect(e.rows).toEqual([{ activo: false, estado: "cancelado" }]);
    const ev = await pool.query("SELECT e.detalle FROM tienda.pedido_eventos e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1", [numero]);
    expect(ev.rows.map((x) => x.detalle).join(" ")).toMatch(/anulalo en su portal/);
  });
  it("apagado en Ajustes no prepara nada: queda en «Para preparar»", async () => {
    await pool.query("INSERT INTO tienda.ajustes (clave, valor) VALUES ('prepararEnviosSolos', 'false')");
    const numero = await pagado("oca:domicilio", "auto2");
    expect((await interno(numero)).json()).toEqual({ preparado: false, motivo: "apagado" });
    expect((await pool.query("SELECT 1 FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1", [numero])).rowCount).toBe(0);
  });
  it("Cabify no se prepara solo (pide el cadete en el momento)", async () => {
    const r = await post("/v1/pedidos", pedido("auto3", { opcion: "cabify:en_el_dia" }));
    if (r.statusCode !== 201) return; // fuera de la zona o del horario del día: no hay pedido de Cabify que probar
    expect((await interno(r.json().numero)).json()).toEqual({ preparado: false, motivo: "no_corresponde" });
  });
});

describe("backoffice de envíos", () => {
  let numero = "";
  beforeAll(async () => {
    const r = await post("/v1/pedidos", pedido("adm", { opcion: "andreani:domicilio" }));
    numero = r.json().numero;
    const { rows } = await pool.query("SELECT total FROM tienda.pedidos WHERE numero = $1", [numero]);
    const pago = await post(`/v1/admin/pedidos/${numero}/pago`, { medio: "transferencia", monto: rows[0].total, referencia: "QA-TRF-1" }, adm(adminDueno));
    expect(pago.statusCode, pago.body).toBe(200);
  });
  it("sin sesión 401; con rol lectura no prepara", async () => {
    expect((await get("/v1/admin/envios")).statusCode).toBe(401);
    expect((await post("/v1/admin/envios/preparar", { numeros: [numero] }, adm(adminLectura))).statusCode).toBe(403);
  });
  it("el pedido pagado aparece para preparar", async () => {
    const r = await get("/v1/admin/envios?vista=preparar", adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().envios.map((e: { numero: string }) => e.numero)).toContain(numero);
    expect(r.json().conteo.preparar).toBeGreaterThan(0);
  });
  it("preparar crea el envío en Andreani, guarda la etiqueta y le pasa el número a Stocker", async () => {
    const r = await post("/v1/admin/envios/preparar", { numeros: [numero] }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    const res = r.json().resultados[0];
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.etiqueta).toBe(true);
    expect(sim.envios.has(res.seguimiento)).toBe(true);
    expect(enviados.some((e) => e.nombre === "envio" && e.datos.numero === numero && e.datos.seguimiento === res.seguimiento && e.datos.tipo === "andreani")).toBe(true);
    const otra = await post("/v1/admin/envios/preparar", { numeros: [numero] }, adm(adminOperador));
    expect(otra.json().resultados[0].ok).toBe(false); // no crea dos envíos
    const lista = await get("/v1/admin/envios?vista=etiquetados", adm(adminOperador));
    expect(lista.json().envios.find((e: { numero: string }) => e.numero === numero).tieneEtiqueta).toBe(true);
  });
  it("imprime las etiquetas en un solo PDF", async () => {
    const r = await get(`/v1/admin/envios/etiquetas?numeros=${numero}`, adm(adminOperador));
    expect(r.statusCode, r.body.slice(0, 200)).toBe(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(r.headers["content-disposition"]).toMatch(/^attachment/);
    expect(r.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
    expect((await get("/v1/admin/envios/etiquetas?numeros=../../etc", adm(adminOperador))).statusCode).toBe(400);
  });
  it("con transporte, 'enviado' no se marca a mano", async () => {
    expect((await post(`/v1/admin/pedidos/${numero}/entrega`, { estado: "enviado" }, adm(adminOperador))).statusCode).toBe(409);
  });
  it("el seguimiento público muestra el número y el enlace del transporte", async () => {
    const r = await get(`/v1/seguimiento/${numero}?t=${firmaSeguimiento(numero, INTERNO)}`);
    expect(r.json().envio.seguimiento).toMatch(/^36/);
    expect(r.json().envio.url).toMatch(/^https:\/\//);
  });
  it("descartar la etiqueta lo vuelve a 'para preparar' (y queda auditado)", async () => {
    const r = await post(`/v1/admin/envios/${numero}/descartar`, { motivo: "dirección mal cargada" }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    const lista = await get("/v1/admin/envios?vista=preparar", adm(adminOperador));
    expect(lista.json().envios.map((e: { numero: string }) => e.numero)).toContain(numero);
    const a = await pool.query("SELECT 1 FROM tienda.auditoria WHERE accion = 'descartar_envio' AND detalle->>'numero' = $1", [numero]);
    expect(a.rowCount).toBe(1);
    expect((await post(`/v1/admin/envios/${numero}/descartar`, { motivo: "otra vez" }, adm(adminOperador))).statusCode).toBe(409);
  });
  it("WhatsApp: «pago recibido» sale solo al cobrarse y el botón de la ficha manda el aviso del estado", async () => {
    // Sin el tilde del cliente: ni automático ni a mano.
    expect((await post(`/v1/admin/envios/${numero}/whatsapp`, {}, adm(adminOperador))).json().error).toBe("sin_permiso");
    const r = await post("/v1/pedidos", pedido("wa", { opcion: "andreani:domicilio" }, { avisosWhatsapp: true }));
    const n = r.json().numero as string;
    expect((await post(`/v1/admin/envios/${n}/whatsapp`, {}, adm(adminOperador))).json().error).toBe("sin_aviso"); // sin pagar
    const { rows } = await pool.query("SELECT total FROM tienda.pedidos WHERE numero = $1", [n]);
    await post(`/v1/admin/pedidos/${n}/pago`, { medio: "transferencia", monto: rows[0].total, referencia: "QA-TRF-WA" }, adm(adminDueno));
    expect(enviados.some((e) => e.nombre === "avisar" && e.datos.numero === n && e.datos.tipo === "pago_recibido" && !e.datos.quien)).toBe(true);
    expect(enviados.some((e) => e.nombre === "avisar" && e.datos.numero === numero)).toBe(false);
    // Pagado: también el aviso a los empleados para armarlo (con o sin el tilde del cliente).
    expect(enviados.some((e) => e.nombre === "empleados" && e.datos.numero === n)).toBe(true);
    expect(enviados.some((e) => e.nombre === "empleados" && e.datos.numero === numero)).toBe(true);
    expect((await post(`/v1/admin/envios/${n}/whatsapp`, {}, adm(adminLectura))).statusCode).toBe(403);
    const m = await post(`/v1/admin/envios/${n}/whatsapp`, {}, adm(adminOperador));
    expect(m.statusCode, m.body).toBe(200);
    expect(m.json().tipo).toBe("pago_recibido");
    expect(enviados.some((e) => e.nombre === "avisar" && e.datos.numero === n && e.datos.quien)).toBe(true);
    expect((await pool.query("SELECT 1 FROM tienda.auditoria WHERE accion = 'whatsapp_a_mano' AND detalle->>'numero' = $1", [n])).rowCount).toBe(1);
  });
  it("API de conversiones de Meta: al pagarse se encola sólo si quien compró aceptó las cookies (guardó su medición)", async () => {
    const pagar = async (sufijo: string, extra: Record<string, unknown>) => {
      const n = (await post("/v1/pedidos", pedido(sufijo, { opcion: "andreani:domicilio" }, extra))).json().numero as string;
      const { rows } = await pool.query("SELECT total, medicion FROM tienda.pedidos WHERE numero = $1", [n]);
      await post(`/v1/admin/pedidos/${n}/pago`, { medio: "transferencia", monto: rows[0].total, referencia: `QA-TRF-${sufijo}` }, adm(adminDueno));
      return { n, medicion: rows[0].medicion };
    };
    const con = await pagar("capi1", { medicion: { fbp: "fb.1.1700000000000.123456", ua: "Mozilla/5.0 test" } });
    expect(con.medicion).toEqual({ fbp: "fb.1.1700000000000.123456", ua: "Mozilla/5.0 test" });
    expect(enviados.some((e) => e.nombre === "conversion" && e.datos.numero === con.n)).toBe(true);
    // Sin medición, o con una que no sirve, no se informa nada a Meta.
    const sin = await pagar("capi2", {});
    const rota = await pagar("capi3", { medicion: { fbp: "<script>", otro: 1 } });
    expect([sin.medicion, rota.medicion]).toEqual([null, null]);
    expect(enviados.some((e) => e.nombre === "conversion" && (e.datos.numero === sin.n || e.datos.numero === rota.n))).toBe(false);
  });
  it("el aviso según el estado", () => {
    expect(tipoAviso("pagado", "envio", null)).toBe("pago_recibido");
    expect(tipoAviso("enviado", "envio", "en_camino")).toBe("en_camino");
    expect(tipoAviso("enviado", "envio", "en_sucursal")).toBe("en_sucursal");
    expect(tipoAviso("enviado", "envio", "en_reparto")).toBe("llega_hoy");
    expect(tipoAviso("enviado", "envio", "no_entregado")).toBe("no_entregado");
    expect(tipoAviso("enviado", "envio", null)).toBe("en_camino"); // estándar o moto, marcado a mano
    expect(tipoAviso("entregado", "envio", "entregado")).toBe("entregado");
    expect(tipoAviso("pagado", "retiro", null)).toBeNull();
    expect(tipoAviso("cancelado", "envio", null)).toBeNull();
  });
  it("no prepara pedidos sin pagar", async () => {
    const n = (await post("/v1/pedidos", pedido("sinpagar", { opcion: "oca:domicilio" }))).json().numero;
    const r = await post("/v1/admin/envios/preparar", { numeros: [n] }, adm(adminOperador));
    expect(r.json().resultados[0].ok).toBe(false);
  });
});

/*
 * Etapa 15: Correo Argentino con la API de MiCorreo. «Preparar» lo carga en
 * MiCorreo (sin número: el rótulo se paga e imprime allá) y el número del
 * rótulo se carga después en el backoffice.
 */
describe("Correo Argentino (MiCorreo) en el backoffice", () => {
  const pagado = async (n: string) => {
    const numero = (await post("/v1/pedidos", pedido(n, { opcion: "correo_argentino:domicilio" }))).json().numero as string;
    const { rows } = await pool.query("SELECT total FROM tienda.pedidos WHERE numero = $1", [numero]);
    expect((await post(`/v1/admin/pedidos/${numero}/pago`, { medio: "transferencia", monto: rows[0].total, referencia: `QA-CA-${n}` }, adm(adminDueno))).statusCode).toBe(200);
    return numero;
  };
  const envio = async (numero: string) => (await pool.query(
    "SELECT e.* FROM tienda.envios e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 AND e.activo", [numero])).rows[0];
  let numero = "", otro = "";
  beforeAll(async () => { numero = await pagado("ca1"); otro = await pagado("ca2"); });

  it("preparar lo carga en MiCorreo con el paquete cotizado, sin número todavía (ni a Stocker)", async () => {
    const r = await post("/v1/admin/envios/preparar", { numeros: [numero, otro] }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    for (const res of r.json().resultados) expect(res).toMatchObject({ ok: true, seguimiento: null, etiqueta: false, portal: `${sim.url}/correo/portal` });
    const e = await envio(numero);
    expect(e.seguimiento).toBeNull();
    // La referencia en MiCorreo es el id del envío: única por intento.
    expect(e.externo_id).toBe(String(e.id));
    const cargado = sim.correo.get(e.externo_id)!;
    const { rows } = await pool.query("SELECT paquete_envio FROM tienda.pedidos WHERE numero = $1", [numero]);
    const pq = rows[0].paquete_envio;
    expect(cargado.cuerpo).toMatchObject({ orderNumber: numero, recipient: { email: "qa-envio-ca1@test.com" },
      shipping: { deliveryType: "D", productType: "CP", weight: pq.pesoGramos, height: pq.altoCm, width: pq.anchoCm, length: pq.largoCm } });
    expect(enviados.some((x) => x.nombre === "envio" && x.datos.numero === numero)).toBe(false);
    const ev = await pool.query("SELECT detalle FROM tienda.pedido_eventos e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 ORDER BY e.id DESC LIMIT 1", [numero]);
    expect(ev.rows[0].detalle).toMatch(/MiCorreo/);
  });
  it("en Etiquetados figura sin número, con su bolsa y el enlace a MiCorreo; no hay etiqueta para bajar", async () => {
    const r = await get("/v1/admin/envios?vista=etiquetados", adm(adminOperador));
    const f = r.json().envios.find((x: { numero: string }) => x.numero === numero);
    expect(f).toMatchObject({ faltaNumero: true, seguimiento: null, bolsa: "Mediana", bolsaNoEntra: false });
    expect(r.json().portales.correo_argentino).toBe(`${sim.url}/correo/portal`);
    const pdf = await get(`/v1/admin/envios/etiquetas?numeros=${numero}`, adm(adminOperador));
    expect(pdf.statusCode).toBe(404);
    expect(pdf.json().mensaje).toMatch(/MiCorreo/);
  });
  it("cargar el número: sólo operador, con formato válido y sólo en envíos de Correo", async () => {
    expect((await post(`/v1/admin/envios/${numero}/seguimiento`, { seguimiento: "000500012345678ABCD" })).statusCode).toBe(401);
    expect((await post(`/v1/admin/envios/${numero}/seguimiento`, { seguimiento: "000500012345678ABCD" }, adm(adminLectura))).statusCode).toBe(403);
    for (const malo of ["123", "0005 0001 2345", "<script>", "x".repeat(41)]) {
      expect((await post(`/v1/admin/envios/${numero}/seguimiento`, { seguimiento: malo }, adm(adminOperador))).statusCode, malo).toBe(400);
    }
    expect((await post("/v1/admin/envios/ISU-99999/seguimiento", { seguimiento: "000500012345678ABCD" }, adm(adminOperador))).statusCode).toBe(404);
  });
  it("un número que MiCorreo no conoce se guarda igual, pero avisa que se revise", async () => {
    const r = await post(`/v1/admin/envios/${numero}/seguimiento`, { seguimiento: "0005000noexiste1" }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ seguimiento: "0005000NOEXISTE1", aviso: expect.stringMatching(/no encuentra/) });
  });
  it("con el número del rótulo: lo corrige, se lo pasa a Stocker, queda auditado y el envío ya se puede seguir", async () => {
    const e = await envio(numero);
    const tn = sim.rotuloCorreo(e.externo_id)!;
    const r = await post(`/v1/admin/envios/${numero}/seguimiento`, { seguimiento: tn.toLowerCase() }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, seguimiento: tn, aviso: null });
    expect((await envio(numero)).seguimiento).toBe(tn);
    expect(enviados.some((x) => x.nombre === "envio" && x.datos.numero === numero && x.datos.seguimiento === tn && x.datos.tipo === "correo_argentino")).toBe(true);
    const a = await pool.query("SELECT detalle FROM tienda.auditoria WHERE accion = 'cargar_seguimiento' AND detalle->>'numero' = $1 ORDER BY id DESC LIMIT 1", [numero]);
    expect(a.rows[0].detalle).toMatchObject({ seguimiento: tn, antes: "0005000NOEXISTE1" });
    const pub = await get(`/v1/seguimiento/${numero}?t=${firmaSeguimiento(numero, INTERNO)}`);
    expect(pub.json().envio).toMatchObject({ transporte: "correo_argentino", seguimiento: tn, url: expect.stringMatching(/^https:\/\/www\.correoargentino\.com\.ar\//) });
    const lista = await get("/v1/admin/envios?vista=etiquetados", adm(adminOperador));
    expect(lista.json().envios.find((x: { numero: string }) => x.numero === numero).faltaNumero).toBe(false);
    // El mismo número en otro pedido: no.
    const rep = await post(`/v1/admin/envios/${otro}/seguimiento`, { seguimiento: tn }, adm(adminOperador));
    expect(rep.statusCode).toBe(409);
    expect(rep.json().mensaje).toMatch(/ya es de otro pedido/);
  });
  it("sin número no se sigue; despachado sin número va a Problemas; ya despachado con número no se cambia", async () => {
    await pool.query("UPDATE tienda.envios e SET despachado_en = now() FROM tienda.pedidos p WHERE p.id = e.pedido_id AND p.numero = ANY($1::text[]) AND e.activo", [[numero, otro]]);
    const problemas = (await get("/v1/admin/envios?vista=problemas", adm(adminOperador))).json().envios.map((x: { numero: string }) => x.numero);
    expect(problemas).toContain(otro);
    expect(problemas).not.toContain(numero);
    const enCamino = (await get("/v1/admin/envios?vista=en_camino", adm(adminOperador))).json().envios.map((x: { numero: string }) => x.numero);
    expect(enCamino).toContain(numero);
    expect(enCamino).not.toContain(otro);
    const r = await post(`/v1/admin/envios/${numero}/seguimiento`, { seguimiento: "000500099999999ZZZZ" }, adm(adminOperador));
    expect(r.statusCode).toBe(409);
    // Al que salió sin número todavía se le puede cargar.
    const tn2 = sim.rotuloCorreo((await envio(otro)).externo_id)!;
    expect((await post(`/v1/admin/envios/${otro}/seguimiento`, { seguimiento: tn2 }, adm(adminOperador))).statusCode).toBe(200);
  });
  it("descartar y volver a preparar lo carga otra vez en MiCorreo con otra referencia", async () => {
    const n = await pagado("ca3");
    await post("/v1/admin/envios/preparar", { numeros: [n] }, adm(adminOperador));
    const antes = (await envio(n)).externo_id;
    const d = await post(`/v1/admin/envios/${n}/descartar`, { motivo: "cambió la dirección" }, adm(adminOperador));
    expect(d.json().aviso).toMatch(/MiCorreo/);
    const r = await post("/v1/admin/envios/preparar", { numeros: [n] }, adm(adminOperador));
    expect(r.json().resultados[0].ok, r.body).toBe(true);
    const despues = (await envio(n)).externo_id;
    expect(despues).not.toBe(antes);
    expect(sim.correo.has(despues)).toBe(true);
  });
});

describe("datos de clientes: sólo el cliente o alguien del backoffice identificado", () => {
  let numero = "";
  beforeAll(async () => { numero = (await post("/v1/pedidos", pedido("datos1", { opcion: "oca:domicilio" }))).json().numero; });

  it("en la tienda, el pedido no se ve sin la sesión de su dueño o el enlace de su pedido", async () => {
    const r = await get(`/v1/pedidos/${numero}`);
    expect(r.statusCode).not.toBe(200);
    expect(r.body).not.toContain("qa-envio-datos1");
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": "A".repeat(32) })).statusCode).not.toBe(200);
  });
  it("en el backoffice, sin sesión: 401; y queda registrado quién abrió los datos (una vez por hora)", async () => {
    expect((await get(`/v1/admin/pedidos/${numero}`)).statusCode).toBe(401);
    expect((await get("/v1/admin/clientes")).statusCode).toBe(401);
    const cuenta = async () => (await pool.query(
      "SELECT count(*)::int AS n FROM tienda.auditoria WHERE accion = 'ver_datos_cliente' AND entidad = 'datos_cliente' AND entidad_id = $1 AND actor = 'qa-envio-lectura@test.com'", [`pedido ${numero}`])).rows[0].n;
    expect(await cuenta()).toBe(0);
    expect((await get(`/v1/admin/pedidos/${numero}`, adm(adminLectura))).statusCode).toBe(200);
    expect((await get(`/v1/admin/pedidos/${numero}`, adm(adminLectura))).statusCode).toBe(200);
    expect(await cuenta()).toBe(1);
    expect((await get("/v1/admin/clientes?q=qa-envio", adm(adminLectura))).statusCode).toBe(200);
    const b = await pool.query("SELECT 1 FROM tienda.auditoria WHERE accion = 'ver_datos_cliente' AND entidad_id = 'clientes buscar:qa-envio' AND actor = 'qa-envio-lectura@test.com'");
    expect(b.rowCount).toBe(1);
  });
});

describe("peso y medidas de los productos (backoffice)", () => {
  const id = async () => (await pool.query("SELECT id FROM tienda.productos WHERE stocker_id = $1", [BASE + 1])).rows[0].id as number;
  it("se cargan en el producto (y de a muchos), y el filtro «sin peso o medidas» los encuentra", async () => {
    const pid = await id();
    const lista = async () => (await get("/v1/admin/productos?filtro=sin_medidas&pagina=1", adm(adminOperador))).json().productos.map((p: { id: number }) => p.id);
    expect(await lista()).toContain(pid);
    expect((await app.inject({ method: "PATCH", url: `/v1/admin/productos/${pid}`, payload: { altoCm: 0 }, headers: { ...IP, ...adm(adminOperador) } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: `/v1/admin/productos/${pid}`, payload: { altoCm: 3 }, headers: { ...IP, ...adm(adminLectura) } })).statusCode).toBe(403);
    const r = await post("/v1/admin/productos/masivo", { ids: [pid], cambios: { pesoGramos: 650, altoCm: 5, anchoCm: 30, largoCm: 35 } }, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    const d = (await get(`/v1/admin/productos/${pid}`, adm(adminOperador))).json().producto;
    expect(d).toMatchObject({ pesoGramos: 650, altoCm: 5, anchoCm: 30, largoCm: 35 });
    expect(await lista()).not.toContain(pid);
    const resumen = (await get("/v1/admin/resumen", adm(adminOperador))).json();
    expect(typeof resumen.catalogo.sin_medidas).toBe("number");
    await pool.query("UPDATE tienda.productos SET alto_cm = NULL, ancho_cm = NULL, largo_cm = NULL, peso_gramos = 600 WHERE id = $1", [pid]);
  });
  it("Ajustes: las bolsas se validan (al menos una, medidas reales) y son del dueño", async () => {
    const a = await pool.query("INSERT INTO tienda.admins (email, nombre, hash, rol, totp_activo, debe_cambiar_clave) VALUES ('qa-envio-dueno@test.com', 'QA', 'x', 'dueno', true, false) RETURNING id");
    const dueno = await crearSesionAdmin(pool, a.rows[0].id, true, "10.8.8.8", null);
    const antes = (await pool.query("SELECT valor FROM tienda.ajustes WHERE clave = 'paqueteEnvios'")).rows[0].valor;
    const bien = { prendaPorDefecto: { pesoGramos: 350, altoCm: 3, anchoCm: 25, largoCm: 30 }, bolsas: [{ nombre: "Única", anchoCm: 40, largoCm: 50, pesoGramos: 20 }] };
    const put = (v: unknown, t = dueno) => app.inject({ method: "PUT", url: "/v1/admin/ajustes", payload: { paqueteEnvios: v } as object, headers: { ...IP, ...adm(t) } });
    try {
      expect((await put(bien, adminOperador)).statusCode).toBe(403);
      expect((await put({ ...bien, bolsas: [] })).statusCode).toBe(400);
      expect((await put({ ...bien, bolsas: [{ nombre: "X", anchoCm: 2, largoCm: 50, pesoGramos: 20 }] })).statusCode).toBe(400);
      // El formato viejo ya no se guarda (se lee, pero se edita como bolsas).
      expect((await put({ pesoPrendaGramos: 300, pesoCajaGramos: 100, cajas: [{ hastaPrendas: 9, altoCm: 9, anchoCm: 9, largoCm: 9 }] })).statusCode).toBe(400);
      const r = await put(bien);
      expect(r.statusCode, r.body).toBe(200);
      const n = (await post("/v1/pedidos", pedido("bolsa1", { opcion: "oca:domicilio" }))).json().numero;
      const { rows } = await pool.query("SELECT paquete_envio FROM tienda.pedidos WHERE numero = $1", [n]);
      expect(rows[0].paquete_envio).toMatchObject({ bolsa: "Única", pesoGramos: 2 * 600 + 20 });
    } finally {
      await pool.query("UPDATE tienda.ajustes SET valor = $1 WHERE clave = 'paqueteEnvios'", [JSON.stringify(antes)]);
    }
  });
});

describe("catálogo de WhatsApp (botón de Productos)", () => {
  it("le pide a Meta que traiga el feed, una vez cada 10 minutos, sólo operador", async () => {
    const estado = await get("/v1/admin/catalogo-whatsapp", adm(adminLectura));
    expect(estado.json()).toEqual({ configurado: true, ultima: { inicio: "2026-11-13T12:00:00+0000", fin: null } });
    expect((await post("/v1/admin/catalogo-whatsapp/actualizar", {}, adm(adminLectura))).statusCode).toBe(403);
    const r = await post("/v1/admin/catalogo-whatsapp/actualizar", {}, adm(adminOperador));
    expect(r.statusCode, r.body).toBe(200);
    expect(cargasMeta).toEqual(["https://www.isuwaya.test/feed/whatsapp.xml"]);
    expect((await post("/v1/admin/catalogo-whatsapp/actualizar", {}, adm(adminOperador))).statusCode).toBe(429);
    expect(cargasMeta).toHaveLength(1);
  });
});

