import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { Redis } from "ioredis";
import { crearPool, migrar } from "@isu/db";
import { construirApp } from "../src/app.js";
import { leerEntorno } from "../src/entorno.js";
import type { Colas } from "../src/lib/colas.js";
import { firmaValida } from "../src/lib/mercadopago.js";
import { formatearPesos } from "@isu/shared";

/*
 * Etapa 2 de punta a punta en la API: cuentas, carrito, pedido, pagos.
 * Stocker y Mercado Pago son simuladores en este mismo proceso: así se
 * puede probar "otro canal vendió la última", "Stocker caído" o "Mercado
 * Pago avisa dos veces" sin depender de nadie.
 */
const DB = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/stocker_test";
const REDIS = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380/7";
const BASE = 7_400_000;
const SECRETO_MP = "secreto-de-prueba-de-mercado-pago";
const PAGOS = "p".repeat(40);
const INTERNO = "i".repeat(40);

const pool = crearPool({ url: DB, max: 6 });
const redis = new Redis(REDIS, { maxRetriesPerRequest: 1 });
let app: Awaited<ReturnType<typeof construirApp>>;

// ── Colas de mentira: se anota qué se mandó ──
const enviados: Array<{ tipo: string; nombre: string; datos: Record<string, unknown> }> = [];
const colas: Colas = {
  async email(plantilla, para, datos) { enviados.push({ tipo: "email", nombre: plantilla, datos: { ...datos, para } }); },
  async stocker(nombre, datos) { enviados.push({ tipo: "stocker", nombre, datos }); },
  async envios(nombre, datos) { enviados.push({ tipo: "envios", nombre, datos }); },
  async fotosAuto() {},
  async cerrar() {},
};
const mails = (plantilla: string) => enviados.filter((e) => e.tipo === "email" && e.nombre === plantilla);

// ── Stocker simulado (v3.39: sobre del contrato v1, 201/200/202/409) ──
interface PedidoSimulado { estado: string; pagoPendiente: boolean; items: Array<{ sku: string; cantidad: number; precioUnitario?: number }>; pagoDetalle?: string; pagoVenceEn?: string; total?: number; sobre: Record<string, unknown> }
const stocker = {
  pedidos: new Map<string, PedidoSimulado>(),
  stock: new Map<string, number>(),
  caido: false,
  /** Cuántas veces contestar 202 (guardado sin resolver) antes de apartar. */
  pendientes: 0,
  /** SKU que Stocker no conoce (el pedido queda parcial). */
  desconocidos: new Set<string>(),
  cancelaciones: [] as string[],
};
// ── Mercado Pago simulado ──
const mp = { preferencias: [] as Array<Record<string, unknown>>, pagos: new Map<string, Record<string, unknown>>(), caido: false };

const servidores: http.Server[] = [];
async function levantar(h: http.RequestListener) {
  const s = http.createServer(h);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  servidores.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const leerCuerpo = async (req: http.IncomingMessage) => { let b = ""; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };
const json = (res: http.ServerResponse, status: number, cuerpo: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(cuerpo)); };
const sinPrefijo = (v: unknown) => { const t = String(v ?? "").trim(); const i = t.indexOf(":"); return i === -1 ? t : t.slice(i + 1); };

async function fotoPrueba() { return sharp({ create: { width: 800, height: 600, channels: 3, background: "#fff" } }).jpeg().toBuffer(); }

let urlStocker = "", urlMp = "", dirComp = "";

async function cargarCatalogo() {
  await pool.query("DELETE FROM tienda.productos WHERE stocker_id >= $1 AND stocker_id < $2", [BASE, BASE + 100]);
  const p = await pool.query("INSERT INTO tienda.productos (stocker_id, stocker_padre, nombre, slug, visible) VALUES ($1,'QA-C','Remera compra','qa-remera-compra',true) RETURNING id", [BASE + 1]);
  const c = await pool.query("INSERT INTO tienda.producto_colores (producto_id, clave, nombre) VALUES ($1,'negro','Negro') RETURNING id", [p.rows[0].id]);
  const v = async (sku: string, talle: string, precio: number, stock: number, sid: number, mayorista: number | null = null) =>
    pool.query("INSERT INTO tienda.variantes (producto_id, color_id, stocker_id, sku, talle, precio, stock, precio_mayorista) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [p.rows[0].id, c.rows[0].id, sid, sku, talle, precio, stock, mayorista]);
  await v("QA-C-M", "M", 1_000_000, 5, BASE * 10 + 1, 600_000);   // $10.000, mayorista $6.000
  await v("QA-C-L", "L", 1_200_000, 1, BASE * 10 + 2, 700_000);   // $12.000, mayorista $7.000
  await v("QA-C-XL", "XL", 1_200_000, 0, BASE * 10 + 3);
  // Para los cupones con piso: precios distintos, uno sin mayorista cargado y uno con mayorista mayor que el precio.
  await v("QA-C-S", "S", 800_000, 20, BASE * 10 + 4, 500_000);     // $8.000, mayorista $5.000
  await v("QA-C-NM", "NM", 900_000, 20, BASE * 10 + 5);           // sin mayorista
  await v("QA-C-MAL", "MAL", 500_000, 20, BASE * 10 + 6, 600_000); // mayorista $6.000 > precio $5.000
  stocker.stock = new Map([["QA-C-M", 5], ["QA-C-L", 1], ["QA-C-XL", 0], ["QA-C-S", 20], ["QA-C-NM", 20], ["QA-C-MAL", 20]]);
}
const limpiarPedidos = async () => {
  await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA %'");
  await pool.query("DELETE FROM tienda.descuentos WHERE nombre LIKE 'QA %'");
  await pool.query("DELETE FROM tienda.arrepentimientos WHERE email LIKE 'qa-compra%'");
  await pool.query("DELETE FROM tienda.carritos_abandonados WHERE email LIKE 'qa-compra%'");
  await pool.query("DELETE FROM tienda.pedidos WHERE email LIKE 'qa-compra%'");
  await pool.query("DELETE FROM tienda.clientes WHERE email LIKE 'qa-compra%'");
};

beforeAll(async () => {
  await migrar(pool);
  await redis.flushdb();
  urlStocker = await levantar(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${"s".repeat(30)}`) return json(res, 401, { message: "Credencial inválida." });
    if (stocker.caido) { req.socket.destroy(); return; }
    const u = new URL(req.url!, "http://x");
    const cuerpo = req.method === "GET" ? {} : await leerCuerpo(req);
    // Como abrirSobre de Stocker: el sobre o el cuerpo plano; el número sale de datos.pedidoExterno o del id sin prefijo.
    const b = cuerpo.datos && typeof cuerpo.datos === "object" ? { pedidoExterno: sinPrefijo(cuerpo.id), ...cuerpo.datos } : cuerpo;
    if (u.pathname === "/api/integraciones/tienda/pedidos" && req.method === "POST") {
      const n = String(b.pedidoExterno ?? "").trim();
      if (!n) return json(res, 400, { message: "El pedido necesita el id que le dio la plataforma." });
      const ya = stocker.pedidos.get(n);
      if (ya && ya.estado !== "pendiente") return json(res, ya.estado === "rechazado" ? 409 : 200, { pedidoExterno: n, estado: ya.estado, motivo: null, repetido: true });
      const nuevo: PedidoSimulado = { estado: "pendiente", pagoPendiente: b.pagoPendiente !== false, items: b.items, pagoDetalle: b.pagoDetalle, pagoVenceEn: b.pagoVenceEn, total: b.total, sobre: cuerpo };
      stocker.pedidos.set(n, nuevo);
      if (stocker.pendientes > 0) { stocker.pendientes--; return json(res, 202, { pedidoExterno: n, estado: "pendiente", motivo: null, repetido: !!ya }); }
      const conocidos = b.items.filter((i: { sku: string }) => !stocker.desconocidos.has(i.sku));
      const faltan = conocidos.filter((i: { sku: string; cantidad: number }) => (stocker.stock.get(i.sku) ?? 0) < i.cantidad);
      if (faltan.length) {
        nuevo.estado = "rechazado";
        const motivo = `Sin stock para despachar. ${faltan.map((i: { sku: string; cantidad: number }) => `${i.sku}: pide ${i.cantidad} y faltan ${i.cantidad - (stocker.stock.get(i.sku) ?? 0)}`).join("; ")}.`;
        return json(res, 409, { pedidoExterno: n, estado: "rechazado", motivo, repetido: !!ya });
      }
      for (const i of conocidos) stocker.stock.set(i.sku, stocker.stock.get(i.sku)! - i.cantidad);
      nuevo.estado = conocidos.length < b.items.length ? "parcial" : "aceptado";
      nuevo.items = conocidos;
      return json(res, 201, { pedidoExterno: n, estado: nuevo.estado, motivo: nuevo.estado === "parcial" ? "No están en Stocker y no se descontaron: X." : null, repetido: !!ya });
    }
    const m = /^\/api\/integraciones\/tienda\/pedidos\/([^/]+)\/cancelar$/.exec(u.pathname);
    if (m && req.method === "POST") {
      const p = stocker.pedidos.get(decodeURIComponent(m[1]!));
      if (!p) return json(res, 404, { message: "Ese pedido no está en la cola." });
      stocker.cancelaciones.push(decodeURIComponent(m[1]!));
      if (p.estado === "cancelado") return json(res, 200, { accion: "ya_cancelado", pedidoId: 1 });
      const liberadas = ["aceptado", "parcial"].includes(p.estado) ? p.items.reduce((t, i) => t + i.cantidad, 0) : 0;
      if (liberadas) for (const i of p.items) stocker.stock.set(i.sku, stocker.stock.get(i.sku)! + i.cantidad);
      p.estado = "cancelado";
      return json(res, 200, { accion: "cancelado", pedidoId: 1, liberadas, yaSalio: false });
    }
    // Lo que ya no existe en Stocker v3.39 (/pedidos/:n, /pagado, /clientes) contesta 404, como el real.
    return json(res, 404, { message: "No existe." });
  });
  urlMp = await levantar(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${"m".repeat(30)}`) return json(res, 401, {});
    if (mp.caido) return json(res, 500, {});
    const u = new URL(req.url!, "http://x");
    if (u.pathname === "/checkout/preferences" && req.method === "POST") {
      const b = await leerCuerpo(req);
      mp.preferencias.push(b);
      return json(res, 201, { id: `pref-${mp.preferencias.length}`, init_point: `https://mp.test/checkout?pref=${mp.preferencias.length}` });
    }
    const pm = u.pathname.match(/^\/v1\/payments\/(\d+)$/);
    if (pm) return mp.pagos.has(pm[1]!) ? json(res, 200, mp.pagos.get(pm[1]!)) : json(res, 404, {});
    if (u.pathname === "/v1/payments/search") {
      const ref = u.searchParams.get("external_reference");
      return json(res, 200, { results: [...mp.pagos.values()].filter((p) => p.external_reference === ref) });
    }
    return json(res, 404, {});
  });
  dirComp = await mkdtemp(path.join(os.tmpdir(), "comp-"));
  app = await construirApp({
    env: leerEntorno({
      NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL: DB, REDIS_URL: REDIS, CACHE_SEGUNDOS: "0",
      STOCKER_API_URL: urlStocker, STOCKER_TOKEN: "s".repeat(30),
      MP_ACCESS_TOKEN: "m".repeat(30), MP_API_URL: urlMp, MP_WEBHOOK_SECRET: SECRETO_MP,
      PAGOS_TOKEN: PAGOS, INTERNO_TOKEN: INTERNO, COMPROBANTES_DIR: dirComp,
      SITIO_URL: "https://www.isuwaya.test", API_PUBLICA_URL: "https://api.isuwaya.test",
    }),
    pool, redis, colas,
  });
  await app.ready();
  await pool.query(`UPDATE tienda.ajustes SET valor = '{"titular":"ISUWAYA SRL","cuit":"30-00000000-0","banco":"Banco QA","cbu":"0000000000000000000000","alias":"ISUWAYA.QA"}' WHERE clave = 'datosTransferencia'`);
  await pool.query("UPDATE tienda.ajustes SET valor = '2000000' WHERE clave = 'envioGratisDesde'");
  await pool.query("UPDATE tienda.ajustes SET valor = '0' WHERE clave = 'montoMinimoCarrito'");
  await cargarCatalogo();
  await limpiarPedidos();
});
afterAll(async () => {
  await limpiarPedidos();
  await pool.query("DELETE FROM tienda.productos WHERE stocker_id >= $1 AND stocker_id < $2", [BASE, BASE + 100]);
  await pool.query("UPDATE tienda.ajustes SET valor = 'null' WHERE clave = 'envioGratisDesde'");
  await pool.query(`UPDATE tienda.ajustes SET valor = '{"titular":"","cuit":"","banco":"","cbu":"","alias":""}' WHERE clave = 'datosTransferencia'`);
  await app.close();
  for (const s of servidores) await new Promise<void>((r) => s.close(() => r()));
  await redis.quit();
  await pool.end();
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.inject({ method: "POST", url, payload: payload as object, headers });
const get = (url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers });
const contacto = (n: string) => ({ email: `qa-compra-${n}@test.com`, nombre: "Ana", apellido: "Compra", telefono: "11 5555-1234", dni: "30111222" });
const pedido = (n: string, extra: Record<string, unknown> = {}) => ({
  items: [{ sku: "QA-C-M", cantidad: 2 }], contacto: contacto(n), entrega: { tipo: "retiro", local: "Vía Flores · Local 21" },
  medioPago: "transferencia", aceptaTerminos: true, ...extra,
});
function firmar(dataId: string, rid = "req-1", ts = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", SECRETO_MP).update(`id:${dataId};request-id:${rid};ts:${ts};`).digest("hex");
  return { "x-signature": `ts=${ts},v1=${v1}`, "x-request-id": rid };
}

// Los frenos anti-abuso se prueban aparte: acá la prueba crea decenas de pedidos desde la misma IP.
beforeEach(async () => { const k = await redis.keys("isu:freno:*"); if (k.length) await redis.del(...k); });

describe("cuentas", () => {
  let token = "";
  it("registro: crea la cuenta y la sesión; la contraseña no viaja ni queda en claro", async () => {
    const r = await post("/v1/cuenta/registro", { email: "QA-Compra-Uno@Test.com", contrasena: "clave-segura-1", nombre: "Ana", apellido: "Uno" });
    expect(r.statusCode, r.body).toBe(201);
    token = r.json().token;
    expect(r.json().cliente.email).toBe("qa-compra-uno@test.com");
    expect(r.body).not.toContain("clave-segura-1");
    const { rows } = await pool.query("SELECT hash FROM tienda.clientes WHERE email = 'qa-compra-uno@test.com'");
    expect(rows[0].hash).toMatch(/^\$argon2id\$/);
    const s = await pool.query("SELECT s.id FROM tienda.sesiones s JOIN tienda.clientes c ON c.id = s.cliente_id WHERE c.email = 'qa-compra-uno@test.com'");
    expect(s.rows[0].id).not.toBe(token); // en la base sólo el hash
    expect(mails("bienvenida").length).toBeGreaterThan(0);
  });
  it("el mismo email no se registra dos veces", async () => {
    expect((await post("/v1/cuenta/registro", { email: "qa-compra-uno@test.com", contrasena: "otra-clave-12", nombre: "Xavi", apellido: "Ye" })).statusCode).toBe(409);
  });
  it("ingresar: bien, y mismo mensaje para email inexistente o clave equivocada", async () => {
    expect((await post("/v1/cuenta/ingresar", { email: "qa-compra-uno@test.com", contrasena: "clave-segura-1" })).statusCode).toBe(200);
    const a = await post("/v1/cuenta/ingresar", { email: "qa-compra-uno@test.com", contrasena: "mala" });
    const b = await post("/v1/cuenta/ingresar", { email: "qa-compra-nadie@test.com", contrasena: "mala" });
    expect([a.statusCode, b.statusCode]).toEqual([401, 401]);
    expect(a.json().mensaje).toBe(b.json().mensaje);
  });
  it("con sesión ve su cuenta; sin sesión o con una inventada, no", async () => {
    expect((await get("/v1/cuenta", { "x-isu-sesion": token })).json().cliente.nombre).toBe("Ana");
    expect((await get("/v1/cuenta")).statusCode).toBe(401);
    expect((await get("/v1/cuenta", { "x-isu-sesion": "x".repeat(43) })).statusCode).toBe(401);
    expect((await get("/v1/cuenta", { "x-isu-sesion": "' OR 1=1 --" })).statusCode).toBe(401);
  });
  it("editar datos no deja tocar el email ni campos de más", async () => {
    const r = await app.inject({ method: "PATCH", url: "/v1/cuenta", headers: { "x-isu-sesion": token }, payload: { nombre: "Ana María", apellido: "Uno", email: "otro@x.com" } });
    expect(r.statusCode).toBe(400);
    const ok = await app.inject({ method: "PATCH", url: "/v1/cuenta", headers: { "x-isu-sesion": token }, payload: { nombre: "Ana María", apellido: "Uno", telefono: "11 4444-5555" } });
    expect(ok.json().cliente).toMatchObject({ nombre: "Ana María", telefono: "11 4444-5555", email: "qa-compra-uno@test.com" });
  });
  it("cambiar la contraseña cierra las otras sesiones", async () => {
    const otra = (await post("/v1/cuenta/ingresar", { email: "qa-compra-uno@test.com", contrasena: "clave-segura-1" })).json().token;
    expect((await post("/v1/cuenta/contrasena", { actual: "clave-segura-1", nueva: "clave-nueva-22" }, { "x-isu-sesion": token })).statusCode).toBe(204);
    expect((await get("/v1/cuenta", { "x-isu-sesion": otra })).statusCode).toBe(401);
    expect((await get("/v1/cuenta", { "x-isu-sesion": token })).statusCode).toBe(200);
  });
  it("olvidé mi contraseña: misma respuesta exista o no; el enlace sirve una vez", async () => {
    enviados.length = 0;
    const a = await post("/v1/cuenta/olvide", { email: "qa-compra-uno@test.com" });
    const b = await post("/v1/cuenta/olvide", { email: "qa-compra-nadie@test.com" });
    expect([a.statusCode, b.statusCode, a.body === b.body]).toEqual([202, 202, true]);
    expect(mails("restablecer")).toHaveLength(1);
    const enlace = String(mails("restablecer")[0]!.datos.enlace);
    expect(enlace).toMatch(/^https:\/\/www\.isuwaya\.test\/cuenta\/restablecer#t=/); // en el fragmento: no llega a ningún log
    const t = enlace.split("#t=")[1]!;
    const r = await post("/v1/cuenta/restablecer", { token: t, contrasena: "clave-tercera-3" });
    expect(r.statusCode).toBe(200);
    expect((await post("/v1/cuenta/restablecer", { token: t, contrasena: "clave-cuarta-44" })).statusCode).toBe(400);
    expect((await get("/v1/cuenta", { "x-isu-sesion": token })).statusCode).toBe(401); // se cerraron las sesiones viejas
  });
  it("10 intentos fallidos bloquean la cuenta (aunque la clave después sea la correcta)", async () => {
    await post("/v1/cuenta/registro", { email: "qa-compra-bloq@test.com", contrasena: "clave-segura-1", nombre: "Bea", apellido: "Qu" });
    await redis.del("isu:freno:ingresar-email:" + (await import("../src/lib/cripto.js")).sha256("qa-compra-bloq@test.com"));
    for (let i = 0; i < 10; i++) await post("/v1/cuenta/ingresar", { email: "qa-compra-bloq@test.com", contrasena: `mala-${i}` });
    expect((await post("/v1/cuenta/ingresar", { email: "qa-compra-bloq@test.com", contrasena: "clave-segura-1" })).statusCode).toBe(423);
  });
  it("quien compró sin cuenta no puede «registrarse» con su email: tiene que confirmarlo", async () => {
    await pool.query("INSERT INTO tienda.clientes (email, nombre) VALUES ('qa-compra-invitada@test.com', 'Invi')");
    enviados.length = 0;
    const r = await post("/v1/cuenta/registro", { email: "qa-compra-invitada@test.com", contrasena: "clave-de-otro-1", nombre: "Otro", apellido: "Xu" });
    expect([r.statusCode, r.json().error]).toEqual([409, "confirmar_email"]);
    const { rows } = await pool.query("SELECT hash FROM tienda.clientes WHERE email = 'qa-compra-invitada@test.com'");
    expect(rows[0].hash).toBeNull();
    expect(mails("restablecer")[0]?.datos.para).toBe("qa-compra-invitada@test.com");
  });
});

describe("carrito", () => {
  it("el precio lo pone la tienda; el mismo SKU se suma; avisa lo que falta", async () => {
    const r = await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }, { sku: "QA-C-M", cantidad: 1 }, { sku: "QA-C-XL", cantidad: 1 }, { sku: "NO-EXISTE", cantidad: 1 }] });
    const c = r.json();
    expect(c.lineas.find((l: { sku: string }) => l.sku === "QA-C-M")).toMatchObject({ cantidad: 2, precio: 1_000_000, subtotal: 2_000_000 });
    expect(c.subtotal).toBe(2_000_000);
    expect(c.problemas.map((p: { tipo: string }) => p.tipo).sort()).toEqual(["no_existe", "sin_stock"]);
  });
  it("un precio mandado por el navegador ni siquiera entra", async () => {
    expect((await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1, precio: 1 }] })).statusCode).toBe(400);
  });
  it("transferencia: 20% menos; envío gratis desde $20.000 (sobre lo que se paga)", async () => {
    const t = (await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 2 }], entrega: "envio", medioPago: "transferencia" })).json();
    expect([t.subtotal, t.descuento, t.envio]).toEqual([2_000_000, 400_000, 790_000]); // $16.000 < $20.000: paga envío
    const m = (await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 2 }], entrega: "envio", medioPago: "mercadopago" })).json();
    expect([m.descuento, m.envio, m.total]).toEqual([0, 0, 2_000_000]);
  });
  it("cantidades raras → 400", async () => {
    for (const cantidad of [0, -1, 1.5, 21, "2"]) expect((await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad }] })).statusCode).toBe(400);
  });
});

describe("pedidos", () => {
  beforeEach(async () => { await cargarCatalogo(); });

  it("transferencia: aparta en Stocker (sin pagar) y da los datos para transferir", async () => {
    const r = await post("/v1/pedidos", pedido("t1"));
    expect(r.statusCode).toBe(201);
    const { numero, acceso, estado, redirigir } = r.json();
    expect([estado, redirigir]).toEqual(["esperando_transferencia", null]);
    expect(stocker.pedidos.get(numero)).toMatchObject({ estado: "aceptado", pagoPendiente: true });
    // El sobre del contrato v1: el número va en el id (con el prefijo) y en datos.pedidoExterno.
    const sobre = stocker.pedidos.get(numero)!.sobre as { contrato: number; tipo: string; id: string; ocurrioEn: string; datos: Record<string, unknown> };
    expect([sobre.contrato, sobre.tipo, sobre.id, sobre.datos.pedidoExterno]).toEqual([1, "venta", `isu:${numero}`, numero]);
    expect(Number.isNaN(Date.parse(sobre.ocurrioEn))).toBe(false);
    expect(sobre.datos).toMatchObject({ pagoPendiente: true, total: 16000, comprador: { email: "qa-compra-t1@test.com" } });
    // El plazo de pago viaja: Stocker libera solo lo que no se cobra (nunca más de 7 días).
    const vence = Date.parse(String(sobre.datos.pagoVenceEn));
    expect(vence).toBeGreaterThan(Date.now());
    expect(vence).toBeLessThanOrEqual(Date.now() + 7 * 24 * 3600_000);
    const v = (await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": acceso })).json();
    expect([v.subtotal, v.descuento, v.total]).toEqual([2_000_000, 400_000, 1_600_000]);
    expect(v.pago.transferencia.alias).toBe("ISUWAYA.QA");
    expect(mails("pedido_recibido").at(-1)?.datos.numero).toBe(numero);
  });

  it("origen: válido se guarda; inválido o gigante se ignora sin romper el pedido; sin origen sigue igual", async () => {
    const guardado = async (n: string) => (await pool.query("SELECT origen FROM tienda.pedidos WHERE numero = $1", [n])).rows[0].origen;
    const ok = await post("/v1/pedidos", { ...pedido("or1", { items: [{ sku: "QA-C-M", cantidad: 1 }] }), origen: { fuente: "instagram", medio: "bio", campana: "lanzamiento", gclid: true } });
    expect(ok.statusCode).toBe(201);
    expect(await guardado(ok.json().numero)).toEqual({ fuente: "instagram", medio: "bio", campana: "lanzamiento", gclid: true });
    for (const [i, malo] of [{ fuente: "Ins ta<b>" }, { gclid: "valor-secreto" }, { fuente: "x".repeat(5_000) }].entries()) {
      const r = await post("/v1/pedidos", { ...pedido(`or${i + 2}`, { items: [{ sku: "QA-C-M", cantidad: 1 }] }), origen: malo });
      expect(r.statusCode).toBe(201);
      expect(await guardado(r.json().numero)).toBeNull();
    }
    const sin = await post("/v1/pedidos", pedido("or9", { items: [{ sku: "QA-C-M", cantidad: 1 }] }));
    expect(sin.statusCode).toBe(201);
    expect(await guardado(sin.json().numero)).toBeNull();
  });

  it("retiro: el pedido y el mail traen el link del local (Ajustes → Locales)", async () => {
    const original = (await pool.query("SELECT valor FROM tienda.ajustes WHERE clave = 'locales'")).rows[0]?.valor as Array<Record<string, unknown>>;
    try {
      await pool.query("UPDATE tienda.ajustes SET valor = $1 WHERE clave = 'locales'",
        [JSON.stringify(original.map((l) => (l.nombre === "Vía Flores · Local 21" ? { ...l, mapa: "https://maps.app.goo.gl/QaViaFlores" } : l)))]);
      const { numero, acceso } = (await post("/v1/pedidos", pedido("lk1"))).json();
      expect((await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": acceso })).json()).toMatchObject({ local: "Vía Flores · Local 21", localEnlace: "https://maps.app.goo.gl/QaViaFlores" });
      expect(mails("pedido_recibido").at(-1)?.datos).toMatchObject({ numero, localEnlace: "https://maps.app.goo.gl/QaViaFlores" });
      // Sin link en Ajustes: null.
      await pool.query("UPDATE tienda.ajustes SET valor = $1 WHERE clave = 'locales'", [JSON.stringify(original)]);
      expect((await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": acceso })).json().localEnlace).toBeNull();
    } finally {
      await pool.query("UPDATE tienda.ajustes SET valor = $1 WHERE clave = 'locales'", [JSON.stringify(original)]);
    }
  });

  it("nadie más ve el pedido: otro token, otra sesión o sin nada → 404", async () => {
    const { numero } = (await post("/v1/pedidos", pedido("t2"))).json();
    expect((await get(`/v1/pedidos/${numero}`)).statusCode).toBe(404);
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": "a".repeat(32) })).statusCode).toBe(404);
    const otro = (await post("/v1/cuenta/registro", { email: "qa-compra-otro@test.com", contrasena: "clave-segura-1", nombre: "Otto", apellido: "Te" })).json().token;
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-sesion": otro })).statusCode).toBe(404);
    expect((await get("/v1/pedidos/ISU-999999")).statusCode).toBe(404);
  });

  it("quien se registró con el email de otro no ve las compras de invitado de esa persona (pre-hijack)", async () => {
    const t = (await post("/v1/cuenta/registro", { email: "qa-compra-hijack@test.com", contrasena: "clave-segura-1", nombre: "Malo", apellido: "Te" })).json().token;
    const { numero, acceso } = (await post("/v1/pedidos", pedido("hijack"))).json();
    expect((await get("/v1/cuenta", { "x-isu-sesion": t })).json().pedidos).toHaveLength(0);
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-sesion": t })).statusCode).toBe(404);
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": acceso })).statusCode).toBe(200);
    // Y los datos de la compra (DNI, teléfono) no se copian a esa cuenta.
    expect((await pool.query("SELECT dni FROM tienda.clientes WHERE email = 'qa-compra-hijack@test.com'")).rows[0].dni).toBeNull();
  });

  it("con sesión, el pedido queda en su cuenta", async () => {
    const t = (await post("/v1/cuenta/registro", { email: "qa-compra-cuenta@test.com", contrasena: "clave-segura-1", nombre: "Cata", apellido: "Us" })).json().token;
    const { numero } = (await post("/v1/pedidos", { ...pedido("cuenta") }, { "x-isu-sesion": t })).json();
    expect((await get("/v1/cuenta", { "x-isu-sesion": t })).json().pedidos.map((p: { numero: string }) => p.numero)).toContain(numero);
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-sesion": t })).statusCode).toBe(200);
  });

  it("otro canal vendió la última: 409 con qué faltó, y la tienda pide el stock nuevo", async () => {
    stocker.stock.set("QA-C-L", 0); // la tienda todavía cree que hay 1
    enviados.length = 0;
    const r = await post("/v1/pedidos", pedido("sinstock", { items: [{ sku: "QA-C-L", cantidad: 1 }] }));
    expect([r.statusCode, r.json().error]).toEqual([409, "sin_stock"]);
    expect(r.json().faltantes).toEqual([{ sku: "QA-C-L", hay: 0, nombre: "Remera compra (L)" }]);
    expect(enviados.some((e) => e.nombre === "stock")).toBe(true);
  });

  it("Stocker lo guardó sin resolver (202): se reenvía con el mismo id y, si aparta, sigue", async () => {
    stocker.pendientes = 1;
    const r = await post("/v1/pedidos", pedido("p202"));
    expect([r.statusCode, r.json().estado]).toEqual([201, "esperando_transferencia"]);
    expect(stocker.pedidos.get(r.json().numero)?.estado).toBe("aceptado");
  });

  it("dos 202 seguidos: no se le dice al cliente que está apartado (503) y el vencimiento lo libera", async () => {
    stocker.pendientes = 2;
    try {
      const r = await post("/v1/pedidos", pedido("p202b"));
      expect(r.statusCode).toBe(503);
      const { rows } = await pool.query("SELECT estado FROM tienda.pedidos WHERE email = 'qa-compra-p202b@test.com'");
      expect(rows[0].estado).toBe("error_reserva");
    } finally { stocker.pendientes = 0; }
  });

  it("parcial (un SKU que Stocker no conoce): no se vende incompleto, se libera y se pide el catálogo", async () => {
    stocker.desconocidos.add("QA-C-L");
    enviados.length = 0;
    try {
      const r = await post("/v1/pedidos", pedido("parcial", { items: [{ sku: "QA-C-M", cantidad: 1 }, { sku: "QA-C-L", cantidad: 1 }] }));
      expect([r.statusCode, r.json().error]).toEqual([409, "sin_stock"]);
      expect(r.json().mensaje).toMatch(/ya no está a la venta/);
      const { rows } = await pool.query("SELECT numero, estado FROM tienda.pedidos WHERE email = 'qa-compra-parcial@test.com'");
      expect(rows[0].estado).toBe("sin_stock");
      expect(stocker.cancelaciones).toContain(rows[0].numero);
      expect(stocker.stock.get("QA-C-M")).toBe(5); // lo apartado volvió
      expect(enviados.some((e) => e.nombre === "catalogo")).toBe(true);
    } finally { stocker.desconocidos.clear(); }
  });

  it("Stocker caído: 503, no se cobra, y el pedido queda para limpiar", async () => {
    stocker.caido = true;
    try {
      const r = await post("/v1/pedidos", pedido("caido"));
      expect(r.statusCode).toBe(503);
      const { rows } = await pool.query("SELECT estado FROM tienda.pedidos WHERE email = 'qa-compra-caido@test.com'");
      expect(rows[0].estado).toBe("error_reserva");
    } finally { stocker.caido = false; }
  });

  it("reglas: pagar en el local es sólo con retiro; el local tiene que existir; hay que aceptar términos", async () => {
    const env = { tipo: "envio", direccion: { calle: "Bacacay", numero: "3231", cp: "1406", localidad: "CABA", provincia: "CABA" } };
    expect((await post("/v1/pedidos", pedido("r1", { medioPago: "local", entrega: env }))).statusCode).toBe(400);
    expect((await post("/v1/pedidos", pedido("r2", { entrega: { tipo: "retiro", local: "Local inventado" } }))).statusCode).toBe(400);
    expect((await post("/v1/pedidos", pedido("r3", { aceptaTerminos: false }))).statusCode).toBe(400);
    expect((await post("/v1/pedidos", { ...pedido("r4"), total: 1 })).statusCode).toBe(400);
  });

  it("envío a domicilio con Mercado Pago: link de pago con los ítems y el envío a precio de la tienda", async () => {
    const env = { tipo: "envio", direccion: { calle: "Bacacay", numero: "3231", cp: "1406", localidad: "CABA", provincia: "CABA" } };
    const r = await post("/v1/pedidos", pedido("mp1", { medioPago: "mercadopago", entrega: env, items: [{ sku: "QA-C-M", cantidad: 1 }] }));
    expect(r.json().redirigir).toMatch(/^https:\/\/mp\.test\/checkout/);
    const pref = mp.preferencias.at(-1)!;
    expect(pref.items).toEqual([
      { id: "QA-C-M", title: "Remera compra · Negro · M", quantity: 1, unit_price: 10000, currency_id: "ARS" },
      { id: "ENVIO", title: "Envío a domicilio", quantity: 1, unit_price: 7900, currency_id: "ARS" },
    ]);
    expect(pref.external_reference).toBe(r.json().numero);
    expect(pref.notification_url).toBe("https://api.isuwaya.test/v1/pagos/mercadopago/aviso");
    expect(JSON.stringify(pref)).not.toContain(r.json().acceso); // el token de acceso al pedido no viaja a Mercado Pago
  });

  it("un medio apagado en Medios de pago: no sale en la tienda, se rechaza al cotizar y al crear, y los pedidos ya hechos siguen", async () => {
    const hecho = (await post("/v1/pedidos", pedido("apag"))).json();
    const apagar = (m: string[]) => pool.query("INSERT INTO tienda.ajustes (clave, valor) VALUES ('mediosPagoApagados', $1) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor", [JSON.stringify(m)]);
    try {
      await apagar(["transferencia"]);
      expect((await get("/v1/config")).json().mediosPago).not.toContain("transferencia");
      const nuevo = await post("/v1/pedidos", pedido("apag2"));
      expect([nuevo.statusCode, nuevo.json().error, nuevo.json().mensaje]).toEqual([400, "medio_apagado", "Ese medio de pago no está disponible."]);
      expect((await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }], entrega: "retiro", medioPago: "transferencia" })).statusCode).toBe(400);
      expect((await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }], entrega: "retiro", medioPago: "local" })).statusCode).toBe(200);
      // El pedido que ya estaba hecho con ese medio se sigue pagando.
      const ok = await post("/v1/pagos/registrar", { pedido: hecho.numero, medio: "transferencia", monto: 1_600_000, referencia: "OP-APAGADO", quien: "Caja" }, { authorization: `Bearer ${PAGOS}` });
      expect(ok.json()).toMatchObject({ estado: "pagado" });
    } finally {
      await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'mediosPagoApagados'");
    }
  });

  it("Pago Fácil: preferencia sólo en efectivo y con vencimiento", async () => {
    await post("/v1/pedidos", pedido("pf", { medioPago: "pagofacil" }));
    const pref = mp.preferencias.at(-1)! as { payment_methods: { excluded_payment_types: Array<{ id: string }> }; date_of_expiration?: string };
    expect(pref.payment_methods.excluded_payment_types.map((x) => x.id)).toContain("credit_card");
    expect(pref.payment_methods.excluded_payment_types.map((x) => x.id)).not.toContain("ticket");
    expect(pref.date_of_expiration).toBeTruthy();
  });
});

describe("Mercado Pago: aviso de pago", () => {
  let numero = "", acceso = "";
  beforeAll(async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("aviso", { medioPago: "mercadopago", items: [{ sku: "QA-C-M", cantidad: 1 }] }))).json();
    numero = r.numero; acceso = r.acceso;
  });

  it("la firma se verifica (y un aviso viejo no sirve)", () => {
    const h = firmar("123");
    expect(firmaValida({ firma: h["x-signature"], requestId: h["x-request-id"], dataId: "123", secreto: SECRETO_MP })).toBe(true);
    expect(firmaValida({ firma: h["x-signature"], requestId: h["x-request-id"], dataId: "124", secreto: SECRETO_MP })).toBe(false);
    const viejo = firmar("123", "req-1", Math.floor(Date.now() / 1000) - 3600);
    expect(firmaValida({ firma: viejo["x-signature"], requestId: "req-1", dataId: "123", secreto: SECRETO_MP })).toBe(false);
  });

  const estado = async () => (await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [numero])).rows[0].estado;
  it("sin firma o con firma falsa → 401 y no se toca nada", async () => {
    mp.pagos.set("5001", { id: 5001, status: "approved", external_reference: numero, transaction_amount: 10000, currency_id: "ARS" });
    const guardado = mp.pagos.get("5001")!;
    mp.pagos.delete("5001"); // que tampoco lo encuentre preguntando: esto prueba sólo el aviso
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=5001", { type: "payment", data: { id: "5001" } })).statusCode).toBe(401);
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=5001", {}, { "x-signature": "ts=1,v1=abc", "x-request-id": "x" })).statusCode).toBe(401);
    expect(await estado()).toBe("esperando_pago");
    expect((await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": acceso })).statusCode).toBe(200);
    void guardado;
  });

  it("aviso firmado de un pago que NO cubre el total: no se da por pagado", async () => {
    await redis.del(`isu:consulta-mp:${numero}`);
    mp.pagos.set("5002", { id: 5002, status: "approved", external_reference: numero, transaction_amount: 1, currency_id: "ARS" });
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=5002", {}, firmar("5002"))).statusCode).toBe(200);
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [numero])).rows[0].estado).toBe("esperando_pago");
  });

  it("aviso firmado de un pago en dólares: se ignora", async () => {
    mp.pagos.set("5003", { id: 5003, status: "approved", external_reference: numero, transaction_amount: 10000, currency_id: "USD" });
    await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=5003", {}, firmar("5003"));
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [numero])).rows[0].estado).toBe("esperando_pago");
  });

  it("aviso firmado y aprobado: pagado, Stocker avisado, mail; el segundo aviso no hace nada", async () => {
    enviados.length = 0;
    mp.pagos.set("5001", { id: 5001, status: "approved", external_reference: numero, transaction_amount: 10000, currency_id: "ARS" });
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=5001", {}, firmar("5001"))).json().aplicado).toBe(true);
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [numero])).rows[0].estado).toBe("pagado");
    expect(enviados.filter((e) => e.nombre === "cobro")).toHaveLength(1);
    expect(mails("pago_confirmado")).toHaveLength(1);
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=5001", {}, firmar("5001", "req-2"))).json().aplicado).toBe(false);
    expect(mails("pago_confirmado")).toHaveLength(1);
  });

  it("contracargo: un pago ya acreditado que vuelve «refunded» frena el despacho y deja el pedido en revisión", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("cc", { medioPago: "mercadopago", items: [{ sku: "QA-C-M", cantidad: 1 }] }))).json();
    // 1) se paga
    mp.pagos.set("7001", { id: 7001, status: "approved", external_reference: r.numero, transaction_amount: 10000, currency_id: "ARS" });
    await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=7001", {}, firmar("7001"));
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [r.numero])).rows[0].estado).toBe("pagado");
    // 2) Mercado Pago lo informa devuelto: frena el despacho y queda en revisión
    mp.pagos.set("7001", { id: 7001, status: "refunded", external_reference: r.numero, transaction_amount: 10000, currency_id: "ARS" });
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=7001", {}, firmar("7001", "req-cc"))).statusCode).toBe(200);
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [r.numero])).rows[0].estado).toBe("contracargo");
    expect(stocker.pedidos.get(r.numero)?.estado).toBe("cancelado");
    expect((await pool.query("SELECT estado FROM tienda.pagos WHERE externo = '7001'")).rows[0].estado).toBe("revertido");
  });

  it("si el aviso no llega, ver el pedido le pregunta a Mercado Pago", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("sinaviso", { medioPago: "mercadopago", items: [{ sku: "QA-C-M", cantidad: 1 }] }))).json();
    mp.pagos.set("6001", { id: 6001, status: "approved", external_reference: r.numero, transaction_amount: 10000, currency_id: "ARS" });
    expect((await get(`/v1/pedidos/${r.numero}`, { "x-isu-acceso": r.acceso })).json().estado).toBe("pagado");
  });
});

describe("registrar pagos por API (transferencias, local)", () => {
  it("sin credencial o con otra → 401", async () => {
    const b = { pedido: "ISU-1001", medio: "transferencia", monto: 1, referencia: "OP-1", quien: "qa" };
    expect((await post("/v1/pagos/registrar", b)).statusCode).toBe(401);
    expect((await post("/v1/pagos/registrar", b, { authorization: `Bearer ${INTERNO}` })).statusCode).toBe(401);
  });
  it("registra, avisa a Stocker; la misma referencia dos veces no cobra dos veces; un monto menor no alcanza", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("reg"))).json();
    const auth = { authorization: `Bearer ${PAGOS}` };
    const menos = await post("/v1/pagos/registrar", { pedido: r.numero, medio: "transferencia", monto: 100_000, referencia: "OP-CORTA", quien: "Caja" }, auth);
    expect(menos.json()).toMatchObject({ estado: "esperando_transferencia", insuficiente: true });
    const ok = await post("/v1/pagos/registrar", { pedido: r.numero, medio: "transferencia", monto: 1_600_000, referencia: "OP-778899", quien: "Caja" }, auth);
    expect(ok.json()).toMatchObject({ estado: "pagado", repetido: false });
    expect(stocker.pedidos.get(r.numero)?.pagoPendiente).toBe(true); // lo levanta el worker (cola), no la API
    expect(enviados.some((e) => e.nombre === "cobro" && e.datos.numero === r.numero)).toBe(true);
    expect((await post("/v1/pagos/registrar", { pedido: r.numero, medio: "transferencia", monto: 1_600_000, referencia: "OP-778899", quien: "Caja" }, auth)).json().repetido).toBe(true);
    const ev = await pool.query("SELECT e.estado, e.actor FROM tienda.pedido_eventos e JOIN tienda.pedidos p ON p.id = e.pedido_id WHERE p.numero = $1 ORDER BY e.id", [r.numero]);
    expect(ev.rows.map((x) => x.estado)).toEqual(["reservando", "esperando_transferencia", "esperando_transferencia", "pagado"]);
  });
});

describe("vencimientos", () => {
  it("sólo el worker (credencial interna) los dispara", async () => {
    expect((await post("/v1/interno/vencer", {})).statusCode).toBe(404);
  });
  it("un pedido sin pagar a tiempo devuelve lo apartado y avisa", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("vence"))).json();
    expect(stocker.stock.get("QA-C-M")).toBe(3);
    await pool.query("UPDATE tienda.pedidos SET vence_en = now() - interval '1 minute' WHERE numero = $1", [r.numero]);
    enviados.length = 0;
    const v = await post("/v1/interno/vencer", {}, { "x-isu-interno": INTERNO });
    expect(v.json().vencidos).toBeGreaterThanOrEqual(1);
    expect(stocker.pedidos.get(r.numero)?.estado).toBe("cancelado");
    expect(stocker.stock.get("QA-C-M")).toBe(5);
    expect(mails("pedido_vencido").some((m) => m.datos.numero === r.numero)).toBe(true);
    // Y si después llega la plata, no se pierde: queda para revisar.
    await post("/v1/pagos/registrar", { pedido: r.numero, medio: "transferencia", monto: 1_600_000, referencia: "OP-TARDE", quien: "Caja" }, { authorization: `Bearer ${PAGOS}` });
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [r.numero])).rows[0].estado).toBe("pagado_tarde");
  });
});

describe("comprobante de transferencia", () => {
  it("imagen: se re-codifica y queda privada; el pedido pasa a «informada»", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("comp"))).json();
    const s = await app.inject({ method: "POST", url: `/v1/pedidos/${r.numero}/comprobante`, headers: { "content-type": "image/jpeg", "x-isu-acceso": r.acceso }, payload: await fotoPrueba() });
    expect(s.statusCode).toBe(201);
    expect((await get(`/v1/pedidos/${r.numero}`, { "x-isu-acceso": r.acceso })).json()).toMatchObject({ estado: "transferencia_informada", pago: { comprobanteSubido: true } });
    const archivos = await readdir(dirComp, { recursive: true });
    expect(archivos.some((a) => String(a).endsWith(".webp"))).toBe(true);
  });
  it("un comprobante subido no traba el stock para siempre: aguanta 72 h de revisión y después vence", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("compvence"))).json();
    await app.inject({ method: "POST", url: `/v1/pedidos/${r.numero}/comprobante`, headers: { "content-type": "image/jpeg", "x-isu-acceso": r.acceso }, payload: await fotoPrueba() });
    // Recién vencido: dentro de las 72 h de gracia, no se toca (sigue reservado para revisión manual).
    await pool.query("UPDATE tienda.pedidos SET vence_en = now() - interval '1 hour' WHERE numero = $1", [r.numero]);
    await post("/v1/interno/vencer", {}, { "x-isu-interno": INTERNO });
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [r.numero])).rows[0].estado).toBe("transferencia_informada");
    expect(stocker.pedidos.get(r.numero)?.estado).not.toBe("cancelado");
    // Pasadas las 72 h sin confirmar: se libera la mercadería.
    await pool.query("UPDATE tienda.pedidos SET vence_en = now() - interval '73 hours' WHERE numero = $1", [r.numero]);
    await post("/v1/interno/vencer", {}, { "x-isu-interno": INTERNO });
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [r.numero])).rows[0].estado).toBe("vencido");
    expect(stocker.pedidos.get(r.numero)?.estado).toBe("cancelado");
  });
  it("un «jpg» que es HTML → 400; sin acceso → 404; otro content-type → 415", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("comp2"))).json();
    const html = Buffer.from("<html><script>alert(1)</script></html>".repeat(10));
    expect((await app.inject({ method: "POST", url: `/v1/pedidos/${r.numero}/comprobante`, headers: { "content-type": "image/jpeg", "x-isu-acceso": r.acceso }, payload: html })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/v1/pedidos/${r.numero}/comprobante`, headers: { "content-type": "image/jpeg" }, payload: await fotoPrueba() })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/v1/pedidos/${r.numero}/comprobante`, headers: { "content-type": "text/html", "x-isu-acceso": r.acceso }, payload: "<h1>x</h1>" })).statusCode).toBe(415);
  });
});

describe("botón de arrepentimiento", () => {
  it("número y email sin la sesión ni el enlace del pedido: queda registrado para revisar, no cancela", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("arr3"))).json();
    const a = await post("/v1/arrepentimiento", { numero: r.numero, email: "qa-compra-arr3@test.com", nombre: "Ana" });
    expect(a.statusCode).toBe(201);
    expect(a.json().mensaje).not.toMatch(/cancelado/);
    expect(stocker.pedidos.get(r.numero)?.estado).toBe("aceptado");
  });
  it("pedido sin pagar, con el enlace del pedido: se cancela solo y se devuelve lo apartado", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("arr"))).json();
    const a = await post("/v1/arrepentimiento", { numero: r.numero, email: "qa-compra-arr@test.com", nombre: "Ana" }, { "x-isu-acceso": r.acceso });
    expect(a.statusCode).toBe(201);
    expect(a.json().codigo).toMatch(/^ARR-[A-Z0-9]{6}$/);
    expect(a.json().mensaje).toMatch(/quedó cancelado/);
    expect(stocker.pedidos.get(r.numero)?.estado).toBe("cancelado");
  });
  it("email que no es del pedido: se registra con código, pero no cancela nada ni manda mails", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("arr2"))).json();
    enviados.length = 0;
    const a = await post("/v1/arrepentimiento", { numero: r.numero, email: "qa-compra-intruso@test.com", nombre: "Xime" });
    expect(a.statusCode).toBe(201);
    expect(a.json().mensaje).not.toMatch(/cancelado/);
    expect(stocker.pedidos.get(r.numero)?.estado).toBe("aceptado");
    expect(mails("arrepentimiento")).toHaveLength(0);
  });
});

describe("carrito abandonado (recordatorio por mail)", () => {
  const mail = (n: string) => `qa-compra-car-${n}@test.com`;
  const fila = async (n: string) => (await pool.query("SELECT * FROM tienda.carritos_abandonados WHERE email = $1", [mail(n)])).rows[0];
  const anotar = (n: string, extra: Record<string, unknown> = {}) => post("/v1/carrito-recordatorio", { email: mail(n), items: [{ sku: "QA-C-M", cantidad: 2 }], acepto: true, ...extra });
  beforeEach(async () => { await cargarCatalogo(); });
  afterAll(async () => { await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'tiendaCerrada'"); });

  it("con el tilde: 204, se guarda el mail y SKU+cantidad (sólo los que existen), con un token de baja de 256 bits", async () => {
    const r = await anotar("a", { email: "  QA-Compra-Car-A@Test.com ", items: [{ sku: "QA-C-M", cantidad: 2 }, { sku: "QA-C-M", cantidad: 1 }, { sku: "NO-EXISTE", cantidad: 1 }] });
    expect([r.statusCode, r.body]).toEqual([204, ""]);
    const f = await fila("a");
    expect(f.items).toEqual([{ sku: "QA-C-M", cantidad: 3 }]);
    expect(Buffer.from(f.baja_token, "base64url")).toHaveLength(32);
    expect([f.recordado_en, f.convertido_en, f.baja_en]).toEqual([null, null, null]);
  });

  it("sin el tilde (falta, false o distinto de true) o con items de más: 400 y no se guarda nada", async () => {
    for (const [i, extra] of [{ acepto: false }, { acepto: "true" }, { acepto: undefined }, { items: Array.from({ length: 31 }, (_, k) => ({ sku: `S-${k}`, cantidad: 1 })) }, { items: [] }, { email: "no-es-mail" }].entries()) {
      const r = await anotar(`x${i}`, extra);
      expect(r.statusCode, JSON.stringify(extra)).toBe(400);
    }
    expect((await pool.query("SELECT 1 FROM tienda.carritos_abandonados WHERE email LIKE 'qa-compra-car-x%'")).rowCount).toBe(0);
    // Un carrito con puros SKU inexistentes: 204 y nada guardado.
    expect((await anotar("y", { items: [{ sku: "NO-EXISTE", cantidad: 1 }] })).statusCode).toBe(204);
    expect(await fila("y")).toBeUndefined();
  });

  it("la respuesta es idéntica exista o no el mail (no se puede averiguar quién tiene un carrito)", async () => {
    const nuevo = await anotar("b");
    const repetido = await anotar("b");
    for (const r of [nuevo, repetido]) expect([r.statusCode, r.body, r.headers["content-length"]]).toEqual([204, "", undefined]);
    expect(nuevo.headers).toEqual(expect.objectContaining({ "cache-control": "no-store" }));
    expect((await pool.query("SELECT 1 FROM tienda.carritos_abandonados WHERE email = $1", [mail("b")])).rowCount).toBe(1);
  });

  it("la baja borra los items, se respeta (reenviar el carrito no la vuelve a anotar) y el token falso también da 204", async () => {
    await anotar("c");
    const { baja_token } = await fila("c");
    const b = await post("/v1/carrito-recordatorio/baja", { token: baja_token });
    expect([b.statusCode, b.body]).toEqual([204, ""]);
    const f = await fila("c");
    expect(f.items).toEqual([]);
    expect(f.baja_en).not.toBeNull();
    const antes = f.baja_en;
    expect((await anotar("c", { items: [{ sku: "QA-C-L", cantidad: 1 }] })).statusCode).toBe(204);
    const despues = await fila("c");
    expect([despues.items, despues.baja_en, despues.recordado_en]).toEqual([[], antes, null]);
    // Token que no existe, o con formato raro: sin enterarse de nada más.
    expect((await post("/v1/carrito-recordatorio/baja", { token: "a".repeat(43) })).statusCode).toBe(204);
    expect((await post("/v1/carrito-recordatorio/baja", { token: "corto" })).statusCode).toBe(400);
  });

  it("un solo recordatorio por mail cada 90 días aunque cambie el carrito (y no se guardan items nuevos); pasados los 90, vuelve a anotarse", async () => {
    await anotar("d");
    // Como lo deja el worker al recordar: marcado y sin items.
    await pool.query("UPDATE tienda.carritos_abandonados SET recordado_en = now() - interval '3 hours', items = '[]' WHERE email = $1", [mail("d")]);
    const antes = await fila("d");
    for (const items of [[{ sku: "QA-C-M", cantidad: 2 }], [{ sku: "QA-C-L", cantidad: 1 }]]) {
      expect((await anotar("d", { items })).statusCode).toBe(204);
      const f = await fila("d");
      expect([f.recordado_en, f.items, f.actualizado_en]).toEqual([antes.recordado_en, [], antes.actualizado_en]);
    }
    // Aunque pase más de un día (antes se re-armaba a las 24 h).
    await pool.query("UPDATE tienda.carritos_abandonados SET recordado_en = now() - interval '30 days' WHERE email = $1", [mail("d")]);
    await anotar("d", { items: [{ sku: "QA-C-L", cantidad: 1 }] });
    expect((await fila("d")).recordado_en).not.toBeNull();
    expect((await fila("d")).items).toEqual([]);
    await pool.query("UPDATE tienda.carritos_abandonados SET recordado_en = now() - interval '91 days' WHERE email = $1", [mail("d")]);
    await anotar("d", { items: [{ sku: "QA-C-L", cantidad: 1 }] });
    const f = await fila("d");
    expect([f.recordado_en, f.items]).toEqual([null, [{ sku: "QA-C-L", cantidad: 1 }]]);
  });

  it("al crear un pedido con ese mail, el carrito queda convertido y sin items", async () => {
    await anotar("e", { email: "qa-compra-car-e@test.com" });
    const r = await post("/v1/pedidos", pedido("car-e"));
    expect(r.statusCode, r.body).toBe(201);
    const f = await fila("e");
    expect(f.convertido_en).not.toBeNull();
    expect(f.items).toEqual([]);
  });

  it("con la tienda apagada: 204 y no se guarda nada (la baja sigue andando)", async () => {
    await anotar("f");
    const { baja_token } = await fila("f");
    await pool.query(`INSERT INTO tienda.ajustes (clave, valor) VALUES ('tiendaCerrada', $1) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor`,
      [JSON.stringify({ activa: true, titulo: "Cerrado", mensaje: "Volvemos.", vuelve: "" })]);
    expect((await anotar("g")).statusCode).toBe(204);
    expect(await fila("g")).toBeUndefined();
    expect((await post("/v1/carrito-recordatorio/baja", { token: baja_token })).statusCode).toBe(204);
    expect((await fila("f")).baja_en).not.toBeNull();
    await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'tiendaCerrada'");
  });

  it("freno por mail (20 por hora) y por IP en las dos rutas (30 por hora)", async () => {
    for (let i = 0; i < 20; i++) expect((await anotar("h")).statusCode).toBe(204);
    expect((await anotar("h")).statusCode).toBe(429);
    for (let i = 0; i < 9; i++) expect((await anotar(`z${i}`)).statusCode).toBe(204);
    expect((await anotar("otro")).statusCode).toBe(429);
    for (let i = 0; i < 30; i++) expect((await post("/v1/carrito-recordatorio/baja", { token: "b".repeat(43) })).statusCode).toBe(204);
    expect((await post("/v1/carrito-recordatorio/baja", { token: "b".repeat(43) })).statusCode).toBe(429);
  });
});

describe("tienda apagada", () => {
  const apagar = (extra: Record<string, unknown> = {}) => pool.query(
    `INSERT INTO tienda.ajustes (clave, valor) VALUES ('tiendaCerrada', $1) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor`,
    [JSON.stringify({ activa: true, titulo: "Cerrado por balance", mensaje: "Volvemos con todo.", vuelve: "Volvemos el lunes 9 hs", ...extra })]);
  afterAll(async () => { await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'tiendaCerrada'"); });

  it("de fábrica está abierta, y la config pública informa el aviso cuando se apaga", async () => {
    await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'tiendaCerrada'");
    expect((await get("/v1/config")).json().tiendaCerrada).toMatchObject({ activa: false, titulo: "Volvemos pronto" });
    await apagar();
    expect((await get("/v1/config")).json().tiendaCerrada).toEqual({ activa: true, titulo: "Cerrado por balance", mensaje: "Volvemos con todo.", vuelve: "Volvemos el lunes 9 hs" });
  });

  it("no se puede cotizar ni crear un pedido nuevo: 503 con el mensaje del aviso, y no queda nada", async () => {
    await cargarCatalogo();
    await apagar();
    for (const [url, cuerpo] of [
      ["/v1/pedidos", pedido("cerrada")],
      ["/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }] }],
      ["/v1/envios/opciones", { items: [{ sku: "QA-C-M", cantidad: 1 }], destino: { cp: "1406", provincia: "CABA", localidad: "Flores" } }],
    ] as const) {
      const r = await post(url, cuerpo);
      expect(r.statusCode, url).toBe(503);
      expect(r.json(), url).toMatchObject({ error: "tienda_cerrada", mensaje: "Volvemos con todo.", titulo: "Cerrado por balance", vuelve: "Volvemos el lunes 9 hs" });
    }
    expect((await pool.query("SELECT 1 FROM tienda.pedidos WHERE email = 'qa-compra-cerrada@test.com'")).rowCount).toBe(0);
    // Al prenderla, se compra como siempre.
    await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'tiendaCerrada'");
    expect((await post("/v1/pedidos", pedido("cerrada"))).statusCode).toBe(201);
  });

  it("lo que ya se compró sigue andando: ver el pedido, el aviso de pago de Mercado Pago y el arrepentimiento", async () => {
    await cargarCatalogo();
    const r = (await post("/v1/pedidos", pedido("cerrada2", { medioPago: "mercadopago", items: [{ sku: "QA-C-M", cantidad: 1 }] }))).json();
    await apagar();
    expect((await get(`/v1/pedidos/${r.numero}`, { "x-isu-acceso": r.acceso })).statusCode).toBe(200);
    mp.pagos.set("7001", { id: 7001, status: "approved", external_reference: r.numero, transaction_amount: 10000, currency_id: "ARS" });
    expect((await post("/v1/pagos/mercadopago/aviso?type=payment&data.id=7001", {}, firmar("7001"))).json().aplicado).toBe(true);
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE numero = $1", [r.numero])).rows[0].estado).toBe("pagado");
    expect((await post("/v1/arrepentimiento", { numero: r.numero, email: "qa-compra-cerrada2@test.com", nombre: "Ana" })).statusCode).toBe(201);
  });

  it("un ajuste roto cuenta como tienda abierta", async () => {
    await cargarCatalogo();
    await pool.query(`INSERT INTO tienda.ajustes (clave, valor) VALUES ('tiendaCerrada', '"roto"') ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor`);
    expect((await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }] })).statusCode).toBe(200);
  });
});

describe("cupones", () => {
  const cupon = async (c: Record<string, unknown>) => {
    const d = { codigo: null, automatico: false, tipo: "porcentaje", valor: 10, alcance: "todo", categoria_ids: [], producto_ids: [], sobre_rebajas: true,
      minimo: 0, tope: null, escala: null, max_mayorista: 5, desde: null, hasta: null, usos_max: null, usos_por_cliente: null, activo: true, ...c };
    const { rows } = await pool.query(
      `INSERT INTO tienda.cupones (codigo, nombre, automatico, tipo, valor, alcance, categoria_ids, producto_ids, sobre_rebajas, minimo, desde, hasta, usos_max, usos_por_cliente, activo, tope, escala, max_mayorista, creado_por)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'qa') RETURNING id`,
      [d.codigo, `QA ${d.codigo ?? "promo"}`, d.automatico, d.tipo, d.valor, d.alcance, d.categoria_ids, d.producto_ids, d.sobre_rebajas, d.minimo, d.desde, d.hasta, d.usos_max, d.usos_por_cliente, d.activo, d.tope, d.escala ? JSON.stringify(d.escala) : null, d.max_mayorista]);
    return rows[0].id as number;
  };
  const carrito = async (extra: Record<string, unknown>) => (await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 2 }], medioPago: "mercadopago", ...extra })).json();
  const usos = async (id: number) => (await pool.query("SELECT usos FROM tienda.cupones WHERE id = $1", [id])).rows[0].usos;

  beforeEach(async () => {
    await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA %'");
    await pool.query("DELETE FROM tienda.descuentos WHERE nombre LIKE 'QA %'");
    await cargarCatalogo();
  });

  it("tope: bajo el tope descuenta el %, sobre el tope queda en el tope, sin tope sigue el %, con mínimo también; el cliente ve el tope", async () => {
    // Carrito de $20.000 (2 x $10.000): 10% = $2.000.
    await cupon({ codigo: "QATOPEALTO", tope: 500_000 });
    expect((await carrito({ cupon: "QATOPEALTO" })).descuentoCupon).toBe(200_000);
    await cupon({ codigo: "QATOPE", tope: 150_000 });
    const t = await carrito({ cupon: "QATOPE" });
    expect([t.descuentoCupon, t.total, t.cupon.tope]).toEqual([150_000, 1_850_000, 150_000]);
    await cupon({ codigo: "QASINTOPE" });
    expect((await carrito({ cupon: "QASINTOPE" })).descuentoCupon).toBe(200_000);
    await cupon({ codigo: "QATOPEMIN", tope: 150_000, minimo: 3_000_000 });
    expect((await carrito({ cupon: "QATOPEMIN" })).avisoCupon).toMatch(/compras desde/);
    await cupon({ codigo: "QATOPEMIN2", tope: 150_000, minimo: 1_000_000 });
    expect((await carrito({ cupon: "QATOPEMIN2" })).descuentoCupon).toBe(150_000);
    // Varias líneas: el tope se reparte y la suma cierra (por unidad, al peso).
    const m = await carrito({ cupon: "QATOPE", items: [{ sku: "QA-C-M", cantidad: 2 }, { sku: "QA-C-L", cantidad: 1 }] });
    expect(m.descuentoCupon).toBeLessThanOrEqual(150_000);
    expect(m.descuentoCupon).toBeGreaterThan(149_000);
    // Entre promociones automáticas, "el que más descuenta" ya cuenta con el tope.
    await cupon({ codigo: null, automatico: true, valor: 50, tope: 100_000 });
    await cupon({ codigo: null, automatico: true, valor: 10 });
    expect((await carrito({})).descuentoCupon).toBe(200_000);
  });

  it("la transferencia va siempre al final: su % se calcula sobre lo que queda después de la rebaja de la prenda y del cupón", async () => {
    const trans = (extra: Record<string, unknown> = {}) => carrito({ medioPago: "transferencia", ...extra });
    // 2 × $10.000 (mayorista $6.000). Sin ningún descuento: 20 % de $20.000.
    expect((await trans()).descuento).toBe(400_000);
    // Rebaja de la prenda 20 % → $16.000; la transferencia (20 %) es sobre $16.000, no sobre $20.000.
    await pool.query("INSERT INTO tienda.descuentos (nombre, porcentaje, alcance, creado_por) VALUES ('QA rebaja', 20, 'todo', 'qa')");
    const r = await trans();
    expect([r.subtotal, r.descuento, r.total]).toEqual([1_600_000, 320_000, 1_280_000]);
    // Más un cupón de 5 % (sobre $8.000 c/u = $400): quedan $15.200 y la transferencia es el 20 % de eso.
    await cupon({ codigo: "QATRANS5", valor: 5 });
    const c = await trans({ cupon: "QATRANS5" });
    expect([c.descuentoCupon, c.descuento, c.total]).toEqual([80_000, 304_000, 1_216_000]);
  });

  it("porcentaje: se aplica sobre el precio (mayúsculas y espacios no importan); uno que no existe avisa y no cambia nada", async () => {
    await cupon({ codigo: "QA10" });
    const c = await carrito({ cupon: " qa10 " });
    expect([c.subtotal, c.descuentoCupon, c.total, c.cupon]).toEqual([2_000_000, 200_000, 1_800_000, { codigo: "QA10", nombre: "QA QA10", envioGratis: false, tope: null, mezcla: null }]);
    const x = await carrito({ cupon: "NOEXISTE" });
    expect([x.descuentoCupon, x.total, x.cupon, x.avisoCupon]).toEqual([0, 2_000_000, null, "Ese cupón no existe. Revisá que esté bien escrito."]);
  });

  it("compra mínima, vencido, todavía no vigente y pausado: avisa por qué", async () => {
    await cupon({ codigo: "QAMIN", minimo: 3_000_000 });
    await cupon({ codigo: "QAVIEJO", hasta: new Date(Date.now() - 1000), desde: new Date(Date.now() - 86_400_000) });
    await cupon({ codigo: "QAFUTURO", desde: new Date(Date.now() + 86_400_000) });
    await cupon({ codigo: "QAPAUSA", activo: false });
    expect((await carrito({ cupon: "QAMIN" })).avisoCupon).toBe(`Este cupón es para compras desde ${formatearPesos(3_000_000)} (te faltan ${formatearPesos(1_000_000)}).`);
    expect((await carrito({ cupon: "QAVIEJO" })).avisoCupon).toBe("Ese cupón venció.");
    expect((await carrito({ cupon: "QAFUTURO" })).avisoCupon).toBe("Ese cupón todavía no está vigente.");
    expect((await carrito({ cupon: "QAPAUSA" })).avisoCupon).toBe("Ese cupón ya no está vigente.");
  });

  it("monto fijo: se reparte por unidad (al peso) y nunca pasa del monto", async () => {
    await cupon({ codigo: "QA5000", tipo: "monto", valor: 500_000 });
    const c = await carrito({ cupon: "QA5000", items: [{ sku: "QA-C-M", cantidad: 2 }, { sku: "QA-C-L", cantidad: 1 }] });
    expect(c.subtotal).toBe(3_200_000);
    expect(c.descuentoCupon).toBeLessThanOrEqual(500_000);
    expect(c.descuentoCupon).toBeGreaterThan(499_000);
    expect(c.descuentoCupon % 100).toBe(0);
    // Un monto mayor que la compra la deja en $0, no en negativo.
    await cupon({ codigo: "QAMUCHO", tipo: "monto", valor: 99_000_000 });
    const m = await carrito({ cupon: "QAMUCHO" });
    // …y nunca más que (precio − mayorista) por prenda: 2 × ($10.000 − $6.000).
    expect([m.descuentoCupon, m.total]).toEqual([800_000, 1_200_000]);
  });

  describe("piso del mayorista y cupón de mezcla", () => {
    const S = (n: number) => ({ sku: "QA-C-S", cantidad: n });   // $8.000, mayorista $5.000: 3.000 de margen por prenda
    const mezcla = (extra: Record<string, unknown> = {}) => cupon({ codigo: "QAMEZ", tipo: "mezcla", valor: 0, escala: [{ desde: 3, mayorista: 1 }, { desde: 5, mayorista: 2 }, { desde: 8, mayorista: 4 }], ...extra });

    it("el descuento de cada línea no pasa de (precio − mayorista); sin mayorista cargado, o con uno mayor que el precio, la línea no recibe descuento", async () => {
      await cupon({ codigo: "QAMITAD", valor: 50 });
      // 50% de $8.000 son $4.000, pero el margen es $3.000.
      expect((await carrito({ cupon: "QAMITAD", items: [S(2)] })).descuentoCupon).toBe(600_000);
      // Sin mayorista cargado: no se puede verificar el piso, no hay descuento (y no se dice por qué).
      const sin = await carrito({ cupon: "QAMITAD", items: [{ sku: "QA-C-NM", cantidad: 2 }] });
      expect([sin.descuentoCupon, sin.avisoCupon]).toEqual([0, "Este cupón no aplica a estas prendas."]);
      const mal = await carrito({ cupon: "QAMITAD", items: [{ sku: "QA-C-MAL", cantidad: 2 }] });
      expect([mal.descuentoCupon, mal.avisoCupon]).toEqual([0, "Este cupón no aplica a estas prendas."]);
      // Mezclado: sólo descuenta lo que tiene piso verificable.
      expect((await carrito({ cupon: "QAMITAD", items: [S(1), { sku: "QA-C-NM", cantidad: 3 }] })).descuentoCupon).toBe(300_000);
      // La rebaja masiva (relámpago, liquidación) tampoco baja de ahí: 90% de $8.000 queda en $5.000;
      // sin mayorista (o con uno mayor que el precio) no se puede verificar el piso y no hay rebaja.
      await pool.query("INSERT INTO tienda.descuentos (nombre, porcentaje, alcance, creado_por) VALUES ('QA piso', 90, 'todo', 'qa')");
      const r = await carrito({ items: [S(1), { sku: "QA-C-NM", cantidad: 1 }, { sku: "QA-C-MAL", cantidad: 1 }] });
      expect(r.lineas.map((l: { sku: string; precio: number }) => [l.sku, l.precio])).toEqual([["QA-C-S", 500_000], ["QA-C-NM", 900_000], ["QA-C-MAL", 500_000]]);
    });

    it("la transferencia tampoco baja de mayorista: lo que ya está en el piso no recibe el 20%, y sin mayorista cargado no hay descuento", async () => {
      const T = (items: { sku: string; cantidad: number }[], extra: Record<string, unknown> = {}) => carrito({ items, medioPago: "transferencia", ...extra });
      // 2 × $8.000 (mayorista $5.000): el 20% ($3.200) entra entero, quedan $12.800 ≥ $10.000.
      expect((await T([S(2)])).descuento).toBe(320_000);
      // Con el cupón del 50% cada una ya está en $5.000 (el piso): la transferencia no descuenta nada.
      await cupon({ codigo: "QAMITAD", valor: 50 });
      expect((await T([S(2)], { cupon: "QAMITAD" })).descuento).toBe(0);
      // Sin mayorista cargado, o mayor que el precio: nada.
      expect((await T([{ sku: "QA-C-NM", cantidad: 2 }])).descuento).toBe(0);
      expect((await T([{ sku: "QA-C-MAL", cantidad: 2 }])).descuento).toBe(0);
      // Mezclado ($17.000): el 20% serían $3.400, pero sólo la línea con piso verificable puede bajar: $3.000 de margen.
      expect((await T([S(1), { sku: "QA-C-NM", cantidad: 1 }])).descuento).toBe(300_000);
    });

    it("mezcla: los tramos llevan a mayorista las prendas más baratas (2, 3, 4, 5, 7 y 8 prendas)", async () => {
      await mezcla();
      const d = async (n: number) => (await carrito({ cupon: "QAMEZ", items: [S(n)] }));
      const falta = await d(2);
      expect([falta.descuentoCupon, falta.avisoCupon]).toEqual([0, "Sumá 1 prenda más y la más barata va a precio mayorista."]);
      expect(falta.cupon).toBeNull();
      for (const [n, esperado] of [[3, 300_000], [4, 300_000], [5, 600_000], [7, 599_900], [8, 1_200_000]] as const) {
        const r = await d(n);
        expect([n, r.descuentoCupon, r.total], `${n} prendas`).toEqual([n, esperado, n * 800_000 - esperado]);
      }
      // Lo que se le cuenta al cliente, sin el precio mayorista.
      expect((await d(5)).cupon.mezcla).toEqual({ unidades: 5, mayorista: 2, ahorro: 600_000, faltan: 3, siguiente: 4 });
      // (7 prendas: $6.000 de ahorro repartidos en 7 unidades al peso hacia abajo: $1 menos, nunca de más.)
      // Ya con el último tramo: nada más que sumar.
      expect((await d(8)).cupon.mezcla).toMatchObject({ mayorista: 4, faltan: null, siguiente: null });
    });

    it("mezcla: van a mayorista las MÁS BARATAS, aunque haya varias unidades por línea", async () => {
      await mezcla();
      // 3 prendas: 1 S ($8.000, margen $3.000) y 2 M ($10.000, margen $4.000): la más barata es la S.
      expect((await carrito({ cupon: "QAMEZ", items: [S(1), { sku: "QA-C-M", cantidad: 2 }] })).descuentoCupon).toBe(300_000);
      // 5 prendas: 1 S y 4 M; a mayorista las 2 más baratas: la S y una M.
      expect((await carrito({ cupon: "QAMEZ", items: [S(1), { sku: "QA-C-M", cantidad: 4 }] })).descuentoCupon).toBe(700_000);
      // Una sola línea con 5 unidades: 2 a mayorista, repartido entre las 5 (120.000 de $… cada una) y la suma cierra.
      const una = await carrito({ cupon: "QAMEZ", items: [S(5)] });
      expect(una.lineas[0].subtotal - una.descuentoCupon).toBe(5 * 800_000 - 600_000);
    });

    it("mezcla: el tope en pesos y el máximo de prendas a mayorista", async () => {
      await mezcla({ tope: 150_000 });
      expect((await carrito({ cupon: "QAMEZ", items: [S(5)] })).descuentoCupon).toBe(150_000);
      await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA %'");
      await mezcla({ max_mayorista: 1 });
      expect((await carrito({ cupon: "QAMEZ", items: [S(8)] })).descuentoCupon).toBe(300_000);
    });

    it("mezcla: respeta el mínimo, el alcance y las rebajas; sin mayorista cargado no hay descuento", async () => {
      await mezcla({ minimo: 10_000_000 });
      expect((await carrito({ cupon: "QAMEZ", items: [S(3)] })).avisoCupon).toMatch(/compras desde/);
      await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA %'");
      await mezcla({ alcance: "productos", producto_ids: [999_999_999] });
      expect((await carrito({ cupon: "QAMEZ", items: [S(3)] })).avisoCupon).toBe("Este cupón no aplica a los productos de tu carrito.");
      await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA %'");
      await mezcla();
      const sin = await carrito({ cupon: "QAMEZ", items: [{ sku: "QA-C-NM", cantidad: 4 }] });
      expect([sin.descuentoCupon, sin.avisoCupon]).toEqual([0, "Este cupón no aplica a estas prendas."]);
    });

    it("un solo cupón por compra: entre la mezcla escrita y una promoción automática gana la que más descuenta", async () => {
      await mezcla();
      await cupon({ codigo: null, automatico: true, valor: 10 });   // 10% de 3 × $8.000 = $2.400 < $3.000 de la mezcla
      const g = await carrito({ cupon: "QAMEZ", items: [S(3)] });
      expect([g.descuentoCupon, g.cupon.codigo, g.avisoCupon]).toEqual([300_000, "QAMEZ", null]);
      await cupon({ codigo: null, automatico: true, valor: 40 });   // 40% con piso: 3 × $3.000 = $9.000 > $3.000
      const p = await carrito({ cupon: "QAMEZ", items: [S(3)] });
      expect([p.descuentoCupon, p.cupon.codigo]).toEqual([900_000, null]);
      expect(p.avisoCupon).toMatch(/^La promoción/);
    });

    it("el precio mayorista no sale en ninguna respuesta pública", async () => {
      await pool.query("UPDATE tienda.variantes SET precio_mayorista = 612345 WHERE sku IN ('QA-C-NM', 'QA-C-S')");
      await mezcla();
      const cuerpos = [
        (await app.inject("/v1/productos/qa-remera-compra")).body,
        (await app.inject("/v1/productos?coleccion=nuevos")).body,
        (await app.inject("/v1/productos?categoria=mujer")).body,
        (await app.inject("/v1/config")).body,
        (await post("/v1/carrito", { items: [S(5), { sku: "QA-C-NM", cantidad: 1 }], cupon: "QAMEZ", medioPago: "mercadopago" })).body,
        (await post("/v1/carrito", { items: [S(1)], medioPago: "mercadopago" })).body,
      ];
      for (const b of cuerpos) {
        expect(b).not.toMatch(/612345|precio_?[Mm]ayorista/);
      }
      // Y la ficha existe de verdad (no es un 404 que "no filtra" por no devolver nada).
      expect(JSON.parse(cuerpos[0]!).variantes.length).toBeGreaterThan(3);
    });
  });

  it("orden: rebaja de la prenda → cupón → transferencia", async () => {
    await cupon({ codigo: "QA10" });
    const t = await carrito({ cupon: "QA10", medioPago: "transferencia" });
    // $20.000 − 10% = $18.000; − 20% transferencia = $14.400
    expect([t.descuentoCupon, t.descuento, t.total]).toEqual([200_000, 360_000, 1_440_000]);
  });

  it("no suma sobre prendas en oferta si así se configuró", async () => {
    await pool.query("INSERT INTO tienda.descuentos (nombre, porcentaje, alcance, creado_por) VALUES ('QA rebaja', 10, 'todo', 'qa')");
    await cupon({ codigo: "QASINOFERTA", sobre_rebajas: false });
    await cupon({ codigo: "QACONOFERTA" });
    const no = await carrito({ cupon: "QASINOFERTA" });
    expect([no.subtotal, no.descuentoCupon, no.avisoCupon]).toEqual([1_800_000, 0, "Este cupón no aplica a prendas que ya están en oferta."]);
    const si = await carrito({ cupon: "QACONOFERTA" });
    expect([si.subtotal, si.descuentoCupon]).toEqual([1_800_000, 180_000]);
  });

  it("sólo ciertas prendas o categorías", async () => {
    const pid = (await pool.query("SELECT id FROM tienda.productos WHERE stocker_id = $1", [BASE + 1])).rows[0].id;
    await cupon({ codigo: "QAOTRA", alcance: "productos", producto_ids: [pid + 999_999] });
    await cupon({ codigo: "QAESTA", alcance: "productos", producto_ids: [pid] });
    expect((await carrito({ cupon: "QAOTRA" })).avisoCupon).toBe("Este cupón no aplica a los productos de tu carrito.");
    expect((await carrito({ cupon: "QAESTA" })).descuentoCupon).toBe(200_000);
    const hombre = (await pool.query("SELECT id FROM tienda.categorias WHERE slug = 'hombre' AND padre_id IS NULL")).rows[0].id;
    const remeras = (await pool.query("SELECT c.id FROM tienda.categorias c JOIN tienda.categorias p ON p.id = c.padre_id WHERE p.slug = 'hombre' AND c.slug = 'remeras'")).rows[0].id;
    await pool.query("INSERT INTO tienda.producto_categorias VALUES ($1, $2)", [pid, remeras]);
    // Elegir "Hombre" incluye sus subcategorías.
    await cupon({ codigo: "QAHOMBRE", alcance: "categorias", categoria_ids: [hombre] });
    expect((await carrito({ cupon: "QAHOMBRE" })).descuentoCupon).toBe(200_000);
  });

  it("envío gratis: el envío queda en $0 (y la cotización lo dice)", async () => {
    await cupon({ codigo: "QAENVIO", tipo: "envio_gratis", valor: 0 });
    const sin = await carrito({ items: [{ sku: "QA-C-M", cantidad: 1 }], entrega: "envio" });
    const con = await carrito({ items: [{ sku: "QA-C-M", cantidad: 1 }], entrega: "envio", cupon: "QAENVIO" });
    expect([sin.envio, con.envio, con.total, con.cupon.envioGratis]).toEqual([790_000, 0, 1_000_000, true]);
  });

  it("promoción automática por monto: se aplica sola; si escribe un cupón que da menos, gana la promo (no se suman); avisa cuánto falta", async () => {
    await cupon({ automatico: true, valor: 15, minimo: 1_500_000 });
    await cupon({ codigo: "QA10" });
    const sola = await carrito({});
    expect([sola.descuentoCupon, sola.cupon.codigo, sola.cupon.nombre]).toEqual([300_000, null, "QA promo"]);
    const ambas = await carrito({ cupon: "QA10" });
    expect([ambas.descuentoCupon, ambas.cupon.codigo]).toEqual([300_000, null]);
    expect(ambas.avisoCupon).toMatch(/te descuenta más que el cupón/);
    const poca = await carrito({ items: [{ sku: "QA-C-M", cantidad: 1 }] });
    expect([poca.descuentoCupon, poca.promoCerca]).toEqual([0, { nombre: "QA promo", falta: 500_000 }]);
    // Una promo no se puede "escribir" como código.
    expect((await carrito({ cupon: "QA promo" })).avisoCupon).toMatch(/no existe/);
  });

  it("pedido con cupón: queda en el pedido; a Mercado Pago y a Stocker va el precio cobrado de verdad; cuenta el uso", async () => {
    const id = await cupon({ codigo: "QA10" });
    const r = await post("/v1/pedidos", pedido("cup1", { medioPago: "mercadopago", cupon: "qa10" }));
    expect(r.statusCode).toBe(201);
    const { numero, acceso } = r.json();
    const pref = mp.preferencias.at(-1)! as { items: Array<{ unit_price: number; quantity: number }> };
    expect(pref.items).toEqual([expect.objectContaining({ id: "QA-C-M", quantity: 2, unit_price: 9000 })]);
    const s = stocker.pedidos.get(numero)!;
    expect([s.items[0]!.precioUnitario, s.total]).toEqual([9000, 18000]);
    expect(s.pagoDetalle).toMatch(/^Mercado Pago · cupón QA10 \(QA QA10\) · vence/);
    const v = (await get(`/v1/pedidos/${numero}`, { "x-isu-acceso": acceso })).json();
    expect([v.subtotal, v.descuentoCupon, v.total, v.cupon]).toEqual([2_000_000, 200_000, 1_800_000, { codigo: "QA10", nombre: "QA QA10" }]);
    expect(await usos(id)).toBe(1);
    expect(mails("pedido_recibido").at(-1)?.datos).toMatchObject({ descuentoCupon: 200_000, cupon: "cupón QA10 (QA QA10)" });
  });

  it("topes: usos totales y por cliente (con el email del pedido)", async () => {
    await cupon({ codigo: "QAUNAVEZ", usos_por_cliente: 1 });
    expect((await post("/v1/pedidos", pedido("cup2", { cupon: "QAUNAVEZ" }))).statusCode).toBe(201);
    const otra = await post("/v1/pedidos", pedido("cup2", { cupon: "QAUNAVEZ" }));
    expect([otra.statusCode, otra.json().error, otra.json().mensaje]).toEqual([409, "cupon", "Ya usaste este cupón."]);
    // En el carrito, con el email, ya se avisa.
    expect((await carrito({ cupon: "QAUNAVEZ", email: "qa-compra-cup2@test.com" })).avisoCupon).toBe("Ya usaste este cupón.");
    expect((await post("/v1/pedidos", pedido("cup3", { cupon: "QAUNAVEZ" }))).statusCode).toBe(201);

    await cargarCatalogo(); // repone el stock simulado
    const id = await cupon({ codigo: "QAUNO", usos_max: 1 });
    expect((await post("/v1/pedidos", pedido("cup4", { cupon: "QAUNO" }))).statusCode).toBe(201);
    const agotado = await post("/v1/pedidos", pedido("cup5", { cupon: "QAUNO" }));
    expect([agotado.statusCode, agotado.json().mensaje]).toEqual([409, "Ese cupón ya se usó el máximo de veces."]);
    expect(await usos(id)).toBe(1);
  });

  it("dos compras a la vez con el último uso: entra una sola", async () => {
    const id = await cupon({ codigo: "QAULTIMO", usos_max: 1 });
    const rs = await Promise.all([post("/v1/pedidos", pedido("carrera1", { cupon: "QAULTIMO" })), post("/v1/pedidos", pedido("carrera2", { cupon: "QAULTIMO" }))]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await usos(id)).toBe(1);
  });

  it("si el pedido vence sin pagar, el uso se libera (y se vuelve a contar si igual lo pagan tarde)", async () => {
    const id = await cupon({ codigo: "QALIBERA", usos_max: 1 });
    const r = (await post("/v1/pedidos", pedido("cup6", { cupon: "QALIBERA" }))).json();
    expect(await usos(id)).toBe(1);
    await pool.query("UPDATE tienda.pedidos SET vence_en = now() - interval '1 minute' WHERE numero = $1", [r.numero]);
    await post("/v1/interno/vencer", {}, { "x-isu-interno": INTERNO });
    expect(await usos(id)).toBe(0);
    expect((await pool.query("SELECT vigente FROM tienda.cupon_usos WHERE cupon_id = $1", [id])).rows).toEqual([{ vigente: false }]);
    await post("/v1/pagos/registrar", { pedido: r.numero, medio: "transferencia", monto: 1_440_000, referencia: "OP-CUPON-TARDE", quien: "Caja" }, { authorization: `Bearer ${PAGOS}` });
    expect(await usos(id)).toBe(1);
  });

  it("sin stock en Stocker: el uso no queda contado", async () => {
    const id = await cupon({ codigo: "QASTOCK", usos_max: 5 });
    stocker.stock.set("QA-C-L", 0);
    const r = await post("/v1/pedidos", pedido("cup7", { cupon: "QASTOCK", items: [{ sku: "QA-C-L", cantidad: 1 }] }));
    expect(r.statusCode).toBe(409);
    expect(await usos(id)).toBe(0);
  });

  it("probar códigos a ciegas tiene freno por IP", async () => {
    await redis.flushdb(); // los carritos de arriba ya gastaron el límite general por minuto de esta IP
    let ultimo = 200;
    for (let i = 0; i < 42; i++) ultimo = (await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }], cupon: `ADIVINO${i}` })).statusCode;
    expect(ultimo).toBe(429);
    // Sin cupón, el carrito sigue andando.
    expect((await post("/v1/carrito", { items: [{ sku: "QA-C-M", cantidad: 1 }] })).statusCode).toBe(200);
  });
});
