import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { Redis } from "ioredis";
import { hash } from "@node-rs/argon2";
import { crearPool, migrar } from "@isu/db";
import { construirApp } from "../src/app.js";
import { leerEntorno } from "../src/entorno.js";
import type { Colas } from "../src/lib/colas.js";
import { codigo } from "../src/lib/totp.js";
import { ARGON_ADMIN } from "../src/modulos/admin/ingreso.js";
import { firmaOpinar } from "@isu/envios";
import { BANNERS_SUGERIDOS, MEDIOS_PAGO } from "@isu/shared";
import { armarBanner } from "../src/modulos/portada/banners.js";
import { promocionesVigentes } from "../src/lib/cupones.js";
import { armarPdfCatalogo, frenteYEspalda } from "../src/modulos/admin/catalogo.js";
import { PDFDocument } from "pdf-lib";
import { almacenDeComprobantes } from "@isu/almacen";

/*
 * Etapa 3: el backoffice por la API. Ingreso con doble factor, roles,
 * auditoría y cada pantalla (pedidos, productos, fotos, categorías,
 * descuentos, guías de talles, ajustes, usuarios), más lo que se ve del
 * lado de la tienda: Destacados/Nuevos, descuentos, guía de talles y outfits.
 */
const DB = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/stocker_test";
const REDIS = process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:6380/8";
const BASE = 7_500_000;
const INTERNO = "i".repeat(40);
const CLAVE_CIFRADO = Buffer.alloc(32, 7).toString("base64");

const pool = crearPool({ url: DB, max: 6 });
const redis = new Redis(REDIS, { maxRetriesPerRequest: 1 });
let app: Awaited<ReturnType<typeof construirApp>>;
let dirFotos = "";
let dirComprobantes = "";

const enviados: Array<{ tipo: string; nombre: string; datos: Record<string, unknown> }> = [];
const fotosEncoladas: string[] = [];
const colas: Colas = {
  async email(plantilla, para, datos) { enviados.push({ tipo: "email", nombre: plantilla, datos: { ...datos, para } }); },
  async stocker(nombre, datos) { enviados.push({ tipo: "stocker", nombre, datos }); },
  async envios(nombre, datos) { enviados.push({ tipo: "envios", nombre, datos }); },
  async fotosAuto(slugs) { fotosEncoladas.push(...slugs); },
  async cerrar() {},
};

// Stocker simulado (v3.39): sólo lo que usa el backoffice (cancelar y el feed de novedades).
const cancelados = new Set<string>();
const feed: Array<Record<string, unknown>> = [];
let servidor: http.Server;
async function levantarStocker() {
  servidor = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const enviar = (status: number, cuerpo: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(cuerpo)); };
    if (u.pathname.endsWith("/pedidos/resoluciones")) {
      // Cursor de mentira ("c:<posición>"): para la tienda es opaco.
      const desde = u.searchParams.get("desde");
      if (!desde) return enviar(200, { cursor: `c:${feed.length}`, cambios: [] });
      const i = Number(desde.slice(2));
      const cambios = feed.slice(i, i + Number(u.searchParams.get("limite") ?? 100));
      return enviar(200, { cursor: `c:${i + cambios.length}`, cambios, hayMas: false });
    }
    const m = /\/pedidos\/(ISU-\d+)\/cancelar$/.exec(u.pathname);
    if (!m) return enviar(404, { message: "No existe." });
    const ya = cancelados.has(m[1]!);
    cancelados.add(m[1]!);
    enviar(200, ya ? { accion: "ya_cancelado", pedidoId: 1 } : { accion: "cancelado", pedidoId: 1, liberadas: 1, yaSalio: false });
  });
  await new Promise<void>((r) => servidor.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
}

const ids: Record<string, number> = {};
async function producto(n: number, nombre: string, cat: string, categoria: string | null, variantes: Array<[string, string, string, number, number]>) {
  const slug = `qa-adm-${n}`;
  const p = await pool.query(
    `INSERT INTO tienda.productos (stocker_id, stocker_padre, nombre, slug, visible, stocker_categoria, categoria_id)
     VALUES ($1,$2,$3,$4,true,$5,COALESCE((SELECT h.id FROM tienda.categorias h JOIN tienda.categorias p ON p.id = h.padre_id WHERE p.slug || '/' || h.slug = $6), (SELECT id FROM tienda.categorias WHERE slug = $6 AND padre_id IS NULL))) RETURNING id, categoria_id`,
    [BASE + n, `QA-ADM-${n}`, nombre, slug, categoria, cat]);
  const id = p.rows[0].id;
  await pool.query("INSERT INTO tienda.producto_categorias VALUES ($1,$2)", [id, p.rows[0].categoria_id]);
  const colores = new Map<string, number>();
  let i = 0;
  for (const [color, hex, talle, precio, stock] of variantes) {
    if (!colores.has(color)) {
      const c = await pool.query("INSERT INTO tienda.producto_colores (producto_id, clave, nombre, hex, orden) VALUES ($1,$2,$2,$3,$4) RETURNING id", [id, color, hex, colores.size]);
      colores.set(color, c.rows[0].id);
    }
    i++;
    await pool.query("INSERT INTO tienda.variantes (producto_id, color_id, stocker_id, sku, talle, precio, stock, orden, precio_mayorista) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [id, colores.get(color), BASE * 10 + n * 100 + i, `QA-ADM-${n}-${i}`, talle, precio, stock, i, Math.floor(precio * 0.4)]); // mayorista bajo: el piso no estorba
  }
  ids[slug] = id;
  return { id, slug, colores };
}

const limpiar = async () => {
  await pool.query("DELETE FROM tienda.pedidos WHERE email LIKE 'qa-adm%'");
  await pool.query("DELETE FROM tienda.productos WHERE stocker_id >= $1 AND stocker_id < $2", [BASE, BASE + 1000]);
  await pool.query("DELETE FROM tienda.admins WHERE email LIKE 'qa-adm%'");
  await pool.query("DELETE FROM tienda.descuentos WHERE nombre LIKE 'QA adm%'");
  await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA adm%'");
  await pool.query("DELETE FROM tienda.guias_talles WHERE nombre LIKE 'QA adm%'");
  await pool.query("DELETE FROM tienda.categorias WHERE slug LIKE 'qa-adm%'");
  await pool.query("DELETE FROM tienda.redirecciones WHERE desde LIKE '/qa-adm%'");
  await pool.query("DELETE FROM tienda.banners WHERE alt LIKE 'QA adm%'");
  // Los eventos de verdad (Navidad…) quedan apagados y sin fechas; los de prueba se borran.
  await pool.query("UPDATE tienda.eventos SET activo = false, desde = NULL, hasta = NULL WHERE clave NOT LIKE 'qa-adm%'");
  await pool.query("DELETE FROM tienda.eventos WHERE clave LIKE 'qa-adm%'");
  // Ruleta: las cuentas de prueba (se llevan sus giros y cupones personales) y la ruleta como la deja la migración.
  await pool.query("DELETE FROM tienda.clientes WHERE email LIKE 'qa-adm-ruleta%'");
  await pool.query("DELETE FROM tienda.ruleta_giros WHERE cliente_id IS NULL");
  await pool.query("DELETE FROM tienda.cupones WHERE creado_por = 'ruleta' AND cliente_id IS NULL");
  await pool.query("UPDATE tienda.ruleta SET manual = false, con_eventos = true, cada_dias = 7, vence_dias = 30");
  await pool.query("DELETE FROM tienda.transferencias_recibidas WHERE externo LIKE 'qa-adm-%'");
};

const IP = { "x-isu-interno": INTERNO, "x-isu-ip": "10.9.9.9" };
const req = (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, token?: string, payload?: unknown) =>
  app.inject({ method, url, headers: { ...IP, ...(token ? { "x-isu-admin": token } : {}) }, ...(payload !== undefined ? { payload: payload as object } : {}) });

const ahora = () => Math.floor(Date.now() / 30_000);
const pasoTotp = ahora();
/* El servidor acepta el paso anterior, el actual y el siguiente, y nunca uno ya usado. */
const usados = new Map<string, number>();
function codigoNuevo(email: string) {
  const paso = Math.max((usados.get(email) ?? ahora() - 2) + 1, ahora() - 1);
  if (paso > ahora() + 1) throw new Error("demasiados ingresos seguidos para la prueba");
  usados.set(email, paso);
  return codigo(secretos.get(email)!, paso);
}
/** Ingreso completo: contraseña → doble factor (configurándolo si hace falta) → cambio de clave provisoria. */
async function ingresar(email: string, clave: string, nueva = "una-clave-nueva-larga") {
  const r1 = await req("POST", "/v1/admin/ingresar", undefined, { email, contrasena: clave });
  expect(r1.statusCode, r1.body).toBe(200);
  let pre = r1.json().token as string;
  if (r1.json().siguiente === "configurar_2fa") {
    secretos.set(email, (await req("POST", "/v1/admin/2fa/configurar", pre)).json().secreto);
    usados.delete(email);
  }
  const r2 = await req("POST", "/v1/admin/2fa", pre, { codigo: codigoNuevo(email) });
  expect(r2.statusCode, r2.body).toBe(200);
  pre = r2.json().token;
  if (r2.json().siguiente === "cambiar_clave") {
    const r3 = await req("POST", "/v1/admin/clave", pre, { actual: clave, nueva });
    expect(r3.statusCode, r3.body).toBe(204);
  }
  return pre;
}
const secretos = new Map<string, string>();
let dueno = "", operador = "", lectura = "";

beforeAll(async () => {
  await migrar(pool);
  await redis.flushdb();
  await limpiar();
  dirFotos = await mkdtemp(path.join(os.tmpdir(), "fotos-adm-"));
  dirComprobantes = await mkdtemp(path.join(os.tmpdir(), "comprobantes-adm-"));
  const urlStocker = await levantarStocker();
  app = await construirApp({
    env: leerEntorno({
      NODE_ENV: "test", LOG_LEVEL: "silent", DATABASE_URL: DB, REDIS_URL: REDIS, CACHE_SEGUNDOS: "0",
      INTERNO_TOKEN: INTERNO, FOTOS_TOKEN: "f".repeat(40), ADMIN_CLAVE_CIFRADO: CLAVE_CIFRADO, FOTOS_DIR: dirFotos, COMPROBANTES_DIR: dirComprobantes,
      STOCKER_API_URL: urlStocker, STOCKER_TOKEN: "s".repeat(30), MP_ACCESS_TOKEN: "m".repeat(30), MP_WEBHOOK_SECRET: "w".repeat(30),
    }),
    pool, redis, colas,
  });
  await app.ready();
  await pool.query("INSERT INTO tienda.admins (email, nombre, hash, rol) VALUES ('qa-adm-dueno@test.com','Dueña QA',$1,'dueno')", [await hash("provisoria-1", ARGON_ADMIN)]);

  // Catálogo de "Mujer" para outfits, guías y descuentos.
  await producto(1, "Remera qa adm lisa", "mujer/remeras-y-tops", "Remeras", [
    ["negro", "#111111", "S", 1_000_000, 5], ["negro", "#111111", "M", 1_000_000, 5], ["rojo", "#c62828", "M", 1_100_000, 3], ["negro", "#111111", "L", 1_000_000, 0],
  ]);
  await producto(2, "Jogger qa adm frisa", "mujer/pantalones-y-calzas", "Joggers", [["gris", "#8a8a8a", "M", 2_000_000, 4], ["verde", "#2e7d4f", "M", 2_000_000, 4]]);
  await producto(3, "Campera qa adm puffer", "mujer/buzos-y-camperas", "Camperas", [["negro", "#111111", "M", 5_000_000, 2]]);
  await producto(4, "Remera qa adm nena", "ninos", "Remeras", [["rosa", "#f2a7bd", "8", 700_000, 5], ["rosa", "#f2a7bd", "10", 700_000, 5]]);
  await producto(5, "Top qa adm crop", "mujer/remeras-y-tops", "Tops", [["blanco", "#ffffff", "M", 900_000, 5], ["blanco", "#ffffff", "XXL", 900_000, 5]]);
});
afterAll(async () => {
  await limpiar();
  await app.close();
  await new Promise<void>((r) => servidor.close(() => r()));
  await redis.quit();
  await pool.end();
});

describe("ingreso con doble factor", () => {
  it("contraseña mal → 401 igual que un email que no existe", async () => {
    const a = await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-dueno@test.com", contrasena: "mal" });
    const b = await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-nadie@test.com", contrasena: "mal" });
    expect([a.statusCode, b.statusCode]).toEqual([401, 401]);
    expect(a.json().mensaje).toBe(b.json().mensaje);
  });
  it("sin el segundo paso no se entra a nada; con clave provisoria, sólo a cambiarla", async () => {
    const r1 = await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-dueno@test.com", contrasena: "provisoria-1" });
    expect(r1.json().siguiente).toBe("configurar_2fa");
    const pre = r1.json().token;
    expect((await req("GET", "/v1/admin/resumen", pre)).statusCode).toBe(401);
    const rc = await req("POST", "/v1/admin/2fa/configurar", pre);
    const { secreto, url } = rc.json();
    expect(url).toMatch(/^otpauth:\/\/totp\/.*secret=/);
    secretos.set("qa-adm-dueno@test.com", secreto);
    expect((await req("POST", "/v1/admin/2fa", pre, { codigo: "000000" })).statusCode).toBe(401);
    usados.set("qa-adm-dueno@test.com", pasoTotp);
    const r2 = await req("POST", "/v1/admin/2fa", pre, { codigo: codigo(secreto, pasoTotp) });
    expect(r2.json().siguiente).toBe("cambiar_clave");
    // El token del primer paso ya no sirve.
    expect((await req("GET", "/v1/admin/yo", pre)).statusCode).toBe(401);
    const tok = r2.json().token;
    expect((await req("GET", "/v1/admin/resumen", tok)).json().error).toBe("cambiar_clave");
    expect((await req("POST", "/v1/admin/clave", tok, { actual: "provisoria-1", nueva: "corta" })).statusCode).toBe(400);
    expect((await req("POST", "/v1/admin/clave", tok, { actual: "provisoria-1", nueva: "una-clave-nueva-larga" })).statusCode).toBe(204);
    expect((await req("GET", "/v1/admin/resumen", tok)).statusCode).toBe(200);
    dueno = tok;
  });
  it("el mismo código no sirve dos veces", async () => {
    const r1 = await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-dueno@test.com", contrasena: "una-clave-nueva-larga" });
    expect(r1.json().siguiente).toBe("codigo");
    const r = await req("POST", "/v1/admin/2fa", r1.json().token, { codigo: codigo(secretos.get("qa-adm-dueno@test.com")!, pasoTotp) });
    expect(r.statusCode).toBe(401);
  });
  it("30 minutos sin uso cierran la sesión", async () => {
    const tok = await ingresar("qa-adm-dueno@test.com", "una-clave-nueva-larga");
    await pool.query("UPDATE tienda.admin_sesiones SET visto_en = now() - interval '31 minutes' WHERE id = encode(sha256(convert_to($1, 'UTF8')), 'hex')", [tok]);
    expect((await req("GET", "/v1/admin/yo", tok)).statusCode).toBe(401);
  });
  it("5 intentos fallidos bloquean 30 minutos", async () => {
    await pool.query("INSERT INTO tienda.admins (email, nombre, hash, rol) VALUES ('qa-adm-bloq@test.com','B',$1,'lectura')", [await hash("provisoria-9", ARGON_ADMIN)]);
    // La auditoría no se borra entre corridas: se cuenta desde acá.
    const desde = (await pool.query("SELECT COALESCE(max(id), 0) AS id FROM tienda.auditoria")).rows[0].id;
    for (let i = 0; i < 5; i++) await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-bloq@test.com", contrasena: "mal" });
    const r = await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-bloq@test.com", contrasena: "provisoria-9" });
    expect(r.statusCode).toBe(423);
    const aud = await pool.query("SELECT count(*)::int AS n FROM tienda.auditoria WHERE actor = 'qa-adm-bloq@test.com' AND accion = 'ingreso_fallido' AND id > $1", [desde]);
    expect(aud.rows[0].n).toBe(5);
  });
});

describe("usuarios y roles", () => {
  it("el dueño crea usuarios con clave provisoria; cada rol ve lo suyo", async () => {
    const op = await req("POST", "/v1/admin/usuarios", dueno, { email: "QA-ADM-op@test.com", nombre: "Operador", rol: "operador" });
    expect(op.statusCode).toBe(201);
    const le = await req("POST", "/v1/admin/usuarios", dueno, { email: "qa-adm-lec@test.com", nombre: "Lectura", rol: "lectura" });
    expect((await req("POST", "/v1/admin/usuarios", dueno, { email: "qa-adm-lec@test.com", nombre: "Otra", rol: "lectura" })).statusCode).toBe(409);
    operador = await ingresar("qa-adm-op@test.com", op.json().claveProvisoria);
    lectura = await ingresar("qa-adm-lec@test.com", le.json().claveProvisoria);
    expect((await req("GET", "/v1/admin/productos", lectura)).statusCode).toBe(200);
    expect((await req("PATCH", `/v1/admin/productos/${ids["qa-adm-1"]}`, lectura, { visible: false })).json().error).toBe("sin_permiso");
    expect((await req("GET", "/v1/admin/ajustes", operador)).json().error).toBe("sin_permiso");
    expect((await req("GET", "/v1/admin/usuarios", operador)).statusCode).toBe(403);
    expect((await req("GET", "/v1/admin/auditoria", operador)).statusCode).toBe(403);
  });
  it("no se puede sacar al último dueño ni desactivarse a uno mismo", async () => {
    const yo = (await pool.query("SELECT id FROM tienda.admins WHERE email = 'qa-adm-dueno@test.com'")).rows[0].id;
    expect((await req("PATCH", `/v1/admin/usuarios/${yo}`, dueno, { activo: false })).json().error).toBe("propio");
    const otros = await pool.query("SELECT count(*)::int AS n FROM tienda.admins WHERE rol = 'dueno' AND activo AND email NOT LIKE 'qa-adm%'");
    if (otros.rows[0].n === 0) {
      const op = (await pool.query("SELECT id FROM tienda.admins WHERE email = 'qa-adm-op@test.com'")).rows[0].id;
      expect((await req("PATCH", `/v1/admin/usuarios/${op}`, dueno, { rol: "lectura" })).statusCode).toBe(200);
      expect((await req("PATCH", `/v1/admin/usuarios/${op}`, dueno, { rol: "operador" })).statusCode).toBe(200);
      // Cambiarle el rol cierra sus sesiones.
      expect((await req("GET", "/v1/admin/yo", operador)).statusCode).toBe(401);
      operador = await ingresar("qa-adm-op@test.com", "una-clave-nueva-larga", "otra-clave-nueva-larga");
    }
  });
  it("restablecer: clave provisoria nueva, doble factor de cero, sesiones cerradas", async () => {
    const lec = (await pool.query("SELECT id FROM tienda.admins WHERE email = 'qa-adm-lec@test.com'")).rows[0].id;
    const r = await req("POST", `/v1/admin/usuarios/${lec}/restablecer`, dueno);
    expect(r.json().claveProvisoria).toHaveLength(16);
    expect((await req("GET", "/v1/admin/yo", lectura)).statusCode).toBe(401);
    const r1 = await req("POST", "/v1/admin/ingresar", undefined, { email: "qa-adm-lec@test.com", contrasena: r.json().claveProvisoria });
    expect(r1.json().siguiente).toBe("configurar_2fa");
  });
});

describe("productos: destacados, nuevos, edición masiva", () => {
  it("etapa 12: el producto se abre por su slug (la dirección del backoffice no lleva el id)", async () => {
    const porId = (await req("GET", `/v1/admin/productos/${ids["qa-adm-2"]}`, operador)).json();
    const porSlug = await req("GET", "/v1/admin/productos/s/qa-adm-2", operador);
    expect(porSlug.statusCode, porSlug.body).toBe(200);
    expect(porSlug.json()).toEqual(porId);
    expect(porSlug.json().producto).toMatchObject({ slug: "qa-adm-2", nombre: "Jogger qa adm frisa" });
    expect((await req("GET", "/v1/admin/productos/s/no-existe-qa", operador)).statusCode).toBe(404);
    expect((await req("GET", "/v1/admin/productos/s/qa-adm-2")).statusCode).toBe(401);
  });
  it("las casillas Destacado y Nuevo arman las colecciones de la tienda", async () => {
    const id = ids["qa-adm-3"]!;
    enviados.length = 0;
    const r = await req("PATCH", `/v1/admin/productos/${id}`, operador, { destacado: true, nuevo: true, destacadoOrden: -500 });
    expect(r.statusCode, r.body).toBe(200);
    expect(enviados.some((e) => e.nombre === "invalidar" && (e.datos.slugs as string[]).includes("qa-adm-3"))).toBe(true);
    const d = (await app.inject("/v1/productos?coleccion=destacados&limite=50")).json().productos;
    expect(d[0].slug).toBe("qa-adm-3");
    const n = (await app.inject("/v1/productos?coleccion=nuevos&limite=50")).json().productos;
    expect(n.find((p: { slug: string }) => p.slug === "qa-adm-3")).toMatchObject({ nuevo: true });
    const det = (await req("GET", `/v1/admin/productos/${id}`, operador)).json();
    expect(det.producto).toMatchObject({ destacado: true, nuevo: true, parteOutfitSugerida: "abrigo" });
    const aud = await pool.query("SELECT detalle FROM tienda.auditoria WHERE accion = 'editar_producto' AND entidad_id = $1 ORDER BY id DESC LIMIT 1", [String(id)]);
    expect(aud.rows[0].detalle).toMatchObject({ destacado: true });
  });
  it("masivo: nuevo a varios; lo recién marcado va primero; destildar lo saca", async () => {
    const r = await req("POST", "/v1/admin/productos/masivo", operador, { ids: [ids["qa-adm-1"], ids["qa-adm-2"]], cambios: { nuevo: true } });
    expect(r.json()).toEqual({ ok: true, productos: 2 });
    const n = (await app.inject("/v1/productos?coleccion=nuevos&limite=200")).json().productos.map((p: { slug: string }) => p.slug);
    expect(n.indexOf("qa-adm-1")).toBeLessThan(n.indexOf("qa-adm-3"));
    await req("POST", "/v1/admin/productos/masivo", operador, { ids: [ids["qa-adm-2"]], cambios: { nuevo: false } });
    const n2 = (await app.inject("/v1/productos?coleccion=nuevos&limite=200")).json().productos.map((p: { slug: string }) => p.slug);
    expect(n2).not.toContain("qa-adm-2");
  });
  it("filtros del listado y cambios que no se aceptan", async () => {
    const d = (await req("GET", "/v1/admin/productos?filtro=destacados&q=qa%20adm", operador)).json();
    expect(d.productos.map((p: { sku: string }) => p.sku)).toEqual(["QA-ADM-3"]);
    const sinSeo = async () => (await req("GET", "/v1/admin/productos?filtro=sin_seo&q=qa%20adm", operador)).json().productos.map((p: { id: number }) => p.id);
    expect(await sinSeo()).toContain(ids["qa-adm-4"]);
    expect((await req("PATCH", `/v1/admin/productos/${ids["qa-adm-4"]}`, operador, { seoTitulo: "Remera nena" })).statusCode).toBe(200);
    expect(await sinSeo()).not.toContain(ids["qa-adm-4"]);
    await req("PATCH", `/v1/admin/productos/${ids["qa-adm-4"]}`, operador, { seoTitulo: "" });
    expect((await req("PATCH", `/v1/admin/productos/${ids["qa-adm-1"]}`, operador, { precio: 1 })).statusCode).toBe(400);
    expect((await req("PATCH", `/v1/admin/productos/${ids["qa-adm-1"]}`, operador, { categorias: [999999] })).statusCode).toBe(400);
    expect((await req("PATCH", "/v1/admin/productos/99999999", operador, { visible: true })).statusCode).toBe(404);
  });
  it("editar el nombre lo fija (la sincronización con Stocker ya no lo pisa)", async () => {
    await req("PATCH", `/v1/admin/productos/${ids["qa-adm-5"]}`, operador, { nombre: "Top qa adm crop cuadrillé" });
    const r = await pool.query("SELECT nombre, nombre_fijo FROM tienda.productos WHERE id = $1", [ids["qa-adm-5"]]);
    expect(r.rows[0]).toEqual({ nombre: "Top qa adm crop cuadrillé", nombre_fijo: true });
  });
});

describe("fotos", () => {
  const jpg = () => sharp({ create: { width: 900, height: 1200, channels: 3, background: "#c33" } }).jpeg().toBuffer();
  const subir = async (id: number, q: string, cuerpo: Buffer, tipo = "image/jpeg") =>
    app.inject({ method: "POST", url: `/v1/admin/productos/${id}/fotos?${q}`, headers: { ...IP, "x-isu-admin": operador, "content-type": tipo }, payload: cuerpo });
  it("sube, guarda los 3 tamaños en webp y respeta el tope de 5 generales", async () => {
    const id = ids["qa-adm-3"]!;
    const color = (await pool.query("SELECT id FROM tienda.producto_colores WHERE producto_id = $1", [id])).rows[0].id;
    const r = await subir(id, `tipo=color&color=${color}`, await jpg());
    expect(r.statusCode, r.body).toBe(201);
    // Etapa 12: la dirección pública de la foto no lleva el id del producto.
    expect(r.json().clave).toMatch(/^p\/[a-f0-9]{12}\/[a-f0-9]{16}$/);
    const [, carpeta, nombre] = r.json().clave.split("/");
    const archivos = await readdir(path.join(dirFotos, "p", carpeta));
    expect(archivos.filter((a) => a.startsWith(nombre)).sort()).toEqual([`${nombre}-1200.webp`, `${nombre}-400.webp`, `${nombre}-800.webp`]);
    // Las generales tienen su propio tope de 5, aparte de las del color.
    for (let i = 0; i < 5; i++) expect((await subir(id, `tipo=exhibicion`, await jpg())).statusCode).toBe(201);
    const tope = await subir(id, `tipo=exhibicion`, await jpg());
    expect(tope.statusCode).toBe(409);
    expect(tope.json().error).toBe("tope_fotos");
  });
  it("rechaza lo que no es imagen y el color de otro producto", async () => {
    expect((await subir(ids["qa-adm-1"]!, "tipo=exhibicion", Buffer.from("%PDF-1.4 hola"))).json().error).toBe("foto_invalida");
    expect((await subir(ids["qa-adm-1"]!, "tipo=exhibicion", Buffer.from("x"), "application/pdf")).statusCode).toBe(415);
    const otro = (await pool.query("SELECT id FROM tienda.producto_colores WHERE producto_id = $1", [ids["qa-adm-3"]])).rows[0].id;
    expect((await subir(ids["qa-adm-1"]!, `tipo=color&color=${otro}`, await jpg())).json().error).toBe("color");
  });
  it("fotos generadas con IA (isu-fotos): con su clave, siempre con modelo del color pedido, y volver a subir la misma la reemplaza", async () => {
    const slug = "qa-adm-1";
    const prod = ids[slug]!;
    const color = (await pool.query("SELECT id, clave FROM tienda.producto_colores WHERE producto_id = $1 ORDER BY id LIMIT 1", [prod])).rows[0];
    const subirIa = (q: string, cuerpo: Buffer, clave = "f".repeat(40)) =>
      app.inject({ method: "POST", url: `/v1/interno/fotos/${slug}?${q}`, headers: { ...IP, authorization: `Bearer ${clave}`, "content-type": "image/jpeg" }, payload: cuerpo });
    const antes = (await pool.query("SELECT count(*)::int AS n FROM tienda.fotos WHERE producto_id = $1", [prod])).rows[0].n;
    // Sin clave o con otra: 401, y no entra nada.
    expect((await subirIa(`color=${color.clave}&origen=ia/X/Frente`, await jpg(), "otra".repeat(10))).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: `/v1/interno/fotos/${slug}?color=${color.clave}&origen=ia/X/Frente`, headers: { ...IP, "content-type": "image/jpeg" }, payload: await jpg() })).statusCode).toBe(401);
    // Origen inválido o color que no es del producto.
    expect((await subirIa(`color=${color.clave}&origen=otro/X`, await jpg())).statusCode).toBe(400);
    expect((await subirIa(`color=no-existe&origen=ia/X/Frente`, await jpg())).statusCode).toBe(404);
    expect((await subirIa(`color=${color.clave}&origen=ia/X/Frente`, Buffer.from("%PDF-1.4 hola"))).json().error).toBe("foto_invalida");
    // Entra como exhibición del color.
    const uno = await subirIa(`color=${color.clave}&origen=ia/X/Frente&alt=Frente`, await jpg());
    expect(uno.statusCode, uno.body).toBe(201);
    const fila = (await pool.query("SELECT tipo, color_id, origen, alt, orden FROM tienda.fotos WHERE id = $1", [uno.json().id])).rows[0];
    expect(fila).toMatchObject({ tipo: "exhibicion", color_id: color.id, origen: "ia/X/Frente", alt: "Frente" });
    // tipo=color: la prenda sola, que es la que se ve en el selector de color.
    const sola = await subirIa(`color=${color.clave}&origen=ia/X/Solo-Frente&tipo=color`, await jpg());
    expect(sola.statusCode, sola.body).toBe(201);
    expect((await pool.query("SELECT tipo FROM tienda.fotos WHERE id = $1", [sola.json().id])).rows[0].tipo).toBe("color");
    expect((await subirIa(`color=${color.clave}&origen=ia/X/Otra&tipo=raro`, await jpg())).statusCode).toBe(400);
    // Sacar una foto subida por isu-fotos: con la clave, y sólo las de origen ia/.
    const quitar = (o: string, clave = "f".repeat(40)) => app.inject({ method: "DELETE", url: `/v1/interno/fotos/${slug}?origen=${o}`, headers: { ...IP, authorization: `Bearer ${clave}` } });
    expect((await quitar("ia/X/Costado", "otra".repeat(10))).statusCode).toBe(401);
    expect((await quitar("ia/X/Solo-Frente")).json().borradas).toBe(1);
    expect((await subirIa(`color=${color.clave}&origen=ia/X/Solo-Frente&tipo=color`, await jpg())).statusCode).toBe(201);
    // reemplazar=1: salen las fotos viejas del color (sin origen) y entran las nuevas.
    const vieja = (await pool.query("INSERT INTO tienda.fotos (producto_id, tipo, color_id, orden, clave, alt, origen) VALUES ($1,'color',$2,9,'p/vieja-test/x','vieja','importada/1') RETURNING id", [prod, color.id])).rows[0].id;
    const general = (await pool.query("INSERT INTO tienda.fotos (producto_id, tipo, orden, clave, alt) VALUES ($1,'exhibicion',9,'p/general-test/x','general') RETURNING id", [prod])).rows[0].id;
    expect((await subirIa(`color=${color.clave}&origen=ia/X/Costado&reemplazar=1`, await jpg())).statusCode).toBe(201);
    expect((await pool.query("SELECT count(*)::int AS n FROM tienda.fotos WHERE id = $1", [vieja])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM tienda.fotos WHERE id = $1", [general])).rows[0].n).toBe(0);
    // La misma de nuevo (regenerada): reemplaza, no duplica, y conserva el lugar.
    const dos = await subirIa(`color=${color.clave}&origen=ia/X/Frente`, await jpg());
    expect(dos.statusCode, dos.body).toBe(201);
    const ahora = (await pool.query("SELECT id, orden FROM tienda.fotos WHERE producto_id = $1 AND origen = 'ia/X/Frente'", [prod])).rows;
    expect(ahora).toEqual([{ id: dos.json().id, orden: fila.orden }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM tienda.fotos WHERE producto_id = $1", [prod])).rows[0].n).toBe(antes + 3);
    await pool.query("DELETE FROM tienda.fotos WHERE producto_id = $1 AND origen LIKE 'ia/%'", [prod]);
  });
  it("ordenar y borrar", async () => {
    const fotos = (await req("GET", `/v1/admin/productos/${ids["qa-adm-3"]}`, operador)).json().fotos as Array<{ id: number }>;
    const orden = fotos.map((f) => f.id).reverse();
    expect((await req("POST", `/v1/admin/productos/${ids["qa-adm-3"]}/fotos/orden`, operador, { ids: orden })).json().ordenadas).toBe(6);
    expect((await req("DELETE", `/v1/admin/fotos/${orden[0]}`, operador)).statusCode).toBe(200);
    expect((await req("DELETE", `/v1/admin/fotos/${orden[0]}`, operador)).statusCode).toBe(404);
  });
});

describe("video del producto", () => {
  // Lo mínimo de un MP4: la caja ftyp con su marca y el códec en algún lado.
  const mp4 = (marca = "isom", codec = "avc1") => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${marca}`), Buffer.alloc(12), Buffer.from(`moov${codec}`), Buffer.alloc(2000, 7)]);
  const subir = (id: number, cuerpo: Buffer) =>
    app.inject({ method: "POST", url: `/v1/admin/productos/${id}/video`, headers: { ...IP, "x-isu-admin": operador, "content-type": "video/mp4" }, payload: cuerpo });
  const publico = async () => (await app.inject("/v1/productos/qa-adm-2")).json().video;

  it("entra como borrador, se publica, se sirve por partes, se descarga y se borra", async () => {
    const id = ids["qa-adm-2"]!;
    for (const malo of [Buffer.from("no es un video"), mp4("qt  "), mp4("isom", "hvc1")]) expect((await subir(id, malo)).json().error).toBe("video_invalido");
    const r = await subir(id, mp4());
    expect(r.statusCode, r.body).toBe(201);
    const clave = r.json().clave as string;
    expect(clave).toMatch(/^v\/[a-f0-9]{12}\/[a-f0-9]{16}\.mp4$/);
    // Borrador: el backoffice lo ve, la tienda no.
    expect((await req("GET", `/v1/admin/productos/${id}`, operador)).json().producto.video).toEqual({ clave, publicado: false });
    expect(await publico()).toBeNull();
    expect((await req("PATCH", `/v1/admin/productos/${id}/video`, operador, { publicado: true })).statusCode).toBe(200);
    expect(await publico()).toBe(clave);
    // Por partes (Safari no reproduce sin eso).
    const parte = await app.inject({ url: `/fotos/${clave}`, headers: { range: "bytes=0-9" } });
    expect(parte.statusCode).toBe(206);
    expect(parte.headers["content-range"]).toBe(`bytes 0-9/${mp4().length}`);
    expect(parte.rawPayload.length).toBe(10);
    expect((await app.inject({ url: `/fotos/${clave}`, headers: { range: "bytes=999999-" } })).statusCode).toBe(416);
    // La descarga lleva el nombre del producto.
    const d = await req("GET", `/v1/admin/productos/${id}/video/descarga`, operador);
    expect(d.statusCode).toBe(200);
    expect(d.headers["content-disposition"]).toBe('attachment; filename="qa-adm-2.mp4"');
    // Cambiarlo lo vuelve a borrador.
    expect((await subir(id, mp4())).json().clave).not.toBe(clave);
    expect(await publico()).toBeNull();
    expect((await req("DELETE", `/v1/admin/productos/${id}/video`, operador)).statusCode).toBe(200);
    expect((await req("DELETE", `/v1/admin/productos/${id}/video`, operador)).statusCode).toBe(404);
    expect((await req("PATCH", `/v1/admin/productos/${id}/video`, operador, { publicado: true })).statusCode).toBe(404);
  });
});

describe("categorías y descuentos", () => {
  it("categorías: alta, dos niveles como máximo, no se borra con productos", async () => {
    const mujer = (await pool.query("SELECT id FROM tienda.categorias WHERE slug = 'mujer' AND padre_id IS NULL")).rows[0].id;
    const r = await req("POST", "/v1/admin/categorias", operador, { nombre: "QA Vestidos", slug: "qa-adm-vestidos", padreId: mujer });
    expect(r.statusCode).toBe(201);
    expect((await req("POST", "/v1/admin/categorias", operador, { nombre: "QA nieta", slug: "qa-adm-nieta", padreId: r.json().id })).json().error).toBe("niveles");
    expect((await req("POST", "/v1/admin/categorias", operador, { nombre: "QA Vestidos", slug: "qa-adm-vestidos", padreId: mujer })).json().error).toBe("slug");
    expect((await req("DELETE", `/v1/admin/categorias/${mujer}`, operador)).json().error).toBe("en_uso");
    expect((await req("DELETE", `/v1/admin/categorias/${r.json().id}`, operador)).statusCode).toBe(200);
  });
  it("un descuento por producto baja el precio en la tienda y muestra el de antes", async () => {
    const mal = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm malo", porcentaje: 20, alcance: "productos" });
    expect(mal.statusCode).toBe(400);
    const r = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm jogger", porcentaje: 20, alcance: "productos", productoIds: [ids["qa-adm-2"]] });
    expect(r.statusCode).toBe(201);
    const p = (await app.inject("/v1/productos/qa-adm-2")).json();
    expect(p).toMatchObject({ precio: 1_600_000, precioLista: 2_000_000, descuento: 20 });
    // Vencido: deja de aplicar.
    await req("PUT", `/v1/admin/descuentos/${r.json().id}`, dueno, { nombre: "QA adm jogger", porcentaje: 20, alcance: "productos", productoIds: [ids["qa-adm-2"]], hasta: "2020-01-02T00:00:00Z", desde: "2020-01-01T00:00:00Z" });
    expect((await app.inject("/v1/productos/qa-adm-2")).json().descuento).toBeNull();
  });
  it("relámpago: separado de los descuentos normales, tope de 48 h y programado no se muestra antes de tiempo", async () => {
    const en = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const slugs = async () => (await app.inject("/v1/productos?coleccion=relampago")).json().productos.map((x: { slug: string }) => x.slug);
    const ficha = async () => (await app.inject("/v1/productos/qa-adm-2")).json();
    // Un descuento normal que termina pronto YA NO es relámpago.
    const normal = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm corto", porcentaje: 35, alcance: "productos", productoIds: [ids["qa-adm-2"]], hasta: en(5) });
    expect(normal.statusCode, normal.body).toBe(201);
    expect((await ficha()).descuento).toBe(35);
    expect((await ficha()).descuentoHasta).toBeNull();
    expect(await slugs()).not.toContain("qa-adm-2");
    expect((await app.inject("/v1/config")).json().relampago).toBeNull();
    // Y la pantalla de descuentos normales no lista ni toca los relámpagos (ni al revés).
    await req("DELETE", `/v1/admin/descuentos/${normal.json().id}`, dueno);
    const cuerpo = { nombre: "QA adm relámpago", porcentaje: 35, productoIds: [ids["qa-adm-2"]] };
    expect((await req("POST", "/v1/admin/relampagos", dueno, { ...cuerpo, hasta: en(49) })).statusCode).toBe(400);
    expect((await req("POST", "/v1/admin/relampagos", dueno, { ...cuerpo, desde: en(10), hasta: en(60) })).statusCode).toBe(400);
    expect((await req("POST", "/v1/admin/relampagos", dueno, { ...cuerpo, desde: en(10), hasta: en(5) })).statusCode).toBe(400);
    // Programado: empieza en 2 h y dura 24 h; todavía no se ve.
    const desde = en(2), hasta = en(26);
    const prog = await req("POST", "/v1/admin/relampagos", dueno, { ...cuerpo, desde, hasta });
    expect(prog.statusCode, prog.body).toBe(201);
    expect((await ficha()).descuento).toBeNull();
    expect(await slugs()).not.toContain("qa-adm-2");
    expect((await app.inject("/v1/config")).json().relampago).toBeNull();
    const lista = (await req("GET", "/v1/admin/relampagos", operador)).json().relampagos.find((r: { id: number }) => r.id === prog.json().id);
    expect(lista).toMatchObject({ estado: "programado", porcentaje: 35 });
    expect(lista.productos[0]).toMatchObject({ id: ids["qa-adm-2"], precio: 2_000_000, precioFinal: 1_300_000, mayorista: 800_000, margenSobrePiso: 500_000 });
    expect((await req("GET", "/v1/admin/descuentos", operador)).json().descuentos.some((d: { id: number }) => d.id === prog.json().id)).toBe(false);
    expect((await req("PUT", `/v1/admin/descuentos/${prog.json().id}`, dueno, { nombre: "QA adm x", porcentaje: 5, alcance: "todo" })).statusCode).toBe(404);
    // Empieza ya: sale en la colección, con fin y cartel.
    const ya = en(-0.01);
    expect((await req("PUT", `/v1/admin/relampagos/${prog.json().id}`, dueno, { ...cuerpo, desde: ya, hasta })).statusCode).toBe(200);
    const f = await ficha();
    expect(f.descuentoHasta).toBe(hasta);
    expect(f.descuento).toBe(35);
    expect(await slugs()).toContain("qa-adm-2");
    expect((await app.inject("/v1/config")).json().relampago).toEqual({ porcentaje: 35, hasta });
    // Desactivado: sin descuento ni fin.
    await req("PUT", `/v1/admin/relampagos/${prog.json().id}`, dueno, { ...cuerpo, desde: ya, hasta, activo: false });
    expect((await ficha()).descuentoHasta).toBeNull();
    expect(await slugs()).not.toContain("qa-adm-2");
  });
  it("relámpagos: sugerencias con el piso mayorista (80 % del máximo, mínimo 10) y sin productos ya rebajados", async () => {
    const sug = async () => (await req("GET", "/v1/admin/relampagos/sugerencias", operador)).json().sugerencias as Array<{ id: number; porcentaje: number; descuentoMaximo: number; margenSobrePiso: number }>;
    // Mayorista = 40 % del precio: máximo 60 % -> sugerido floor(0,8 × 60) = 48.
    expect((await sug()).find((s) => s.id === ids["qa-adm-2"])).toMatchObject({ porcentaje: 48, descuentoMaximo: 60 });
    // Piso ajustado (máximo 12 %): 0,8 × 12 = 9 < 10 -> no se sugiere.
    await pool.query("UPDATE tienda.variantes SET precio_mayorista = precio * 88 / 100 WHERE producto_id = $1 AND stocker_id = (SELECT min(stocker_id) FROM tienda.variantes WHERE producto_id = $1)", [ids["qa-adm-2"]]);
    expect((await sug()).some((s) => s.id === ids["qa-adm-2"])).toBe(false);
    // Una variante con stock sin mayorista: tampoco.
    await pool.query("UPDATE tienda.variantes SET precio_mayorista = precio * 40 / 100 WHERE producto_id = $1", [ids["qa-adm-2"]]);
    expect((await sug()).some((s) => s.id === ids["qa-adm-2"])).toBe(true);
    await pool.query("UPDATE tienda.variantes SET precio_mayorista = NULL WHERE producto_id = $1 AND stocker_id = (SELECT min(stocker_id) FROM tienda.variantes WHERE producto_id = $1)", [ids["qa-adm-2"]]);
    expect((await sug()).some((s) => s.id === ids["qa-adm-2"])).toBe(false);
    await pool.query("UPDATE tienda.variantes SET precio_mayorista = precio * 40 / 100 WHERE producto_id = $1", [ids["qa-adm-2"]]);
    // Ya tiene un descuento programado: tampoco.
    const d = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm futuro", porcentaje: 10, alcance: "productos", productoIds: [ids["qa-adm-2"]], desde: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await sug()).some((s) => s.id === ids["qa-adm-2"])).toBe(false);
    await req("DELETE", `/v1/admin/descuentos/${d.json().id}`, dueno);
    expect((await sug()).some((s) => s.id === ids["qa-adm-2"])).toBe(true);
  });
});

describe("guías de talles", () => {
  const guia = (extra: Record<string, unknown> = {}) => ({
    nombre: "QA adm remera regular", tipo: "adulto", medidas: ["pecho", "cintura", "largo"],
    filas: [
      { talle: "S", valores: [[86, 91], [70, 75], [68, 68]] },
      { talle: "M", valores: [[91, 96], [75, 80], [70, 70]] },
      { talle: "L", valores: [[96, 101], [80, 85], [72, 72]] },
    ],
    nota: "Medidas del cuerpo en cm.", ...extra,
  });
  let guiaId = 0;
  it("valida los talles según el tipo (niños 4–16, adulto XS–5XL)", async () => {
    const r = await req("POST", "/v1/admin/guias-talles", operador, guia({ filas: [{ talle: "10", valores: [[1, 2], null, null] }] }));
    expect(r.statusCode).toBe(400);
    expect((await req("POST", "/v1/admin/guias-talles", operador, guia({ medidas: ["pecho", "pecho"] }))).statusCode).toBe(400);
    const ok = await req("POST", "/v1/admin/guias-talles", operador, guia());
    expect(ok.statusCode, ok.body).toBe(201);
    guiaId = ok.json().id;
    expect((await req("POST", "/v1/admin/guias-talles", operador, guia({ nombre: "QA ADM remera regular" }))).json().error).toBe("nombre");
  });
  it("lista los productos que coinciden con los talles de la guía", async () => {
    const c = (await req("GET", `/v1/admin/guias-talles/${guiaId}/candidatos?q=qa%20adm`, operador)).json();
    const skus = c.productos.map((p: { sku: string }) => p.sku).sort();
    // La de nena (8/10) y el top con XXL no coinciden.
    expect(skus).toEqual(["QA-ADM-1", "QA-ADM-2", "QA-ADM-3"]);
    const todos = (await req("GET", `/v1/admin/guias-talles/${guiaId}/candidatos?q=qa%20adm&solo=todos`, operador)).json();
    expect(todos.productos.find((p: { sku: string }) => p.sku === "QA-ADM-5")).toMatchObject({ coincide: false, talles: ["M", "XXL"] });
  });
  it("asociada, la ficha del producto la muestra; al editarla se regeneran esas fichas", async () => {
    fotosEncoladas.length = 0;
    const r = await req("POST", `/v1/admin/guias-talles/${guiaId}/productos`, operador, { agregar: [ids["qa-adm-1"], ids["qa-adm-2"], ids["qa-adm-3"]] });
    expect(r.json().cambiados).toBe(3);
    // Asignar la guía manda a dibujar su imagen de cada producto.
    expect(fotosEncoladas.sort()).toEqual(["qa-adm-1", "qa-adm-2", "qa-adm-3"]);
    const p = (await app.inject("/v1/productos/qa-adm-1")).json();
    expect(p.guiaTalles).toMatchObject({ nombre: "QA adm remera regular", tipo: "adulto" });
    expect(p.guiaTalles.medidas.map((m: { clave: string; tipo: string }) => `${m.clave}:${m.tipo}`)).toEqual(["pecho:cuerpo", "cintura:cuerpo", "largo:prenda"]);
    expect(p.guiaTalles.filas.map((f: { talle: string }) => f.talle)).toEqual(["S", "M", "L"]);
    enviados.length = 0; fotosEncoladas.length = 0;
    await req("PUT", `/v1/admin/guias-talles/${guiaId}`, operador, guia({ nota: "Nueva nota" }));
    const inv = enviados.find((e) => e.nombre === "invalidar")!;
    expect((inv.datos.slugs as string[]).sort()).toEqual(["qa-adm-1", "qa-adm-2", "qa-adm-3"]);
    expect(fotosEncoladas.sort()).toEqual(["qa-adm-1", "qa-adm-2", "qa-adm-3"]); // y editar la guía, lo mismo
    expect((await app.inject("/v1/productos/qa-adm-1")).json().guiaTalles.nota).toBe("Nueva nota");
  });
  it("sin guía, la ficha no muestra ninguna", async () => {
    expect((await app.inject("/v1/productos/qa-adm-5")).json().guiaTalles).toBeNull();
  });
  it("etapa 12: cada guía tiene su nombre en la dirección (slug), sin acentos y sin repetirse", async () => {
    const l = (await req("GET", "/v1/admin/guias-talles", operador)).json().guias.find((g: { id: number }) => g.id === guiaId);
    expect(l.slug).toBe("qa-adm-remera-regular");
    const d = await req("GET", "/v1/admin/guias-talles/s/qa-adm-remera-regular", operador);
    expect(d.statusCode, d.body).toBe(200);
    expect(d.json().guia).toMatchObject({ id: guiaId, slug: "qa-adm-remera-regular", nombre: "QA adm remera regular" });
    expect((await req("GET", "/v1/admin/guias-talles/s/no-existe-qa", operador)).statusCode).toBe(404);
    const a = await req("POST", "/v1/admin/guias-talles", operador, guia({ nombre: "QA adm Ñandú tallé" }));
    expect(a.statusCode, a.body).toBe(201);
    expect(a.json().slug).toBe("qa-adm-nandu-talle");
    // Otro nombre que da la misma dirección: se le agrega -2.
    const b = (await req("POST", "/v1/admin/guias-talles", operador, guia({ nombre: "QA adm ñandu talle!" }))).json();
    expect(b.slug).toBe("qa-adm-nandu-talle-2");
    // Al cambiarle el nombre, cambia la dirección.
    const c = await req("PUT", `/v1/admin/guias-talles/${b.id}`, operador, guia({ nombre: "QA adm Ñandú largo" }));
    expect(c.json()).toMatchObject({ ok: true, slug: "qa-adm-nandu-largo" });
    // Cambiarle otra cosa no la mueve.
    expect((await req("PUT", `/v1/admin/guias-talles/${a.json().id}`, operador, guia({ nombre: "QA adm Ñandú tallé", nota: "otra" }))).json().slug).toBe("qa-adm-nandu-talle");
    // «nueva» es la dirección de crear una guía: nunca es un slug.
    const cli = await pool.connect();
    try {
      await cli.query("BEGIN");
      const n = await cli.query(`INSERT INTO tienda.guias_talles (nombre, tipo, medidas, filas) VALUES ('Nueva', 'adulto', '["pecho"]', '[{"talle":"M"}]') RETURNING slug`);
      expect(n.rows[0].slug).toBe("nueva-guia");
    } finally { await cli.query("ROLLBACK"); cli.release(); }
  });
});

describe("armá tu outfit", () => {
  const pedir = (b: Record<string, unknown>) => app.inject({ method: "POST", url: "/v1/outfits", payload: { para: "mujer", presupuesto: 100_000_00, ...b } });
  const deQa = (piezas: Array<{ slug: string }>) => piezas.every((p) => p.slug.startsWith("qa-adm-"));
  it("arma arriba + abajo en el talle pedido, dentro del presupuesto", async () => {
    const r = await pedir({ talle: "M", presupuesto: 100_000_00 });
    expect(r.statusCode, r.body).toBe(200);
    const o = r.json().outfits.filter((x: { piezas: Array<{ slug: string }> }) => deQa(x.piezas));
    expect(o.length).toBeGreaterThan(0);
    for (const x of r.json().outfits) {
      expect(x.piezas.map((p: { parte: string }) => p.parte)).toEqual(["arriba", "abajo"]);
      expect(x.total).toBeLessThanOrEqual(100_000_00);
      for (const p of x.piezas) if (p.slug.startsWith("qa-adm")) expect(p.talle).toBe("M");
    }
    // Rojo + verde no combinan: nunca salen juntos.
    const colores = r.json().outfits.map((x: { piezas: Array<{ color: { clave: string } }> }) => x.piezas.map((p) => p.color?.clave).sort().join("+"));
    expect(colores).not.toContain("rojo+verde");
  });
  it("sin plata suficiente dice desde cuánto hay", async () => {
    const r = (await pedir({ talle: "M", presupuesto: 500_00, partes: ["arriba", "abajo", "abrigo"] })).json();
    expect(r.motivo).toBe("presupuesto");
    expect(r.minimo).toBeGreaterThan(500_00);
  });
  it("con medidas en vez de talle usa la guía de cada prenda", async () => {
    // Con pecho 88 le va S; el jogger y la campera sólo hay en M: se pide sólo la parte de arriba.
    const r = (await pedir({ medidas: { pecho: 88, cintura: 72 }, presupuesto: 100_000_00, partes: ["arriba"] })).json();
    const qa = r.outfits.flatMap((x: { piezas: Array<{ slug: string; talle: string; talleRecomendado: boolean }> }) => x.piezas).filter((p: { slug: string }) => p.slug === "qa-adm-1");
    expect(qa.length).toBeGreaterThan(0);
    expect(qa.every((p: { talle: string; talleRecomendado: boolean }) => p.talle === "S" && p.talleRecomendado)).toBe(true);
    // El top sin guía no puede recomendarse por medidas.
    expect(JSON.stringify(r)).not.toContain("qa-adm-5");
  });
  it("preferencia de color: al menos una prenda de esa familia", async () => {
    const r = (await pedir({ talle: "M", familias: ["rojos"] })).json();
    for (const x of r.outfits) expect(x.piezas.some((p: { color: { hex: string } }) => p.color?.hex === "#c62828")).toBe(true);
  });
  it("cambiar una prenda: alternativas con lo que queda del presupuesto", async () => {
    const r = (await pedir({ talle: "M", presupuesto: 3_000_000, reemplazar: { parte: "arriba", fijos: ["QA-ADM-2-1"], excluir: [] } })).json();
    expect(r.alternativas.length).toBeGreaterThan(0);
    expect(r.alternativas.every((p: { precio: number; parte: string }) => p.precio <= 1_000_000 && p.parte === "arriba")).toBe(true);
  });
  it("valida: talle o medidas, presupuesto razonable", async () => {
    expect((await pedir({})).statusCode).toBe(400);
    expect((await pedir({ talle: "M", presupuesto: -1 })).statusCode).toBe(400);
    expect((await pedir({ talle: "M", medidas: { pecho: 9999 } })).statusCode).toBe(400);
  });
});

describe("pedidos", () => {
  const crear = async (estado: string, medio = "local") => {
    const r = await pool.query(
      `INSERT INTO tienda.pedidos (acceso_hash,email,nombre,apellido,telefono,dni,entrega,local_retiro,medio_pago,subtotal,total,estado,vence_en)
       VALUES ($1,'qa-adm-cli@test.com','Ana','QA','1','2','retiro','Flores',$2,1000000,1000000,$3, now() + interval '1 day') RETURNING numero`, ["c".repeat(64), medio, estado]);
    return r.rows[0].numero as string;
  };
  it("registrar el cobro en el local lo marca pagado y le avisa a Stocker", async () => {
    const n = await crear("a_pagar_en_local");
    enviados.length = 0;
    const r = await req("POST", `/v1/admin/pedidos/${n}/pago`, dueno, { medio: "local", monto: 1000000, referencia: "caja-1" });
    expect(r.json()).toMatchObject({ estado: "pagado" });
    expect(enviados.some((e) => e.nombre === "cobro")).toBe(true);
    expect((await req("POST", `/v1/admin/pedidos/${n}/entrega`, operador, { estado: "entregado" })).json().error).toBe("transicion");
    expect((await req("POST", `/v1/admin/pedidos/${n}/entrega`, operador, { estado: "retirado" })).statusCode).toBe(200);
    const d = (await req("GET", `/v1/admin/pedidos/${n}`, operador)).json();
    expect(d.eventos.map((e: { estado: string }) => e.estado)).toEqual(["pagado", "retirado"]);
    expect(d.pedido.acceso_hash).toBeUndefined();
  });
  it("el origen del pedido sale en el detalle y en la lista (sin origen: null)", async () => {
    const n = await crear("a_pagar_en_local");
    const m = await crear("a_pagar_en_local");
    await pool.query("UPDATE tienda.pedidos SET origen = $2 WHERE numero = $1", [n, JSON.stringify({ fuente: "instagram", medio: "bio", campana: "lanzamiento" })]);
    expect((await req("GET", `/v1/admin/pedidos/${n}`, operador)).json().pedido.origen).toEqual({ fuente: "instagram", medio: "bio", campana: "lanzamiento" });
    const lista = (await req("GET", "/v1/admin/pedidos?q=qa-adm-cli", operador)).json().pedidos as Array<{ numero: string; origen: unknown }>;
    expect(lista.find((x) => x.numero === n)?.origen).toMatchObject({ fuente: "instagram" });
    expect(lista.find((x) => x.numero === m)?.origen).toBeNull();
  });
  it("cancelar uno pendiente devuelve lo apartado en Stocker", async () => {
    const n = await crear("esperando_transferencia", "transferencia");
    const r = await req("POST", `/v1/admin/pedidos/${n}/cancelar`, operador, { motivo: "Lo pidió la clienta" });
    expect(r.json()).toMatchObject({ estado: "cancelado", reembolsar: false });
    expect(cancelados.has(n)).toBe(true);
    expect((await req("POST", `/v1/admin/pedidos/${n}/cancelar`, operador, { motivo: "otra vez" })).statusCode).toBe(409);
  });
  it("uno ya cobrado se cancela sólo si el feed de Stocker no dice que salió (y sin feed todavía, no)", async () => {
    await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'cursorNovedadesStocker'");
    const a = await crear("pagado");
    expect((await req("POST", `/v1/admin/pedidos/${a}/cancelar`, operador, { motivo: "Sin feed no se sabe" })).json().error).toBe("no_cancelable");
    await pool.query("INSERT INTO tienda.ajustes (clave, valor) VALUES ('cursorNovedadesStocker', $1)", [JSON.stringify(`c:${feed.length}`)]);
    const b = await crear("pagado");
    feed.push({ pedidoExterno: b, cambio: "despachado", estado: "aceptado", estadoEnvio: "despachado", despachadoEn: new Date().toISOString(), en: new Date().toISOString() });
    expect((await req("POST", `/v1/admin/pedidos/${b}/cancelar`, operador, { motivo: "Ya salió" })).json().error).toBe("no_cancelable");
    expect(cancelados.has(b)).toBe(false);
    const r = await req("POST", `/v1/admin/pedidos/${a}/cancelar`, operador, { motivo: "Sigue en el depósito" });
    expect(r.json()).toMatchObject({ estado: "cancelado", reembolsar: true });
    expect(cancelados.has(a)).toBe(true);
    await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'cursorNovedadesStocker'");
  });
  it("notas internas y buscador", async () => {
    const n = await crear("a_pagar_en_local");
    await req("POST", `/v1/admin/pedidos/${n}/notas`, operador, { notas: "Viene el sábado" });
    const l = (await req("GET", "/v1/admin/pedidos?q=qa-adm-cli", operador)).json();
    expect(l.total).toBeGreaterThanOrEqual(3);
    expect((await req("GET", `/v1/admin/pedidos/${n}`, operador)).json().pedido.notas_internas).toBe("Viene el sábado");
    // Comodines de LIKE escapados: "%" no trae todo.
    expect((await req("GET", "/v1/admin/pedidos?q=%25%25%25", operador)).json().total).toBe(0);
  });
  it("etapa 12: los comprobantes se bajan por su número dentro del pedido, no por su id", async () => {
    const n = await crear("esperando_transferencia", "transferencia");
    const pid = (await pool.query("SELECT id FROM tienda.pedidos WHERE numero = $1", [n])).rows[0].id as number;
    const alm = almacenDeComprobantes({ COMPROBANTES_DIR: dirComprobantes })!;
    for (const [i, t] of ["uno", "dos"].entries()) {
      const clave = `c/${pid}/${"a".repeat(23)}${i}.pdf`;
      await alm.guardar(clave, Buffer.from(`%PDF-1.4 ${t}`), "application/pdf");
      await pool.query("INSERT INTO tienda.comprobantes (pedido_id, clave, tipo, bytes) VALUES ($1, $2, 'application/pdf', 12)", [pid, clave]);
    }
    const d = (await req("GET", `/v1/admin/pedidos/${n}`, operador)).json();
    expect(d.comprobantes.map((c: { n: number }) => c.n)).toEqual([1, 2]);
    expect(JSON.stringify(d.comprobantes)).not.toMatch(/"(id|clave)"/);
    const r = await req("GET", `/v1/admin/pedidos/${n}/comprobantes/2`, operador);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(r.headers["content-disposition"]).toBe(`attachment; filename="comprobante-${n}-2.pdf"`);
    expect(r.body).toContain("dos");
    expect((await req("GET", `/v1/admin/pedidos/${n}/comprobantes/3`, operador)).statusCode).toBe(404);
    expect((await req("GET", `/v1/admin/pedidos/${n}/comprobantes/0`, operador)).statusCode).toBe(400);
    expect((await req("GET", `/v1/admin/pedidos/${n}/comprobantes/1`)).statusCode).toBe(401);
  });
});

describe("ajustes (sólo el dueño)", () => {
  it("valida cada clave y rechaza las desconocidas", async () => {
    const mal = await req("PUT", "/v1/admin/ajustes", dueno, { datosTransferencia: { titular: "X", cuit: "1", banco: "B", cbu: "123", alias: "a" } });
    expect(mal.statusCode).toBe(400);
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { hackeado: true })).statusCode).toBe(400);
    expect((await req("PUT", "/v1/admin/ajustes", dueno, JSON.parse('{"__proto__": {"x": 1}}'))).statusCode).toBe(400);
    const ok = await req("PUT", "/v1/admin/ajustes", dueno, { avisoUltimas: 4 });
    expect(ok.json()).toEqual({ ok: true, guardados: ["avisoUltimas"] });
    expect((await app.inject("/v1/config")).json().avisoUltimas).toBe(4);
    await req("PUT", "/v1/admin/ajustes", dueno, { avisoUltimas: 3 });
  });
  it("medios de pago: se apagan con el ajuste (validado, sólo el dueño, auditado) y no salen en la tienda; no se apagan todos", async () => {
    try {
      expect((await app.inject("/v1/config")).json().mediosPago).toContain("mercadopago");
      for (const malo of [["efectivo"], "local", [...MEDIOS_PAGO], [...MEDIOS_PAGO, "local"]]) {
        expect((await req("PUT", "/v1/admin/ajustes", dueno, { mediosPagoApagados: malo })).statusCode, JSON.stringify(malo)).toBe(400);
      }
      expect((await req("PUT", "/v1/admin/ajustes", operador, { mediosPagoApagados: ["pagofacil"] })).json().error).toBe("sin_permiso");
      expect((await req("PUT", "/v1/admin/ajustes", dueno, { mediosPagoApagados: ["pagofacil", "pagofacil"] })).json()).toEqual({ ok: true, guardados: ["mediosPagoApagados"] });
      const medios = (await app.inject("/v1/config")).json().mediosPago;
      expect(medios).not.toContain("pagofacil");
      expect(medios).toContain("mercadopago");
      expect((await req("GET", "/v1/admin/auditoria?entidad=ajuste", dueno)).json().registros[0].detalle.mediosPagoApagados).toEqual(["pagofacil"]);
      // Cualquier rol ve el estado; sólo booleanos, nunca el valor de una credencial.
      const est = await req("GET", "/v1/admin/medios-pago", operador);
      expect(est.json()).toEqual({ mercadopago: { credencial: true, webhook: true }, transferencia: { datos: expect.any(Boolean) }, local: { locales: expect.any(Boolean) }, apagados: ["pagofacil"] });
      expect(est.body).not.toContain("m".repeat(30));
      expect(est.body).not.toContain("w".repeat(30));
      expect((await req("GET", "/v1/admin/medios-pago")).statusCode).toBe(401);
    } finally {
      await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'mediosPagoApagados'");
    }
  });
  it("apagar la tienda: se valida el aviso, queda en la auditoría y cualquier rol puede ver si está apagada", async () => {
    const aviso = { activa: true, titulo: "Volvemos pronto", mensaje: "Estamos haciendo cambios.", vuelve: "Volvemos el lunes 9 hs" };
    try {
      for (const malo of [{ ...aviso, titulo: "" }, { ...aviso, titulo: "x".repeat(81) }, { ...aviso, mensaje: "  " }, { ...aviso, mensaje: "x".repeat(501) }, { ...aviso, vuelve: "x".repeat(81) }, { ...aviso, activa: "si" }, { ...aviso, otro: 1 }]) {
        expect((await req("PUT", "/v1/admin/ajustes", dueno, { tiendaCerrada: malo })).statusCode, JSON.stringify(malo).slice(0, 60)).toBe(400);
      }
      expect((await req("PUT", "/v1/admin/ajustes", operador, { tiendaCerrada: aviso })).json().error).toBe("sin_permiso");
      expect((await req("PUT", "/v1/admin/ajustes", dueno, { tiendaCerrada: aviso })).json()).toEqual({ ok: true, guardados: ["tiendaCerrada"] });
      expect((await app.inject("/v1/config")).json().tiendaCerrada).toEqual(aviso);
      expect((await req("GET", "/v1/admin/tienda", operador)).json().tiendaCerrada.activa).toBe(true);
      expect((await req("GET", "/v1/admin/tienda")).statusCode).toBe(401);
      const a = (await req("GET", "/v1/admin/auditoria?entidad=ajuste", dueno)).json().registros[0];
      expect(a.accion).toBe("ajustes");
      expect(a.detalle.tiendaCerrada).toEqual(aviso);
    } finally {
      await pool.query("DELETE FROM tienda.ajustes WHERE clave = 'tiendaCerrada'");
    }
  });
  it("el link de cada local: sólo https; uno viejo inválido no rompe la tienda (el local se ve sin link)", async () => {
    const original = (await pool.query("SELECT valor FROM tienda.ajustes WHERE clave = 'locales'")).rows[0]?.valor;
    const local = (mapa: string | null) => ({ nombre: "QA Local", direccion: "Bacacay 3231", localidad: "Flores, CABA", horario: "Lun a vie", mapa, retiro: true });
    try {
      for (const malo of ["javascript:alert(document.cookie)", "data:text/html,<b>x</b>", "http://maps.google.com", "no es un link"]) {
        expect((await req("PUT", "/v1/admin/ajustes", dueno, { locales: [local(malo)] })).statusCode, malo).toBe(400);
      }
      expect((await req("PUT", "/v1/admin/ajustes", dueno, { locales: [local("https://maps.app.goo.gl/QaFlores1")] })).statusCode).toBe(200);
      expect((await app.inject("/v1/config")).json().locales[0]).toMatchObject({ nombre: "QA Local", mapa: "https://maps.app.goo.gl/QaFlores1" });
      // Guardado antes de exigir https (o a mano en la base): el local sigue, sin el link.
      await pool.query("UPDATE tienda.ajustes SET valor = $1 WHERE clave = 'locales'", [JSON.stringify([local("javascript:alert(1)"), local(null)])]);
      const ls = (await app.inject("/v1/config")).json().locales;
      expect(ls).toHaveLength(2);
      expect(ls.map((l: { mapa: string | null }) => l.mapa)).toEqual([null, null]);
    } finally {
      await pool.query("UPDATE tienda.ajustes SET valor = $1 WHERE clave = 'locales'", [JSON.stringify(original)]);
    }
  });
  it("la auditoría registra quién cambió qué", async () => {
    const a = (await req("GET", "/v1/admin/auditoria?entidad=ajuste", dueno)).json().registros;
    expect(a[0]).toMatchObject({ actor: "qa-adm-dueno@test.com", accion: "ajustes", ip: "10.9.9.9" });
  });
});

let lectura2 = "";
describe("cupones y promociones", () => {
  const base = { nombre: "QA adm 10% en todo", tipo: "porcentaje", valor: 10 };
  beforeAll(async () => {
    // La de lectura de más arriba quedó restablecida: una nueva para estas pruebas.
    const le = await req("POST", "/v1/admin/usuarios", dueno, { email: "qa-adm-lec2@test.com", nombre: "Lectura 2", rol: "lectura" });
    lectura2 = await ingresar("qa-adm-lec2@test.com", le.json().claveProvisoria);
  });
  it("crear, listar, editar; el código se guarda en mayúsculas y no se repite", async () => {
    const r = await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "qa-adm-10" });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id;
    expect((await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QA-ADM-10" })).json()).toMatchObject({ error: "codigo_repetido" });
    const l = (await req("GET", "/v1/admin/cupones", lectura2)).json().cupones.find((c: { id: number }) => c.id === id);
    expect(l).toMatchObject({ codigo: "QA-ADM-10", vigente: true, usos: 0, pedidosPagados: 0, descontado: 0 });
    const e = await req("PUT", `/v1/admin/cupones/${id}`, dueno, { ...base, codigo: "QA-ADM-10", nombre: "QA adm pausado", activo: false });
    expect(e.statusCode, e.body).toBe(200);
    expect((await req("GET", "/v1/admin/cupones", operador)).json().cupones.find((c: { id: number }) => c.id === id).vigente).toBe(false);
    const aud = (await req("GET", "/v1/admin/auditoria?entidad=cupon", dueno)).json().registros;
    expect(aud.slice(0, 2).map((a: { accion: string }) => a.accion)).toEqual(["editar_cupon", "crear_cupon"]);
  });
  it("valida: porcentaje 1-90, monto mínimo $1, promo sin código, cupón con código, fechas en orden, alcance con elementos", async () => {
    const mal = [
      { ...base, codigo: "QAADM1", valor: 95 },
      { ...base, codigo: "QAADM2", tipo: "monto", valor: 50 },
      { ...base, codigo: "QAADM3", automatico: true },
      { ...base },
      { ...base, codigo: "QA ADM" },
      { ...base, codigo: "QAADM4", desde: "2026-10-10T00:00:00Z", hasta: "2026-10-01T00:00:00Z" },
      { ...base, codigo: "QAADM5", alcance: "categorias", categoriaIds: [] },
      { ...base, codigo: "QAADM6", usos: 99 },
      { ...base, automatico: true, usosPorCliente: 1 },
      { ...base, codigo: "QAADM7", tope: 0 },
      { ...base, codigo: "QAADM8", tipo: "monto", valor: 500_000, tope: 100_000 },
    ];
    for (const b of mal) expect((await req("POST", "/v1/admin/cupones", dueno, b)).statusCode, JSON.stringify(b)).toBe(400);
    const promo = await req("POST", "/v1/admin/cupones", dueno, { nombre: "QA adm envío gratis desde $50.000", tipo: "envio_gratis", valor: 0, automatico: true, minimo: 5_000_000 });
    expect(promo.statusCode, promo.body).toBe(201);
  });
  it("tope: se guarda, se lista y se puede sacar; en envío gratis no va", async () => {
    const r = await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMTOPE", tope: 1_250_000, valor: 25 });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id;
    const lista = async () => (await req("GET", "/v1/admin/cupones", operador)).json().cupones.find((c: { id: number }) => c.id === id);
    expect((await lista()).tope).toBe(1_250_000);
    expect((await req("PUT", `/v1/admin/cupones/${id}`, dueno, { ...base, codigo: "QAADMTOPE", tope: null })).statusCode).toBe(200);
    expect((await lista()).tope).toBeNull();
    expect((await req("POST", "/v1/admin/cupones", dueno, { nombre: "QA adm envío", tipo: "envio_gratis", valor: 0, codigo: "QAADM9", tope: 100_000 })).statusCode).toBe(400);
  });
  it("mezcla: se guarda con su escala y se valida (tramos en orden, mayorista no mayor que la cantidad, sin valor)", async () => {
    const m = { nombre: "QA adm mezcla", tipo: "mezcla", valor: 0, codigo: "QAADMMEZ", escala: [{ desde: 3, mayorista: 1 }, { desde: 5, mayorista: 2 }], tope: 1_500_000, maxMayorista: 3 };
    const r = await req("POST", "/v1/admin/cupones", dueno, m);
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id;
    expect((await req("GET", "/v1/admin/cupones", operador)).json().cupones.find((c: { id: number }) => c.id === id))
      .toMatchObject({ tipo: "mezcla", escala: m.escala, tope: 1_500_000, maxMayorista: 3 });
    expect((await req("PUT", `/v1/admin/cupones/${id}`, dueno, { ...m, escala: [{ desde: 2, mayorista: 1 }] })).statusCode).toBe(200);
    const mal = [
      { ...m, codigo: "QAADMM1", escala: [] },
      { ...m, codigo: "QAADMM2", escala: [{ desde: 5, mayorista: 2 }, { desde: 3, mayorista: 1 }] },
      { ...m, codigo: "QAADMM3", escala: [{ desde: 3, mayorista: 4 }] },
      { ...m, codigo: "QAADMM4", valor: 10 },
      { nombre: "QA adm 10", tipo: "porcentaje", valor: 10, codigo: "QAADMM5", escala: [{ desde: 3, mayorista: 1 }] },
    ];
    for (const b of mal) expect((await req("POST", "/v1/admin/cupones", dueno, b)).statusCode, JSON.stringify(b)).toBe(400);
  });
  it("lectura no crea; un cupón usado no se borra (se desactiva)", async () => {
    expect((await req("POST", "/v1/admin/cupones", lectura2, { ...base, codigo: "QAADMLEC" })).json().error).toBe("sin_permiso");
    const id = (await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMUSADO" })).json().id;
    const pedido = await pool.query(
      `INSERT INTO tienda.pedidos (acceso_hash, email, nombre, apellido, telefono, dni, entrega, local_retiro, medio_pago, subtotal, descuento_cupon, descuento, envio, total, estado, cupon_id, cupon_codigo)
       VALUES ('x','qa-adm-cup@test.com','A','B','1','1','retiro','L','local',1000000,100000,0,0,900000,'pagado',$1,'QAADMUSADO') RETURNING id`, [id]);
    expect(pedido.rowCount).toBe(1);
    expect((await req("DELETE", `/v1/admin/cupones/${id}`, dueno)).statusCode).toBe(409);
    const sinUso = (await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMBORRAR" })).json().id;
    expect((await req("DELETE", `/v1/admin/cupones/${sinUso}`, dueno)).statusCode).toBe(200);
  });
});

describe("colores y talles (importación del mayorista)", () => {
  it("renombrar un color lo fija; null lo devuelve a Stocker", async () => {
    const det = (await req("GET", `/v1/admin/productos/${ids["qa-adm-3"]}`, operador)).json();
    const c = det.colores[0];
    expect((await req("PATCH", `/v1/admin/colores/${c.id}`, operador, { nombre: "Negro azabache" })).statusCode).toBe(200);
    let d2 = (await req("GET", `/v1/admin/productos/${ids["qa-adm-3"]}`, operador)).json().colores[0];
    expect([d2.nombre, d2.nombreFijo, d2.hex]).toEqual(["Negro azabache", true, c.hex]);
    await req("PATCH", `/v1/admin/colores/${c.id}`, operador, { nombre: null });
    d2 = (await req("GET", `/v1/admin/productos/${ids["qa-adm-3"]}`, operador)).json().colores[0];
    expect(d2.nombreFijo).toBe(false);
    expect((await req("PATCH", `/v1/admin/colores/${c.id}`, operador, { nombre: "x" })).statusCode).toBe(400);
  });
  it("ocultar un talle lo saca de la tienda; mostrarlo lo vuelve a poner", async () => {
    const r = await req("PATCH", "/v1/admin/variantes/QA-ADM-5-2", operador, { oculta: true });
    expect(r.statusCode, r.body).toBe(200);
    const ficha = async () => (await app.inject("/v1/productos/qa-adm-5")).json();
    expect((await ficha()).variantes.map((v: { talle: string }) => v.talle)).toEqual(["M"]);
    await req("PATCH", "/v1/admin/variantes/QA-ADM-5-2", operador, { oculta: false });
    expect((await ficha()).variantes.map((v: { talle: string }) => v.talle)).toEqual(["M", "XXL"]);
    expect((await req("PATCH", "/v1/admin/variantes/NO-EXISTE-9", operador, { oculta: true })).statusCode).toBe(404);
    expect((await req("PATCH", "/v1/admin/variantes/QA-ADM-5-2", lectura2, { oculta: true })).json().error).toBe("sin_permiso");
  });
});

describe("redirecciones de la tienda anterior (SEO)", () => {
  const mapa = async () => (await app.inject({ url: "/v1/redirecciones", headers: IP })).json().mapa as Record<string, string>;
  it("trae las de Jumpseller de la migración, sin la raíz ni las que no cambian", async () => {
    const m = await mapa();
    expect(m["/contact"]).toBe("/locales");
    expect(m["/minorista/hombre/remeras"]).toBe("/hombre/remeras");
    expect(m["/"]).toBeUndefined();
    expect(m["/hombre"]).toBeUndefined();
  });
  it("con SKU va a la ficha mientras está publicada; si no, al plan B", async () => {
    const r = await req("POST", "/v1/admin/redirecciones", operador, { desde: "https://www.isuwaya.com/QA-ADM-Remera-Vieja/", hacia: "/mujer/remeras-y-tops", sku: "qa-adm-1" });
    expect(r.statusCode, r.body).toBe(201);
    expect((await mapa())["/qa-adm-remera-vieja"]).toBe("/producto/qa-adm-1");
    // También por el SKU de un talle (en Jumpseller a veces se cargó ése).
    await req("POST", "/v1/admin/redirecciones", operador, { desde: "/qa-adm-por-talle", hacia: "/", sku: "QA-ADM-2-1" });
    expect((await mapa())["/qa-adm-por-talle"]).toBe("/producto/qa-adm-2");
    await pool.query("UPDATE tienda.productos SET visible = false WHERE id = $1", [ids["qa-adm-1"]]);
    expect((await mapa())["/qa-adm-remera-vieja"]).toBe("/mujer/remeras-y-tops");
    await pool.query("UPDATE tienda.productos SET visible = true WHERE id = $1", [ids["qa-adm-1"]]);
    const lista = (await req("GET", "/v1/admin/redirecciones", lectura2)).json().redirecciones;
    expect(lista.find((x: { desde: string }) => x.desde === "/qa-adm-remera-vieja")).toMatchObject({ sku: "QA-ADM-1", origen: "manual", destino: "/producto/qa-adm-1", producto: { slug: "qa-adm-1", publicado: true } });
  });
  it("sigue las cadenas y no deja armar un círculo", async () => {
    await req("POST", "/v1/admin/redirecciones", operador, { desde: "/qa-adm-a", hacia: "/qa-adm-b" });
    await req("POST", "/v1/admin/redirecciones", operador, { desde: "/qa-adm-b", hacia: "/hombre" });
    expect((await mapa())["/qa-adm-a"]).toBe("/hombre"); // un solo salto
    const c = await req("POST", "/v1/admin/redirecciones", operador, { desde: "/qa-adm-hombre-c", hacia: "/qa-adm-a" });
    expect(c.statusCode).toBe(201);
    const b = (await req("GET", "/v1/admin/redirecciones", operador)).json().redirecciones.find((x: { desde: string }) => x.desde === "/qa-adm-b");
    const vuelta = await req("PUT", `/v1/admin/redirecciones/${b.id}`, operador, { desde: "/qa-adm-b", hacia: "/qa-adm-hombre-c", sku: null });
    expect(vuelta.statusCode).toBe(409);
    expect(vuelta.json().error).toBe("circulo");
  });
  it("rechaza destinos de otro sitio, duplicados y a quien no tiene permiso", async () => {
    for (const hacia of ["//evil.com", "/\\evil.com", "javascript:alert(1)", "hombre"]) {
      expect((await req("POST", "/v1/admin/redirecciones", operador, { desde: "/qa-adm-mala", hacia })).statusCode, hacia).toBe(400);
    }
    // Una dirección completa de otro dominio: se queda con la ruta (nunca redirige afuera).
    const r = await req("POST", "/v1/admin/redirecciones", operador, { desde: "/qa-adm-afuera", hacia: "https://evil.com/locales" });
    expect(r.statusCode).toBe(201);
    expect((await mapa())["/qa-adm-afuera"]).toBe("/locales");
    expect((await req("POST", "/v1/admin/redirecciones", operador, { desde: "/QA-ADM-afuera", hacia: "/" })).json().error).toBe("repetida");
    expect((await req("POST", "/v1/admin/redirecciones", operador, { desde: "/api/x", hacia: "/" })).statusCode).toBe(400);
    expect((await req("POST", "/v1/admin/redirecciones", lectura2, { desde: "/qa-adm-z", hacia: "/" })).json().error).toBe("sin_permiso");
    expect((await app.inject({ method: "GET", url: "/v1/admin/redirecciones", headers: IP })).statusCode).toBe(401);
  });
  it("editar y borrar queda en la auditoría", async () => {
    const r = (await req("GET", "/v1/admin/redirecciones", operador)).json().redirecciones.find((x: { desde: string }) => x.desde === "/qa-adm-afuera");
    expect((await req("PUT", `/v1/admin/redirecciones/${r.id}`, operador, { desde: "/qa-adm-afuera", hacia: "/mujer", sku: null })).statusCode).toBe(200);
    expect((await mapa())["/qa-adm-afuera"]).toBe("/mujer");
    expect((await req("DELETE", `/v1/admin/redirecciones/${r.id}`, operador)).statusCode).toBe(200);
    expect((await mapa())["/qa-adm-afuera"]).toBeUndefined();
    expect((await req("DELETE", `/v1/admin/redirecciones/${r.id}`, operador)).statusCode).toBe(404);
    const aud = await pool.query("SELECT accion FROM tienda.auditoria WHERE entidad = 'redireccion' AND entidad_id = $1 ORDER BY id", [String(r.id)]);
    expect(aud.rows.map((x) => x.accion)).toEqual(["crear_redireccion", "editar_redireccion", "borrar_redireccion"]);
  });
  it("el texto de una categoría llega a la tienda", async () => {
    const mujer = (await req("GET", "/v1/admin/categorias", operador)).json().categorias.find((c: { slug: string; padreId: number | null }) => c.slug === "mujer" && !c.padreId);
    const antes = { seoTitulo: mujer.seoTitulo, seoDescripcion: mujer.seoDescripcion, texto: mujer.texto };
    expect((await req("PATCH", `/v1/admin/categorias/${mujer.id}`, operador, { seoTitulo: "Ropa de mujer urbana", texto: "Párrafo uno.\n\nPárrafo dos." })).statusCode).toBe(200);
    const pub = (await app.inject("/v1/categorias")).json().find((c: { slug: string }) => c.slug === "mujer");
    expect(pub).toMatchObject({ seoTitulo: "Ropa de mujer urbana", texto: "Párrafo uno.\n\nPárrafo dos." });
    // Un cambio parcial no toca lo que no se mandó (el orden en el menú, si está visible).
    const despues = (await req("GET", "/v1/admin/categorias", operador)).json().categorias.find((c: { id: number }) => c.id === mujer.id);
    expect([despues.orden, despues.visible]).toEqual([mujer.orden, mujer.visible]);
    expect((await req("PATCH", `/v1/admin/categorias/${mujer.id}`, operador, { texto: "x".repeat(3001) })).statusCode).toBe(400);
    await req("PATCH", `/v1/admin/categorias/${mujer.id}`, operador, antes);
  });
});

// ── Etapa 8 ─────────────────────────────────────────────────────────
describe("packs", () => {
  const carrito = (items: Array<{ sku: string; cantidad: number } | { pack: Array<{ sku: string; cantidad: number }>; cantidad: number }>) =>
    app.inject({ method: "POST", url: "/v1/carrito", headers: IP, payload: { items } });
  it("marcar una prenda como pack la muestra en Packs, con su composición, y prende el menú", async () => {
    expect((await app.inject("/v1/config")).json().hayPacks).toBe(false);
    expect((await req("PATCH", `/v1/admin/productos/${ids["qa-adm-1"]}`, operador, { pack: true, composicion: "100% algodón peinado" })).statusCode).toBe(200);
    // La migración 0015 pasó el ajuste de fábrica [10, 15, 18, 20] a la escala de 2 a 10.
    expect((await app.inject("/v1/config")).json()).toMatchObject({ hayPacks: true, packs: { minimo: 2, maximo: 10, porcentajes: [10, 15, 18, 20, 21, 22, 23, 24, 25] }, packsEn: ["mujer"] });
    const col = (await app.inject("/v1/productos?coleccion=packs")).json();
    expect(col.productos.map((p: { slug: string }) => p.slug)).toEqual(["qa-adm-1"]);
    expect(col.productos[0].pack).toBe(true);
    expect((await app.inject("/v1/productos/qa-adm-1")).json()).toMatchObject({ pack: true, composicion: "100% algodón peinado" });
    expect((await req("GET", "/v1/admin/productos?filtro=packs", operador)).json().productos.map((p: { id: number }) => p.id)).toEqual([ids["qa-adm-1"]]);
  });
  it("el pack va aparte (etapa 10): las sueltas a su precio y el pack con el % de cuántas prendas lleva", async () => {
    const una = (await carrito([{ sku: "QA-ADM-1-1", cantidad: 1 }])).json();
    expect(una.lineas[0]).toMatchObject({ clave: "QA-ADM-1-1", precio: 1_000_000, precioLista: null, pack: null });
    expect(una.packs).toEqual([]);
    // Un pack de 3 (2 negras S + 1 roja M) y una negra S suelta: la suelta NO suma para el pack.
    const pack3 = { pack: [{ sku: "QA-ADM-1-1", cantidad: 2 }, { sku: "QA-ADM-1-3", cantidad: 1 }], cantidad: 1 };
    const r = (await carrito([{ sku: "QA-ADM-1-1", cantidad: 1 }, pack3])).json();
    expect(r.problemas).toEqual([]);
    expect(r.lineas.map((l: { clave: string; precio: number; cantidad: number; pack: unknown }) => [l.clave, l.precio, l.cantidad, l.pack])).toEqual([
      ["QA-ADM-1-1", 1_000_000, 1, null],
      ["pack:QA-ADM-1-1*2,QA-ADM-1-3*1|QA-ADM-1-1", 850_000, 2, { clave: "pack:QA-ADM-1-1*2,QA-ADM-1-3*1", unidades: 3, porcentaje: 15 }],
      ["pack:QA-ADM-1-1*2,QA-ADM-1-3*1|QA-ADM-1-3", 935_000, 1, { clave: "pack:QA-ADM-1-1*2,QA-ADM-1-3*1", unidades: 3, porcentaje: 15 }],
    ]);
    expect(r.packs).toHaveLength(1);
    expect(r.packs[0]).toMatchObject({ clave: "pack:QA-ADM-1-1*2,QA-ADM-1-3*1", productoSlug: "qa-adm-1", unidades: 3, porcentaje: 15, cantidad: 1,
      precio: 2 * 850_000 + 935_000, precioLista: 2 * 1_000_000 + 1_100_000 });
    expect(r.packs[0].prendas.map((x: { sku: string; cantidad: number }) => [x.sku, x.cantidad])).toEqual([["QA-ADM-1-1", 2], ["QA-ADM-1-3", 1]]);
    expect(r.subtotal).toBe(1_000_000 + 2 * 850_000 + 935_000);
    // Lo que queda para cada línea (el + del carrito) descuenta lo que la misma variante lleva en las otras.
    const stockDe = async (sku: string) => (await pool.query<{ stock: number }>("SELECT stock FROM tienda.variantes WHERE sku = $1", [sku])).rows[0]!.stock;
    const [s11, s13] = [await stockDe("QA-ADM-1-1"), await stockDe("QA-ADM-1-3")];
    expect(r.lineas[0].disponible).toBe(Math.min(20, s11 - 2));
    expect(r.packs[0].disponible).toBe(Math.min(10, Math.floor((s11 - 1) / 2), s13));
    // El mismo pack dos veces (aunque venga en otro orden) son 2 packs iguales.
    const dos = (await carrito([pack3, { pack: [{ sku: "QA-ADM-1-3", cantidad: 1 }, { sku: "QA-ADM-1-1", cantidad: 2 }], cantidad: 1 }])).json();
    expect(dos.packs.map((x: { cantidad: number; subtotal: number }) => [x.cantidad, x.subtotal])).toEqual([[2, 2 * (2 * 850_000 + 935_000)]]);
    // 7 prendas → el % de 7.
    const siete = (await carrito([{ pack: [{ sku: "QA-ADM-1-1", cantidad: 4 }, { sku: "QA-ADM-1-2", cantidad: 3 }], cantidad: 1 }])).json();
    expect(siete.packs[0].porcentaje).toBe(22);
  });
  it("un pack que no se puede armar así se avisa y no se cobra", async () => {
    const problema = async (pack: Array<{ sku: string; cantidad: number }>) => {
      const r = (await carrito([{ pack, cantidad: 1 } as never])).json();
      return { tipos: r.problemas.map((x: { tipo: string }) => x.tipo), subtotal: r.subtotal };
    };
    // Una prenda que no se vende en pack; dos prendas distintas; menos del mínimo; más del máximo.
    expect(await problema([{ sku: "QA-ADM-5-1", cantidad: 2 }])).toEqual({ tipos: ["pack"], subtotal: 0 });
    expect(await problema([{ sku: "QA-ADM-1-1", cantidad: 1 }, { sku: "QA-ADM-5-1", cantidad: 1 }])).toEqual({ tipos: ["pack"], subtotal: 0 });
    expect(await problema([{ sku: "QA-ADM-1-1", cantidad: 1 }])).toEqual({ tipos: ["pack"], subtotal: 0 });
    expect(await problema([{ sku: "QA-ADM-1-1", cantidad: 6 }, { sku: "QA-ADM-1-2", cantidad: 5 }])).toEqual({ tipos: ["pack"], subtotal: 0 });
    // El stock se controla con lo suelto más lo de los packs.
    const { stock } = (await pool.query("SELECT stock FROM tienda.variantes WHERE sku = 'QA-ADM-1-1'")).rows[0];
    const r = (await carrito([{ sku: "QA-ADM-1-1", cantidad: 1 }, { pack: [{ sku: "QA-ADM-1-1", cantidad: Math.min(10, stock) }], cantidad: Math.ceil(stock / Math.min(10, stock)) } as never])).json();
    expect(r.problemas.map((x: { tipo: string; sku: string }) => [x.tipo, x.sku])).toEqual([["stock_insuficiente", "QA-ADM-1-1"]]);
    // El % no lo manda el navegador; un ítem no puede ser suelto y pack a la vez.
    for (const malo of [
      [{ sku: "QA-ADM-1-1", cantidad: 2, pack: { unidades: 5, porcentaje: 90 } }],
      [{ sku: "QA-ADM-1-1", cantidad: 1, pack: [{ sku: "QA-ADM-1-1", cantidad: 2 }] }],
      [{ pack: [{ sku: "QA-ADM-1-1", cantidad: 2, porcentaje: 90 }], cantidad: 1 }],
      [{ pack: [{ sku: "QA-ADM-1-1", cantidad: 2 }], cantidad: 11 }],
      [{ pack: [], cantidad: 1 }],
    ]) expect((await carrito(malo as never)).statusCode, JSON.stringify(malo)).toBe(400);
  });
  it("no se suma a la rebaja de la prenda: gana el mayor", async () => {
    const d = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm rebaja remera", porcentaje: 25, alcance: "productos", productoIds: [ids["qa-adm-1"]] });
    const r = (await carrito([{ sku: "QA-ADM-1-1", cantidad: 1 }, { pack: [{ sku: "QA-ADM-1-1", cantidad: 2 }], cantidad: 1 } as never])).json();
    // Suelta: la rebaja. Pack de 2 (10%): gana la rebaja (25%).
    expect(r.lineas[0]).toMatchObject({ precio: 750_000, precioLista: 1_000_000, pack: null });
    expect(r.packs[0]).toMatchObject({ porcentaje: 25, precio: 2 * 750_000 });
    await pool.query("DELETE FROM tienda.descuentos WHERE id = $1", [d.json().id]);
  });
  it("mínimo, máximo y % se cambian en Ajustes (nunca menos llevando más); fuera del rango no hay pack", async () => {
    for (const malo of [
      { minimo: 2, maximo: 5, porcentajes: [10, 5, 20, 25] }, { minimo: 2, maximo: 5, porcentajes: [10, 15, 90, 95] },
      { minimo: 2, maximo: 5, porcentajes: [10, 15] }, { minimo: 1, maximo: 2, porcentajes: [5, 10] }, { minimo: 2, maximo: 30, porcentajes: Array(29).fill(5) },
      [10, 15, 18, 20],
    ]) expect((await req("PUT", "/v1/admin/ajustes", dueno, { packs: malo })).statusCode, JSON.stringify(malo)).toBe(400);
    for (const k of ["hayPacks", "packsEn", "hayLiquidacion", "liquidacionEn"]) expect((await req("PUT", "/v1/admin/ajustes", dueno, { [k]: false })).statusCode, k).toBe(400);
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { packs: { minimo: 3, maximo: 4, porcentajes: [10, 20] } })).statusCode).toBe(200);
    // 2 ya no es pack; 4 es el máximo; 5 tampoco se arma.
    const pct = async (n: number) => (await carrito([{ pack: [{ sku: "QA-ADM-1-1", cantidad: n }], cantidad: 1 }])).json().packs[0]?.porcentaje ?? 0;
    expect([await pct(2), await pct(3), await pct(4), await pct(5)]).toEqual([0, 10, 20, 0]);
    expect((await app.inject("/v1/config")).json().packs).toEqual({ minimo: 3, maximo: 4, porcentajes: [10, 20] });
    await req("PUT", "/v1/admin/ajustes", dueno, { packs: { minimo: 2, maximo: 10, porcentajes: [10, 15, 18, 20, 21, 22, 23, 24, 25] } });
  });
  it("los packs se piden por categoría de arriba (/packs/mujer, /packs/ninos)", async () => {
    await req("PATCH", `/v1/admin/productos/${ids["qa-adm-4"]}`, operador, { pack: true });
    const de = async (c: string) => app.inject(`/v1/productos?coleccion=packs&categoria=${c}`);
    expect((await (await de("mujer")).json()).productos.map((p: { slug: string }) => p.slug)).toEqual(["qa-adm-1"]);
    expect((await (await de("ninos")).json()).productos.map((p: { slug: string }) => p.slug)).toEqual(["qa-adm-4"]);
    expect((await de("no-existe")).statusCode).toBe(404);
    expect((await app.inject("/v1/productos?coleccion=packs&categoria=Mujer'--")).statusCode).toBe(400);
    expect((await app.inject("/v1/config")).json().packsEn).toEqual(expect.arrayContaining(["mujer", "ninos"]));
    await req("PATCH", `/v1/admin/productos/${ids["qa-adm-4"]}`, operador, { pack: false });
  });
});

describe("liquidación (etapa 9)", () => {
  const lista = async (q: string) => (await app.inject(`/v1/productos?${q}`)).json().productos.map((p: { slug: string }) => p.slug);
  it("un descuento marcado como liquidación pone sus productos en Liquidación (por categoría), con la etiqueta", async () => {
    expect((await app.inject("/v1/config")).json()).toMatchObject({ hayLiquidacion: false, liquidacionEn: [] });
    const comun = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm rebaja común", porcentaje: 10, alcance: "productos", productoIds: [ids["qa-adm-2"]] });
    const d = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm liquidación", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-3"], ids["qa-adm-4"]], liquidacion: true });
    expect(d.statusCode, d.body).toBe(201);
    expect(await lista("coleccion=liquidacion")).toEqual(expect.arrayContaining(["qa-adm-3", "qa-adm-4"]));
    expect(await lista("coleccion=liquidacion")).not.toContain("qa-adm-2");
    expect(await lista("coleccion=liquidacion&categoria=ninos")).toEqual(["qa-adm-4"]);
    expect(await lista("coleccion=liquidacion&categoria=mujer")).toEqual(["qa-adm-3"]);
    const tarjeta = (await app.inject("/v1/productos?coleccion=liquidacion&categoria=mujer")).json().productos[0];
    expect(tarjeta).toMatchObject({ liquidacion: true, descuento: 30 });
    expect((await app.inject("/v1/productos/qa-adm-3")).json()).toMatchObject({ liquidacion: true, descuento: 30 });
    expect((await app.inject("/v1/productos/qa-adm-2")).json().liquidacion).toBe(false);
    expect((await app.inject("/v1/config")).json()).toMatchObject({ hayLiquidacion: true, liquidacionEn: expect.arrayContaining(["mujer", "ninos"]) });
    const admin = (await req("GET", "/v1/admin/descuentos", operador)).json().descuentos.find((x: { id: number }) => x.id === d.json().id);
    expect(admin).toMatchObject({ liquidacion: true });
    // Lo agotado no se liquida (no se muestra).
    await pool.query("UPDATE tienda.variantes SET stock = 0 WHERE producto_id = $1", [ids["qa-adm-4"]]);
    expect(await lista("coleccion=liquidacion&categoria=ninos")).toEqual([]);
    await pool.query("UPDATE tienda.variantes SET stock = 5 WHERE producto_id = $1", [ids["qa-adm-4"]]);
    // Vencida o pausada, sale de Liquidación.
    await req("PUT", `/v1/admin/descuentos/${d.json().id}`, dueno, { nombre: "QA adm liquidación", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-3"], ids["qa-adm-4"]], liquidacion: true, desde: "2020-01-01T00:00:00Z", hasta: "2020-02-01T00:00:00Z" });
    expect(await lista("coleccion=liquidacion")).not.toContain("qa-adm-3");
    expect((await app.inject("/v1/config")).json().hayLiquidacion).toBe(false);
    await req("DELETE", `/v1/admin/descuentos/${d.json().id}`, dueno);
    await req("DELETE", `/v1/admin/descuentos/${comun.json().id}`, dueno);
  });
  it("por temporada: invierno y verano se separan; sin temporada sale sólo en «toda la liquidación»", async () => {
    const inv = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm invierno", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-3"]], liquidacion: true, temporada: "invierno" });
    const ver = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm verano", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-4"]], liquidacion: true, temporada: "verano" });
    const sin = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm sin temporada", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-5"]], liquidacion: true });
    expect([inv.statusCode, ver.statusCode, sin.statusCode]).toEqual([201, 201, 201]);
    expect(await lista("coleccion=liquidacion&temporada=invierno")).toEqual(["qa-adm-3"]);
    expect(await lista("coleccion=liquidacion&temporada=verano")).toEqual(["qa-adm-4"]);
    expect(await lista("coleccion=liquidacion")).toEqual(expect.arrayContaining(["qa-adm-3", "qa-adm-4", "qa-adm-5"]));
    expect(await lista("coleccion=liquidacion&temporada=invierno&categoria=ninos")).toEqual([]);
    expect((await app.inject("/v1/config")).json().liquidacionTemporadas).toEqual(["invierno", "verano"]);
    // La temporada es sólo de liquidaciones, y sólo invierno o verano.
    expect((await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm mal", porcentaje: 10, alcance: "todo", temporada: "invierno" })).statusCode).toBe(400);
    expect((await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm mal", porcentaje: 10, alcance: "todo", liquidacion: true, temporada: "otoño" })).statusCode).toBe(400);
    expect((await app.inject("/v1/productos?coleccion=liquidacion&temporada=otono")).statusCode).toBe(400);
    for (const d of [inv, ver, sin]) await req("DELETE", `/v1/admin/descuentos/${d.json().id}`, dueno);
    expect((await app.inject("/v1/config")).json().liquidacionTemporadas).toEqual([]);
  });
  it("por categorías (con sus subcategorías) también vale", async () => {
    const mujer = (await pool.query("SELECT id FROM tienda.categorias WHERE slug = 'mujer' AND padre_id IS NULL")).rows[0].id;
    const d = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm liquidación mujer", porcentaje: 40, alcance: "categorias", categoriaIds: [mujer], liquidacion: true });
    expect(await lista("coleccion=liquidacion&categoria=mujer")).toEqual(expect.arrayContaining(["qa-adm-1", "qa-adm-2", "qa-adm-3", "qa-adm-5"]));
    expect(await lista("coleccion=liquidacion&categoria=ninos")).toEqual([]);
    await req("DELETE", `/v1/admin/descuentos/${d.json().id}`, dueno);
  });
});

describe("menú con fotos (etapa 9)", () => {
  it("1 o 2 prendas con foto y stock por categoría de arriba: primero las destacadas", async () => {
    // Fotos de muestra (sin archivo: el menú sólo necesita la clave).
    for (const [slug, clave] of [["qa-adm-5", "p/qa/menu-5"], ["qa-adm-2", "p/qa/menu-2"], ["qa-adm-4", "p/qa/menu-4"]] as const) {
      await pool.query("INSERT INTO tienda.fotos (producto_id, tipo, clave, ancho, alto, orden) VALUES ($1, 'exhibicion', $2, 800, 1000, 99) ON CONFLICT (clave) DO NOTHING", [ids[slug], clave]);
    }
    // Otras pruebas dejaron destacadas: se arranca de cero y al final se devuelven.
    const destacadas = (await pool.query<{ id: number }>("SELECT id FROM tienda.productos WHERE destacado AND slug LIKE 'qa-adm-%'")).rows.map((x) => x.id);
    await pool.query("UPDATE tienda.productos SET destacado = false WHERE id = ANY($1::int[])", [destacadas]);
    await req("PATCH", `/v1/admin/productos/${ids["qa-adm-5"]}`, operador, { destacado: true });
    const r = await app.inject("/v1/menu");
    expect(r.statusCode).toBe(200);
    const menu = Object.fromEntries(r.json().categorias.map((c: { categoria: string; productos: unknown[] }) => [c.categoria, c.productos]));
    expect(menu.mujer.length).toBeLessThanOrEqual(2);
    expect(menu.mujer[0]).toMatchObject({ slug: "qa-adm-5", foto: { ancho: 800, alto: 1000 } });
    expect(menu.ninos.map((p: { slug: string }) => p.slug)).toEqual(["qa-adm-4"]);
    // Sin stock no sale.
    await pool.query("UPDATE tienda.variantes SET stock = 0 WHERE producto_id = $1", [ids["qa-adm-4"]]);
    const sin = Object.fromEntries((await app.inject("/v1/menu")).json().categorias.map((c: { categoria: string; productos: unknown[] }) => [c.categoria, c.productos]));
    expect(sin.ninos ?? []).toEqual([]);
    await pool.query("UPDATE tienda.variantes SET stock = 5 WHERE producto_id = $1", [ids["qa-adm-4"]]);
    await req("PATCH", `/v1/admin/productos/${ids["qa-adm-5"]}`, operador, { destacado: false });
    await pool.query("UPDATE tienda.productos SET destacado = true WHERE id = ANY($1::int[])", [destacadas]);
    await pool.query("DELETE FROM tienda.fotos WHERE clave LIKE 'p/qa/menu-%'");
  });
});

describe("reseñas", () => {
  const firma = (n: string) => firmaOpinar(n, INTERNO);
  async function pedido(estado: string, items: Array<[string, number, string | null, string | null]>) {
    const r = await pool.query(
      `INSERT INTO tienda.pedidos (acceso_hash,email,nombre,apellido,telefono,dni,entrega,local_retiro,medio_pago,subtotal,total,estado)
       VALUES ($1,'qa-adm-resena@test.com','ana maría','García','1','2','retiro','Flores','local',1000000,1000000,$2) RETURNING id, numero`, ["d".repeat(64), estado]);
    for (const [slug, cantidad, color, talle] of items) {
      await pool.query("INSERT INTO tienda.pedido_items (pedido_id, sku, producto_id, nombre, color, talle, precio, cantidad) VALUES ($1,'X',$2,'Prenda',$3,$4,1000000,$5)",
        [r.rows[0].id, ids[slug], color, talle, cantidad]);
    }
    return r.rows[0] as { id: number; numero: string };
  }
  const opinar = (numero: string, t: string, payload?: unknown) =>
    app.inject({ method: payload ? "POST" : "GET", url: `/v1/opinar/${numero}?t=${t}`, headers: IP, ...(payload ? { payload: payload as object } : {}) });

  it("sólo con el enlace firmado y cuando el pedido ya llegó", async () => {
    const p = await pedido("pagado", [["qa-adm-1", 1, "negro", "M"], ["qa-adm-2", 1, "gris", "M"]]);
    expect((await opinar(p.numero, firma(p.numero))).json().error).toBe("sin_entregar");
    expect((await opinar(p.numero, "x".repeat(24))).statusCode).toBe(404);
    expect((await opinar(p.numero, firma("ISU-1"))).statusCode).toBe(404);
    expect((await opinar("ISU-99999999", firma("ISU-99999999"))).statusCode).toBe(404);
    expect((await opinar(p.numero, "corta")).statusCode).toBe(400);
    await pool.query("UPDATE tienda.pedidos SET estado = 'retirado' WHERE id = $1", [p.id]);
    // La base anota cuándo se cerró (para el mail de "¿Qué te pareció?").
    expect((await pool.query("SELECT cerrado_en IS NOT NULL AS c, resena_pedida_en FROM tienda.pedidos WHERE id = $1", [p.id])).rows[0]).toEqual({ c: true, resena_pedida_en: null });
    const g = (await opinar(p.numero, firma(p.numero))).json();
    expect(g).toMatchObject({ numero: p.numero, nombre: "ana", generalYaOpino: false });
    expect(g.productos.map((x: { slug: string; color: string; yaOpino: boolean }) => [x.slug, x.color, x.yaOpino])).toEqual([["qa-adm-1", "negro", false], ["qa-adm-2", "gris", false]]);
  });

  it("guarda una por prenda y una general, entra pendiente y no se repite", async () => {
    const p = await pedido("entregado", [["qa-adm-1", 2, "negro", "S"]]);
    const t = firma(p.numero);
    expect((await opinar(p.numero, t, { resenas: [{ productoId: ids["qa-adm-3"], estrellas: 5 }] })).json().error).toBe("prenda");
    expect((await opinar(p.numero, t, { resenas: [{ productoId: ids["qa-adm-1"], estrellas: 6 }] })).statusCode).toBe(400);
    expect((await opinar(p.numero, t, { resenas: [{ productoId: null, estrellas: 5, calce: "justo" }] })).statusCode).toBe(400);
    expect((await opinar(p.numero, t, { resenas: [{ productoId: ids["qa-adm-1"], estrellas: 5 }, { productoId: ids["qa-adm-1"], estrellas: 1 }] })).statusCode).toBe(400);
    const texto = "<script>alert(1)</script> Me encantó, el talle es justo y la tela suave.";
    const r = await opinar(p.numero, t, { resenas: [
      { productoId: ids["qa-adm-1"], estrellas: 5, texto, calce: "justo" },
      { productoId: null, estrellas: 4, texto: "   Llegó rapidísimo y bien empaquetado, gracias!   " },
    ] });
    expect(r.json()).toEqual({ guardadas: 2, yaEstaban: 0, publicadas: false });
    expect((await opinar(p.numero, t, { resenas: [{ productoId: ids["qa-adm-1"], estrellas: 1 }] })).json()).toMatchObject({ guardadas: 0, yaEstaban: 1 });
    const fila = (await pool.query("SELECT nombre, talle, color, estado, texto FROM tienda.resenas WHERE pedido_id = $1 AND producto_id IS NOT NULL", [p.id])).rows[0];
    // Nombre e inicial: nunca el apellido entero. El texto, tal cual (lo escapa la tienda al mostrarlo).
    expect(fila).toEqual({ nombre: "Ana G.", talle: "S", color: "negro", estado: "pendiente", texto });
    // Pendiente: todavía no se ve.
    expect((await app.inject("/v1/productos/qa-adm-1/resenas")).json().total).toBe(0);
    expect((await app.inject("/v1/productos/qa-adm-1")).json().resenas).toEqual({ promedio: null, cantidad: 0 });
  });

  it("el backoffice la publica, responde y la rechaza; el resumen sigue solo", async () => {
    const pend = (await req("GET", "/v1/admin/resenas?estado=pendiente&q=qa-adm", operador)).json();
    expect(pend.resenas.length).toBeGreaterThanOrEqual(0);
    const todas = (await req("GET", "/v1/admin/resenas?estado=pendiente", operador)).json().resenas.filter((r: { pedido: string; producto: string | null }) => r.producto !== undefined);
    const deRemera = todas.find((r: { productoId: number }) => r.productoId === ids["qa-adm-1"]);
    const general = todas.find((r: { productoId: number | null; texto: string }) => r.productoId === null && r.texto?.startsWith("Llegó"));
    expect(deRemera).toBeTruthy();
    expect((await req("PATCH", `/v1/admin/resenas/${deRemera.id}`, lectura2, { estado: "publicada" })).json().error).toBe("sin_permiso");
    enviados.length = 0;
    expect((await req("PATCH", `/v1/admin/resenas/${deRemera.id}`, operador, { estado: "publicada", respuesta: "¡Gracias, Ana!" })).statusCode).toBe(200);
    expect(enviados.some((e) => e.nombre === "invalidar" && (e.datos.slugs as string[]).includes("qa-adm-1"))).toBe(true);
    expect((await req("POST", "/v1/admin/resenas/masivo", operador, { ids: [general.id], estado: "publicada" })).json().cambiadas).toBe(1);

    const pub = (await app.inject("/v1/productos/qa-adm-1/resenas")).json();
    expect(pub.resumen).toMatchObject({ cantidad: 1, promedio: 5, estrellas: [0, 0, 0, 0, 1], calce: { chico: 0, justo: 1, grande: 0 } });
    expect(pub.resenas[0]).toMatchObject({ nombre: "Ana G.", estrellas: 5, talle: "S", color: "negro", calce: "justo", respuesta: "¡Gracias, Ana!" });
    expect((await app.inject("/v1/productos/qa-adm-1")).json().resenas).toEqual({ promedio: 5, cantidad: 1 });
    const tarjeta = (await app.inject("/v1/productos?coleccion=packs")).json().productos[0];
    expect(tarjeta.resenas).toEqual({ promedio: 5, cantidad: 1 });
    // El inicio: el promedio de todas (también la general) y las últimas.
    const ini = (await app.inject("/v1/resenas/inicio")).json();
    expect(ini.cantidad).toBeGreaterThanOrEqual(2);
    expect(ini.resenas.find((r: { id: number }) => r.id === deRemera.id).producto).toMatchObject({ slug: "qa-adm-1" });
    expect(ini.resenas.find((r: { id: number }) => r.id === general.id).producto).toBeNull();

    expect((await req("PATCH", `/v1/admin/resenas/${deRemera.id}`, operador, { estado: "rechazada" })).statusCode).toBe(200);
    expect((await app.inject("/v1/productos/qa-adm-1")).json().resenas).toEqual({ promedio: null, cantidad: 0 });
    expect((await req("PATCH", `/v1/admin/resenas/${deRemera.id}`, operador, {})).statusCode).toBe(400);
    expect((await req("PATCH", "/v1/admin/resenas/99999999", operador, { estado: "publicada" })).statusCode).toBe(404);
    const aud = await pool.query("SELECT accion FROM tienda.auditoria WHERE entidad = 'resena' AND entidad_id = $1 ORDER BY id", [String(deRemera.id)]);
    expect(aud.rows.map((x) => x.accion)).toEqual(["moderar_resena", "moderar_resena"]);
    expect((await req("GET", "/v1/admin/resumen", operador)).json().resenasPorModerar).toBeGreaterThanOrEqual(0);
  });

  it("con «publicar solas» se ven al momento", async () => {
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { resenas: { publicarSolas: true, pedirDias: 0 } })).statusCode).toBe(400);
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { resenas: { publicarSolas: true, pedirDias: 3 } })).statusCode).toBe(200);
    const p = await pedido("entregado", [["qa-adm-5", 1, "blanco", "M"]]);
    enviados.length = 0;
    const r = await opinar(p.numero, firma(p.numero), { resenas: [{ productoId: ids["qa-adm-5"], estrellas: 3, calce: "chico" }] });
    expect(r.json()).toMatchObject({ guardadas: 1, publicadas: true });
    expect(enviados.some((e) => e.nombre === "invalidar")).toBe(true);
    expect((await app.inject("/v1/productos/qa-adm-5")).json().resenas).toEqual({ promedio: 3, cantidad: 1 });
    await req("PUT", "/v1/admin/ajustes", dueno, { resenas: { publicarSolas: false, pedirDias: 4 } });
  });

  it("frena a quien prueba enlaces a ciegas, por la IP del cliente (no la de la tienda)", async () => {
    const deIp = (ip: string) => app.inject({
      method: "POST", url: `/v1/opinar/ISU-12345?t=${"z".repeat(24)}`, headers: { "x-isu-interno": INTERNO, "x-isu-ip": ip },
      payload: { resenas: [{ productoId: null, estrellas: 5 }] },
    });
    for (let i = 0; i < 10; i++) expect((await deIp("10.7.7.7")).statusCode).toBe(404);
    expect((await deIp("10.7.7.7")).statusCode).toBe(429);
    // Otro cliente que entra por el mismo servidor de la tienda sigue pudiendo opinar.
    expect((await deIp("10.7.7.8")).statusCode).toBe(404);
  });
});

describe("portada (banners del inicio)", () => {
  const foto = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: "#2c5f91" } }).jpeg().toBuffer();
  const subir = async (id: number, tipo: string, cuerpo: Buffer) =>
    app.inject({ method: "POST", url: `/v1/admin/banners/${id}/foto?tipo=${tipo}`, headers: { ...IP, "x-isu-admin": operador, "content-type": "image/jpeg" }, payload: cuerpo });

  it("el link del banner: una página de esta tienda o otro sitio con https", async () => {
    for (const enlace of ["//evil.com", "http://evil.com/x", "https://isuwaya.com@evil.com", "https:///evil.com", "javascript:alert(1)", "/\\evil.com", "/ espacio", "packs"]) {
      expect((await req("POST", "/v1/admin/banners", operador, { alt: "QA adm malo", enlace })).statusCode, enlace).toBe(400);
    }
    expect((await req("POST", "/v1/admin/banners", lectura2, { alt: "QA adm sin permiso" })).json().error).toBe("sin_permiso");
  });

  it("alta, foto para compu y celular, se ve en el inicio, se apaga y se borra con sus archivos", async () => {
    const b = (await req("POST", "/v1/admin/banners", operador, { alt: "QA adm packs de remeras", enlace: "/packs", orden: 1 })).json().banner;
    // Sin foto todavía: no sale en el inicio.
    expect((await app.inject("/v1/portada")).json().banners.some((x: { id: number }) => x.id === b.id)).toBe(false);
    expect((await subir(b.id, "escritorio", await foto(400, 200))).json().error).toBe("foto_invalida");
    expect((await subir(b.id, "escritorio", await foto(4000, 600))).json().error).toBe("foto_invalida");
    const e = await subir(b.id, "escritorio", await foto(1800, 700));
    expect(e.statusCode, e.body).toBe(200);
    // Etapa 12: sin el id del banner en la dirección (una carpeta al azar por foto).
    expect(e.json().clave).toMatch(/^b\/[a-f0-9]{12}\/[a-f0-9]{16}$/);
    expect(e.json().clave.startsWith(`b/${b.id}/`)).toBe(false);
    const m = await subir(b.id, "movil", await foto(900, 1200));
    expect(m.statusCode).toBe(200);
    const carpetas = [e.json().clave, m.json().clave].map((c: string) => path.join(dirFotos, ...c.split("/").slice(0, 2)));
    for (const c of carpetas) expect((await readdir(c)).length).toBe(3);
    const portada = (await app.inject("/v1/portada")).json().banners.find((x: { id: number }) => x.id === b.id);
    expect(portada).toMatchObject({ alt: "QA adm packs de remeras", enlace: "/packs", foto: { clave: e.json().clave, ancho: 1800, alto: 700 }, fotoMovil: { clave: m.json().clave } });
    // En disco (desarrollo), la API la sirve como las fotos de los productos.
    expect((await app.inject(`/fotos/${e.json().clave}-800.webp`)).statusCode).toBe(200);
    // Cambiar el orden no la apaga (sin valores por defecto al editar).
    await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { orden: 3 });
    expect((await req("GET", "/v1/admin/banners", operador)).json().banners.find((x: { id: number }) => x.id === b.id)).toMatchObject({ orden: 3, activo: true });
    expect((await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { desde: "2030-01-02T00:00:00Z", hasta: "2030-01-01T00:00:00Z" })).statusCode).toBe(400);
    await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { activo: false });
    expect((await app.inject("/v1/portada")).json().banners.some((x: { id: number }) => x.id === b.id)).toBe(false);
    expect((await req("DELETE", `/v1/admin/banners/${b.id}`, operador)).statusCode).toBe(200);
    for (const c of carpetas) expect(await readdir(c)).toEqual([]);
  });

  it("banner de imagen: link a otro sitio y etiquetas de productos por su slug", async () => {
    const r = await req("POST", "/v1/admin/banners", operador, {
      alt: "QA adm imagen con etiquetas", enlace: "https://www.instagram.com/isuwaya", orden: -950,
      etiquetas: [{ producto: "qa-adm-3", x: 30.04, y: 40 }, { producto: "qa-adm-4", x: 70, y: 60, xMovil: 50, yMovil: 20 }],
    });
    expect(r.statusCode, r.body).toBe(200);
    const b = r.json().banner;
    expect(b.etiquetas).toEqual([
      { producto: "qa-adm-3", productoNombre: "Campera qa adm puffer", x: 30, y: 40, xMovil: null, yMovil: null },
      { producto: "qa-adm-4", productoNombre: expect.any(String), x: 70, y: 60, xMovil: 50, yMovil: 20 },
    ]);
    // En la base va el id del producto, pero no sale (el toEqual de arriba): va por su slug.
    expect((await pool.query("SELECT etiquetas FROM tienda.banners WHERE id = $1", [b.id])).rows[0].etiquetas[0].producto).toBe(ids["qa-adm-3"]);
    // Sin foto no sale; con foto sale con su link y sólo las etiquetas de productos con stock y foto (la remera de nena no tiene fotos).
    expect(await enPortada(b.id)).toBeUndefined();
    expect((await subir(b.id, "escritorio", await foto(1800, 700))).statusCode).toBe(200);
    const p = await enPortada(b.id);
    expect(p).toMatchObject({ titulo: null, enlace: "https://www.instagram.com/isuwaya", etiquetas: [{ x: 30, y: 40, xMovil: null, yMovil: null, producto: { slug: "qa-adm-3", precio: 5_000_000 } }] });
    expect(p.etiquetas).toHaveLength(1);

    const estado = async (cuerpo: Record<string, unknown>) => (await req("PATCH", `/v1/admin/banners/${b.id}`, operador, cuerpo)).statusCode;
    expect(await estado({ etiquetas: [{ producto: "qa-adm-3", x: 101, y: 0 }] })).toBe(400);
    expect(await estado({ etiquetas: [{ producto: "qa-adm-3", x: 1, y: 1, xMovil: 3 }] })).toBe(400);
    expect(await estado({ etiquetas: [{ producto: "qa-adm-3", x: 1, y: 1, otro: 1 }] })).toBe(400);
    expect(await estado({ etiquetas: Array.from({ length: 9 }, () => ({ producto: "qa-adm-3", x: 1, y: 1 })) })).toBe(400);
    expect(await estado({ titulo: "QA adm con título", etiquetas: [{ producto: "qa-adm-3", x: 1, y: 1 }] })).toBe(400);
    expect((await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { etiquetas: [{ producto: "no-existe-qa", x: 1, y: 1 }] })).json().error).toBe("producto");
    // Los botones siguen siendo sólo de la tienda.
    expect(await estado({ botones: [{ texto: "Ir", enlace: "https://www.instagram.com/isuwaya" }] })).toBe(400);
    // Con título, las etiquetas no salen (son de los banners de imagen); el link a otro sitio, sí.
    expect(await estado({ titulo: "QA adm ahora con título" })).toBe(200);
    expect(await enPortada(b.id)).toMatchObject({ titulo: "QA adm ahora con título", enlace: "https://www.instagram.com/isuwaya", etiquetas: [] });
    expect((await req("DELETE", `/v1/admin/banners/${b.id}`, operador)).statusCode).toBe(200);
  });

  /* ── Etapa 12: banners interactivos ── */
  const enPortada = async (id: number) => (await app.inject("/v1/portada")).json().banners.find((x: { id: number }) => x.id === id);

  it("etapa 12: banner de texto con variables, botones y un producto elegido por su slug", async () => {
    const desc = (await pool.query("SELECT valor FROM tienda.ajustes WHERE clave = 'descuentoTransferencia'")).rows[0].valor as number;
    const r = await req("POST", "/v1/admin/banners", operador, {
      alt: "QA adm texto {descuento}", titulo: "{descuento}% OFF con transferencia", texto: "La campera, con stock", etiqueta: "QA",
      botones: [{ texto: "Ver packs", enlace: "/packs" }, { texto: "Ver la campera", enlace: "/producto/qa-adm-3", estilo: "borde" }],
      fondo: "ahorro", alineacion: "centro", producto: "qa-adm-3", enlace: "/mujer", orden: -900,
    });
    expect(r.statusCode, r.body).toBe(200);
    const b = r.json().banner;
    expect(b).toMatchObject({
      producto: "qa-adm-3", productoNombre: "Campera qa adm puffer", productoAuto: null, fondo: "ahorro", alineacion: "centro",
      botones: [{ texto: "Ver packs", enlace: "/packs", estilo: "lleno" }, { texto: "Ver la campera", enlace: "/producto/qa-adm-3", estilo: "borde" }],
    });
    // El id del producto no sale de la base: va por su slug.
    expect(JSON.stringify(b)).not.toMatch(/producto_?id/i);
    const p = await enPortada(b.id);
    expect(p).toMatchObject({
      titulo: `${desc}% OFF con transferencia`, alt: `QA adm texto ${desc}`, etiqueta: "QA", foto: null, fondo: "ahorro",
      // Con botones o producto, el banner entero no es un link (no se anidan links).
      enlace: null,
      producto: { slug: "qa-adm-3", nombre: "Campera qa adm puffer", precio: 5_000_000 },
    });
    expect(p.producto.foto.clave).toMatch(/^p\/[a-f0-9]{12}\//);
    // La vista previa del backoffice muestra lo mismo, y los valores de las variables.
    const l = (await req("GET", "/v1/admin/banners", operador)).json();
    expect(l.vistas[b.id]).toMatchObject({ motivo: null, banner: { titulo: `${desc}% OFF con transferencia` } });
    expect(l.variables).toMatchObject({ descuento: String(desc) });
    expect((await req("GET", "/v1/admin/banners/producto?producto=qa-adm-3", operador)).json().producto).toMatchObject({ slug: "qa-adm-3" });
    expect((await req("GET", "/v1/admin/banners/producto?producto=no-existe-qa", operador)).json().error).toBe("producto");
    expect((await req("GET", "/v1/admin/banners/producto?auto=otro", operador)).statusCode).toBe(400);
    // Sin botones ni producto, el banner entero vuelve a llevar a su link.
    await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { botones: [], producto: null });
    expect(await enPortada(b.id)).toMatchObject({ enlace: "/mujer", botones: [], producto: null });
  });

  it("etapa 12: valida variables, botones, links y el producto", async () => {
    const base = { alt: "QA adm validar", titulo: "QA adm validar" };
    const estado = async (extra: Record<string, unknown>) => (await req("POST", "/v1/admin/banners", operador, { ...base, ...extra })).statusCode;
    expect(await estado({ titulo: "{descuentos}% OFF" })).toBe(400);
    expect(await estado({ botones: [{ texto: "{envio}", enlace: "/packs" }] })).toBe(400);
    expect(await estado({ botones: [1, 2, 3].map((i) => ({ texto: `B${i}`, enlace: "/packs" })) })).toBe(400);
    for (const enlace of ["https://evil.com", "//evil.com", "/\\evil.com", "javascript:alert(1)", "packs", "/ espacio"]) {
      expect(await estado({ botones: [{ texto: "Ir", enlace }] }), enlace).toBe(400);
    }
    expect(await estado({ botones: [{ texto: "", enlace: "/packs" }] })).toBe(400);
    expect(await estado({ fondo: "violeta" })).toBe(400);
    expect(await estado({ titulo: "x".repeat(91) })).toBe(400);
    expect(await estado({ producto: "qa-adm-1", productoAuto: "nuevo" })).toBe(400);
    expect(await estado({ productoId: ids["qa-adm-1"] })).toBe(400);
    expect((await req("POST", "/v1/admin/banners", operador, { ...base, producto: "no-existe-qa" })).json().error).toBe("producto");
    // Al editar, elegido + automático tampoco (lo frena la base).
    const b = (await req("POST", "/v1/admin/banners", operador, { ...base, producto: "qa-adm-1" })).json().banner;
    const e = await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { productoAuto: "nuevo" });
    expect(e.statusCode).toBe(400);
    expect(e.json().error).toBe("producto");
    const ok = await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { producto: null, productoAuto: "nuevo" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().banner).toMatchObject({ producto: null, productoAuto: "nuevo" });
    expect((await req("PATCH", `/v1/admin/banners/${b.id}`, lectura2, { activo: false })).json().error).toBe("sin_permiso");
  });

  it("etapa 12: no sale si usa un dato sin valor en Ajustes, o si pide un producto y no hay", async () => {
    const fila = {
      id: 0, alt: "QA adm envío", enlace: "/packs", foto: null, foto_ancho: null, foto_alto: null, foto_movil: null, movil_ancho: null, movil_alto: null,
      titulo: "Envío gratis desde {envioGratis}", texto: null, etiqueta: null, botones: [], fondo: "tinta" as const, alineacion: "centro" as const,
      producto_id: null, producto_auto: null, ocultar_sin_producto: false, etiquetas: [],
    };
    // (sin producto, armarBanner no usa los descuentos)
    expect(await armarBanner(pool, null as never, fila, {})).toEqual({ banner: null, motivo: "Usa {envioGratis} y hoy no tiene valor en Ajustes." });
    expect((await armarBanner(pool, null as never, fila, { envioGratis: "$ 80.000" })).banner).toMatchObject({ titulo: "Envío gratis desde $ 80.000", enlace: "/packs", producto: null });
    expect((await armarBanner(pool, null as never, { ...fila, titulo: null }, {})).motivo).toBe("Le falta la foto o un título.");

    // La remera de nena no tiene fotos: no hay tarjeta para mostrar.
    const b = (await req("POST", "/v1/admin/banners", operador, { alt: "QA adm sin producto", titulo: "QA adm sin producto", producto: "qa-adm-4", ocultarSinProducto: true, orden: -800 })).json().banner;
    expect(await enPortada(b.id)).toBeUndefined();
    expect((await req("GET", "/v1/admin/banners", operador)).json().vistas[b.id]).toEqual({ banner: null, motivo: "No hay ningún producto con stock para mostrar." });
    // Sin «no mostrar», sale igual, sin la tarjeta.
    await req("PATCH", `/v1/admin/banners/${b.id}`, operador, { ocultarSinProducto: false });
    expect(await enPortada(b.id)).toMatchObject({ titulo: "QA adm sin producto", producto: null });
  });

  it("etapa 12: sacar la foto deja el banner de texto; sin título no se puede", async () => {
    const foto = sharp({ create: { width: 1800, height: 700, channels: 3, background: "#2e6b3f" } }).jpeg().toBuffer();
    const b = (await req("POST", "/v1/admin/banners", operador, { alt: "QA adm con foto", titulo: "QA adm con foto", fondo: "rosa" })).json().banner;
    const e = await subir(b.id, "escritorio", await foto);
    const m = await subir(b.id, "movil", await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#fff" } }).jpeg().toBuffer());
    expect(await enPortada(b.id)).toMatchObject({ foto: { clave: e.json().clave }, fotoMovil: { clave: m.json().clave } });
    const r = await req("DELETE", `/v1/admin/banners/${b.id}/foto`, operador);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().banner).toMatchObject({ foto: null, fotoMovil: null, fondo: "rosa" });
    expect(await enPortada(b.id)).toMatchObject({ foto: null, fotoMovil: null, titulo: "QA adm con foto", fondo: "rosa" });
    for (const c of [e.json().clave, m.json().clave]) expect(await readdir(path.join(dirFotos, ...c.split("/").slice(0, 2)))).toEqual([]);
    // Un banner que es sólo una foto necesita la foto.
    const s = (await req("POST", "/v1/admin/banners", operador, { alt: "QA adm sólo foto" })).json().banner;
    await subir(s.id, "escritorio", await foto);
    expect((await req("DELETE", `/v1/admin/banners/${s.id}/foto`, operador)).json().error).toBe("sin_titulo");
    expect((await req("DELETE", `/v1/admin/banners/${s.id}/foto`, lectura2)).json().error).toBe("sin_permiso");
  });

  it("etapa 12: los banners sugeridos son los de la migración y se pueden volver a agregar (apagados)", async () => {
    const { rows } = await pool.query(
      `SELECT sugerido, alt, titulo, texto, etiqueta, botones, fondo, alineacion, producto_auto AS "productoAuto", ocultar_sin_producto AS "ocultarSinProducto"
         FROM tienda.banners WHERE sugerido IS NOT NULL ORDER BY orden`);
    expect(rows).toEqual(BANNERS_SUGERIDOS);
    // Todos llevan a páginas de la tienda que existen.
    for (const s of BANNERS_SUGERIDOS) for (const x of s.botones) expect(["/nuevos", "/mujer", "/hombre", "/packs", "/liquidacion", "/outfits", "/locales"]).toContain(x.enlace);
    await pool.query("DELETE FROM tienda.banners WHERE sugerido = 'outfit'");
    expect((await req("POST", "/v1/admin/banners/sugeridos", operador)).json()).toEqual({ creados: 1 });
    expect((await req("POST", "/v1/admin/banners/sugeridos", operador)).json()).toEqual({ creados: 0 });
    expect((await pool.query("SELECT activo, titulo FROM tienda.banners WHERE sugerido = 'outfit'")).rows[0]).toEqual({ activo: false, titulo: "Armá tu outfit en un minuto" });
    expect((await req("POST", "/v1/admin/banners/sugeridos", lectura2)).json().error).toBe("sin_permiso");
  });
});

describe("transferencias recibidas (lo que no se pudo asignar solo)", () => {
  async function pedido(total: number, estado = "esperando_transferencia") {
    const r = await pool.query(
      `INSERT INTO tienda.pedidos (acceso_hash,email,nombre,apellido,telefono,dni,entrega,local_retiro,medio_pago,subtotal,total,estado,transferencia_via,transferencia_monto)
       VALUES ($1,'qa-adm-transf@test.com','Ana','García','1','2','retiro','Flores','transferencia',$2,$2,$3,'mercadopago',$2 + 37) RETURNING id, numero`,
      ["e".repeat(64), total, estado]);
    return r.rows[0] as { id: number; numero: string };
  }
  async function recibida(externo: string, monto: number, estado = "sin_pedido") {
    const r = await pool.query(
      `INSERT INTO tienda.transferencias_recibidas (via, externo, monto, pagador, recibida_en, estado) VALUES ('mercadopago', $1, $2, 'Carla Pérez', now(), $3) RETURNING id`,
      [externo, monto, estado]);
    return r.rows[0].id as number;
  }

  it("la lista: lo que falta resolver primero, y qué está prendido", async () => {
    const id = await recibida("qa-adm-lista", 1_234_500);
    const r = (await req("GET", "/v1/admin/transferencias", lectura2)).json();
    expect(r.transferencias.find((t: { id: number }) => t.id === id)).toMatchObject({ via: "mercadopago", monto: 1_234_500, pagador: "Carla Pérez", estado: "sin_pedido", pedido: null });
    expect(r.porResolver).toBeGreaterThanOrEqual(1);
    expect(r.estado).toEqual({ talo: { prendido: false, configurado: false }, mercadoPago: { prendido: expect.any(Boolean), configurado: expect.any(Boolean) } });
    expect((await req("GET", "/v1/admin/resumen", operador)).json().transferenciasPorResolver).toBeGreaterThanOrEqual(1);
    expect((await req("GET", "/v1/admin/transferencias")).statusCode).toBe(401);
    expect((await req("GET", "/v1/admin/transferencias?estado=pendiente", operador)).statusCode).toBe(400);
  });

  it("asignar a mano: sólo el dueño, confirma el pedido, queda auditado y no se repite", async () => {
    const p = await pedido(1_000_000);
    const id = await recibida("qa-adm-asignar", 1_000_000);
    expect((await req("POST", `/v1/admin/transferencias/${id}/asignar`, lectura2, { pedido: p.numero })).json().error).toBe("sin_permiso");
    // Lo que mueve plata no lo hace un operador: pago manual, transferencias, cupones, descuentos y relámpagos.
    for (const [m, u, cuerpo] of [
      ["POST", `/v1/admin/transferencias/${id}/asignar`, { pedido: p.numero }],
      ["POST", `/v1/admin/pedidos/${p.numero}/pago`, { medio: "local", monto: 1, referencia: "abc" }],
      ["DELETE", "/v1/admin/cupones/1", undefined], ["DELETE", "/v1/admin/descuentos/1", undefined],
    ] as const) {
      expect((await req(m, u, operador, cuerpo)).json().error, u).toBe("sin_permiso");
    }
    expect((await req("POST", `/v1/admin/transferencias/${id}/asignar`, dueno, { pedido: "1234" })).statusCode).toBe(400);
    enviados.length = 0;
    const r = await req("POST", `/v1/admin/transferencias/${id}/asignar`, dueno, { pedido: p.numero.toLowerCase() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ estado: "pagado" });
    expect(enviados.some((e) => e.nombre === "cobro")).toBe(true);
    const t = (await pool.query("SELECT estado, pedido_id, resuelta_por FROM tienda.transferencias_recibidas WHERE id = $1", [id])).rows[0];
    expect(t).toMatchObject({ estado: "aplicada", pedido_id: p.id, resuelta_por: expect.stringMatching(/^qa-adm/) });
    const aud = await pool.query("SELECT accion FROM tienda.auditoria WHERE entidad = 'transferencia' AND entidad_id = $1", [String(id)]);
    expect(aud.rows.map((x) => x.accion)).toEqual(["asignar_transferencia"]);
    expect((await req("POST", `/v1/admin/transferencias/${id}/asignar`, dueno, { pedido: p.numero })).json().error).toBe("ya_resuelta");
  });

  it("no se asigna a un pedido ya cobrado, ni una que no alcanza (queda sin resolver)", async () => {
    const pagado = await pedido(1_000_000, "pagado");
    const id = await recibida("qa-adm-cobrado", 1_000_000);
    expect((await req("POST", `/v1/admin/transferencias/${id}/asignar`, dueno, { pedido: pagado.numero })).json().error).toBe("ya_pagado");
    const p = await pedido(2_000_000);
    const r = await req("POST", `/v1/admin/transferencias/${id}/asignar`, dueno, { pedido: p.numero });
    expect(r.json()).toMatchObject({ error: "no_alcanza" });
    expect((await pool.query("SELECT estado FROM tienda.pedidos WHERE id = $1", [p.id])).rows[0].estado).toBe("esperando_transferencia");
    expect((await pool.query("SELECT estado FROM tienda.transferencias_recibidas WHERE id = $1", [id])).rows[0].estado).toBe("sin_pedido");
    expect((await req("POST", `/v1/admin/transferencias/${id}/asignar`, dueno, { pedido: "ISU-99999999" })).statusCode).toBe(404);
  });

  it("descartar (algo que no es una compra): con nota, una sola vez", async () => {
    const id = await recibida("qa-adm-descartar", 50_000);
    expect((await req("POST", `/v1/admin/transferencias/${id}/descartar`, lectura2, {})).json().error).toBe("sin_permiso");
    expect((await req("POST", `/v1/admin/transferencias/${id}/descartar`, dueno, { nota: "Me devolvió un préstamo" })).statusCode).toBe(200);
    expect((await pool.query("SELECT estado, nota FROM tienda.transferencias_recibidas WHERE id = $1", [id])).rows[0]).toEqual({ estado: "descartada", nota: "Me devolvió un préstamo" });
    expect((await req("POST", `/v1/admin/transferencias/${id}/descartar`, dueno, {})).statusCode).toBe(404);
    expect((await req("POST", "/v1/admin/transferencias/99999999/descartar", dueno, {})).statusCode).toBe(404);
  });

  it("el ajuste se prende desde Ajustes (sólo el dueño) y con el formato justo", async () => {
    expect((await req("PUT", "/v1/admin/ajustes", operador, { transferenciasAuto: { talo: false, mercadoPago: true } })).json().error).toBe("sin_permiso");
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { transferenciasAuto: { talo: "si", mercadoPago: true } })).statusCode).toBe(400);
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { transferenciasAuto: { talo: false, mercadoPago: true, extra: 1 } })).statusCode).toBe(400);
    expect((await req("PUT", "/v1/admin/ajustes", dueno, { transferenciasAuto: { talo: false, mercadoPago: true } })).statusCode).toBe(200);
    expect((await req("GET", "/v1/admin/transferencias", operador)).json().estado.mercadoPago.prendido).toBe(true);
    await req("PUT", "/v1/admin/ajustes", dueno, { transferenciasAuto: { talo: false, mercadoPago: false } });
  });
});

describe("eliminar productos (etapa 10)", () => {
  it("sale de la tienda y de las listas, no se puede volver a publicar sin restaurarlo, y queda en la auditoría", async () => {
    const id = ids["qa-adm-2"];
    expect((await app.inject("/v1/productos/qa-adm-2")).statusCode).toBe(200);
    // Lectura no puede.
    expect((await req("POST", "/v1/admin/productos/eliminar", lectura2, { ids: [id] })).statusCode).toBe(403);
    const r = await req("POST", "/v1/admin/productos/eliminar", operador, { ids: [id, id] });
    expect(r.json()).toMatchObject({ ok: true, productos: 1 });
    expect((await app.inject("/v1/productos/qa-adm-2")).statusCode).toBe(404);
    const lista = async (filtro: string) => (await req("GET", `/v1/admin/productos?filtro=${filtro}&q=QA`, operador)).json().productos.map((p: { id: number }) => p.id);
    expect(await lista("todos")).not.toContain(id);
    expect(await lista("ocultos")).not.toContain(id);
    expect(await lista("eliminados")).toContain(id);
    // Publicarlo (uno o en masa) no hace nada: está eliminado.
    await req("PATCH", `/v1/admin/productos/${id}`, operador, { visible: true });
    await req("POST", "/v1/admin/productos/masivo", operador, { ids: [id], cambios: { visible: true } });
    expect((await pool.query("SELECT visible FROM tienda.productos WHERE id = $1", [id])).rows[0].visible).toBe(false);
    // La base tampoco deja: eliminado = oculto.
    await expect(pool.query("UPDATE tienda.productos SET visible = true WHERE id = $1", [id])).rejects.toThrow(/productos_eliminado_oculto/);
    expect((await req("GET", `/v1/admin/productos/${id}`, operador)).json().producto.eliminadoEn).toBeTruthy();
    expect((await pool.query("SELECT 1 FROM tienda.auditoria WHERE accion = 'eliminar_productos'")).rowCount).toBeGreaterThan(0);
    // Restaurado vuelve oculto; se publica a mano.
    expect((await req("POST", "/v1/admin/productos/restaurar", operador, { ids: [id] })).json()).toMatchObject({ productos: 1 });
    expect(await lista("ocultos")).toContain(id);
    await req("PATCH", `/v1/admin/productos/${id}`, operador, { visible: true });
    expect((await app.inject("/v1/productos/qa-adm-2")).statusCode).toBe(200);
  });
  it("sin sesión, nada", async () => {
    for (const ruta of ["/v1/admin/productos/eliminar", "/v1/admin/productos/restaurar"]) {
      expect((await app.inject({ method: "POST", url: ruta, headers: IP, payload: { ids: [1] } })).statusCode).toBe(401);
    }
  });
});

describe("guías de talles con Excel (etapa 10)", () => {
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const subir = (archivo: Buffer | string, token: string | undefined, vista = false, tipo = XLSX) =>
    app.inject({ method: "POST", url: `/v1/admin/guias-talles/excel${vista ? "?vista=1" : ""}`, headers: { ...IP, ...(token ? { "x-isu-admin": token } : {}), "content-type": tipo }, payload: archivo });
  it("la migración trae las 40 guías de la fábrica, sin productos", async () => {
    const { rows } = await pool.query("SELECT nombre, tipo FROM tienda.guias_talles WHERE actualizado_por = 'migracion 0017' ORDER BY nombre");
    expect(rows).toHaveLength(40);
    expect(rows.find((r) => r.nombre === "Pant Chupin Dama")?.tipo).toBe("otro");
    const g = (await req("GET", "/v1/admin/guias-talles", operador)).json().guias.find((x: { nombre: string }) => x.nombre === "Remera Clasica");
    expect(g).toMatchObject({ tipo: "adulto", productos: 0, talles: 5 });
  });
  it("vista previa sin guardar, importar (crea y actualiza por nombre) y exportar", async () => {
    const { escribirXlsx, leerXlsx } = await import("../src/lib/xlsx.js");
    const archivo = Buffer.from(escribirXlsx([
      { nombre: "QA Excel nueva", filas: [["Medida", "1", "2", "3 (L)"], ["Ancho muslo", 26, "27,5", "28-29"], ["Bota", "-", 20, 21]] },
      { nombre: "Remera Clasica", filas: [["Medida", "S", "M"], ["Ancho Pecho", 55, 57]] },
      { nombre: "QA rota", filas: [["Medida", "S"], ["Pecho", "mucho"]] },
    ]));
    const vista = await subir(archivo, operador, true);
    expect(vista.statusCode, vista.body).toBe(200);
    expect(vista.json()).toMatchObject({ vista: true, guias: [{ nombre: "QA Excel nueva", accion: "crear", tipo: "otro" }, { nombre: "Remera Clasica", accion: "actualizar" }], errores: [{ hoja: "QA rota" }] });
    expect((await pool.query("SELECT 1 FROM tienda.guias_talles WHERE nombre = 'QA Excel nueva'")).rowCount).toBe(0);
    // Lectura no importa; sin sesión, nada; otro tipo de archivo, no.
    expect((await subir(archivo, lectura2)).statusCode).toBe(403);
    expect((await subir(archivo, undefined)).statusCode).toBe(401);
    expect((await subir("hola", operador, false, "text/plain")).statusCode).toBe(415);
    expect((await subir(Buffer.from("no es zip"), operador)).json()).toMatchObject({ error: "excel" });
    const r = await subir(archivo, operador);
    expect(r.json()).toMatchObject({ vista: false, errores: [{ hoja: "QA rota" }] });
    const nueva = (await pool.query("SELECT tipo, medidas, filas FROM tienda.guias_talles WHERE nombre = 'QA Excel nueva'")).rows[0];
    expect(nueva).toMatchObject({ tipo: "otro", medidas: ["Ancho muslo", "Bota"] });
    expect(nueva.filas.map((f: { talle: string }) => f.talle)).toEqual(["1", "2", "3 (L)"]);
    expect(nueva.filas[2].valores).toEqual([[28, 29], [21, 21]]);
    expect((await pool.query("SELECT jsonb_array_length(filas) AS n FROM tienda.guias_talles WHERE nombre = 'Remera Clasica'")).rows[0].n).toBe(2);
    // La guía nueva se ve en la ficha como cualquier otra.
    const id = (await pool.query("SELECT id FROM tienda.guias_talles WHERE nombre = 'QA Excel nueva'")).rows[0].id;
    expect((await req("GET", `/v1/admin/guias-talles/${id}`, operador)).statusCode).toBe(200);
    // Exportar: un .xlsx con una hoja por guía, que se vuelve a leer igual.
    const x = await req("GET", "/v1/admin/guias-talles/excel", lectura2);
    expect(x.statusCode).toBe(200);
    expect(x.headers["content-type"]).toBe(XLSX);
    expect(String(x.headers["content-disposition"])).toMatch(/^attachment; filename="guias-de-talles-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    const hojas = leerXlsx(x.rawPayload);
    expect(hojas.find((h) => h.nombre === "QA Excel nueva")?.filas).toEqual([["Medida", "1", "2", "3 (L)"], ["Ancho muslo", 26, "27,5", "28-29"], ["Bota", "-", 20, 21]]);
    await pool.query("DELETE FROM tienda.guias_talles WHERE nombre = 'QA Excel nueva'");
  });
  it("importar una guía que ya tiene productos manda a dibujar su imagen", async () => {
    const { escribirXlsx } = await import("../src/lib/xlsx.js");
    const g = (await pool.query("SELECT id FROM tienda.guias_talles WHERE nombre = 'Remera Clasica'")).rows[0].id;
    await pool.query("UPDATE tienda.productos SET guia_talles_id = $2 WHERE id = $1", [ids["qa-adm-5"], g]);
    fotosEncoladas.length = 0;
    const r = await subir(Buffer.from(escribirXlsx([{ nombre: "Remera Clasica", filas: [["Medida", "S", "M"], ["Ancho Pecho", 56, 58]] }])), operador);
    expect(r.statusCode, r.body).toBe(200);
    expect(fotosEncoladas).toEqual(["qa-adm-5"]);
    await pool.query("UPDATE tienda.productos SET guia_talles_id = NULL WHERE id = $1", [ids["qa-adm-5"]]);
  });
});

describe("pasada para todos: imágenes automáticas", () => {
  it("sólo operador o más; encola todos los productos publicados", async () => {
    expect((await req("POST", "/v1/admin/fotos-auto/regenerar", undefined)).statusCode).toBe(401);
    expect((await req("POST", "/v1/admin/fotos-auto/regenerar", lectura2)).statusCode).toBe(403);
    fotosEncoladas.length = 0;
    const r = await req("POST", "/v1/admin/fotos-auto/regenerar", operador);
    expect(r.statusCode, r.body).toBe(200);
    const publicados = (await pool.query("SELECT count(*)::int n FROM tienda.productos WHERE visible AND en_stocker")).rows[0].n;
    expect(r.json()).toEqual({ ok: true, productos: publicados });
    expect(fotosEncoladas).toHaveLength(publicados);
    expect(fotosEncoladas).toContain("qa-adm-1");
  });
});

describe("eventos de temporada (0032)", () => {
  const en = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const evento = (cambios: object, token = operador) => req("PUT", "/v1/admin/eventos/navidad", token, cambios);
  const ficha = async () => (await app.inject("/v1/productos/qa-adm-3")).json();
  const config = async () => (await app.inject("/v1/config")).json();
  const hayBanner = async () => (await app.inject("/v1/portada")).json().banners.some((b: { titulo: string | null }) => b.titulo === "QA adm evento");
  const hayPromo = async () => (await promocionesVigentes(pool)).some((c) => c.nombre === "QA adm promo evento");

  it("sólo el backoffice los ve y los cambia: sin sesión 401, lectura no cambia nada, un evento que no existe 404", async () => {
    expect((await req("GET", "/v1/admin/eventos")).statusCode).toBe(401);
    expect((await req("PUT", "/v1/admin/eventos/navidad", undefined, { activo: true })).statusCode).toBe(401);
    expect((await req("PUT", "/v1/admin/eventos/navidad/vinculos", undefined, {})).statusCode).toBe(401);
    const lista = await req("GET", "/v1/admin/eventos", lectura2);
    expect(lista.statusCode).toBe(200);
    expect(lista.json().eventos.find((e: { clave: string }) => e.clave === "navidad")).toMatchObject({ activo: false, vigente: false });
    expect((await evento({ activo: true }, lectura2)).statusCode).toBe(403);
    expect((await req("PUT", "/v1/admin/eventos/navidad/vinculos", lectura2, {})).statusCode).toBe(403);
    expect((await req("PUT", "/v1/admin/eventos/no-existe", operador, { activo: true })).statusCode).toBe(404);
    expect((await app.inject("/v1/config")).json().evento).toBeNull();
  });

  it("banners de Navidad (0034): vienen atados al evento, salen primeros al prenderlo y se van al apagarlo", async () => {
    const titulos = async () => (await app.inject("/v1/portada")).json().banners.map((b: { titulo: string | null }) => b.titulo);
    const suyos = ["Navidad en Isuwaya", "2da unidad al 50% OFF", "10% OFF en compras de más de $120.000"];
    for (const t of suyos) expect(await titulos()).not.toContain(t);
    expect((await evento({ activo: true })).statusCode).toBe(200);
    const prendido = await titulos();
    for (const t of suyos) expect(prendido).toContain(t);
    // Primero el de Navidad, y los otros después (orden de Portada).
    expect(prendido.indexOf("Navidad en Isuwaya")).toBeLessThan(prendido.indexOf("2da unidad al 50% OFF"));
    expect((await evento({ activo: false })).statusCode).toBe(200);
    for (const t of suyos) expect(await titulos()).not.toContain(t);
  });

  it("descuento, promoción y banner atados a Navidad: nada hasta prenderla, todo junto al prenderla, y todo se va al apagarla", async () => {
    const d = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm navidad 25", porcentaje: 25, alcance: "productos", productoIds: [ids["qa-adm-3"]] });
    const c = await req("POST", "/v1/admin/cupones", dueno, { automatico: true, nombre: "QA adm promo evento", tipo: "porcentaje", valor: 10 });
    const b = await req("POST", "/v1/admin/banners", operador, { alt: "QA adm evento", titulo: "QA adm evento", orden: -100 });
    expect([d.statusCode, c.statusCode, b.statusCode], d.body + c.body + b.body).toEqual([201, 201, 200]);
    // Sin atar al evento, el descuento y la promo valen como siempre.
    expect((await ficha()).descuento).toBe(25);
    expect(await hayPromo()).toBe(true);
    expect(await hayBanner()).toBe(true);

    const vinc = await req("PUT", "/v1/admin/eventos/navidad/vinculos", operador, { descuentos: [d.json().id], cupones: [c.json().id], banners: [b.json().banner.id] });
    expect(vinc.statusCode, vinc.body).toBe(200);
    // Atados y el evento apagado: la tienda queda como si no existieran.
    expect((await ficha()).descuento).toBeNull();
    expect(await hayPromo()).toBe(false);
    expect(await hayBanner()).toBe(false);
    expect((await config()).evento).toBeNull();
    const lista = (await req("GET", "/v1/admin/eventos", operador)).json();
    expect(lista.eventos.find((e: { clave: string }) => e.clave === "navidad")).toMatchObject({ descuentos: 1, cupones: 1, banners: 1, vigente: false });
    expect(lista.disponibles.descuentos.find((x: { id: number }) => x.id === d.json().id).evento).toBe("navidad");

    // Se prende: todo junto.
    expect((await evento({ activo: true })).statusCode).toBe(200);
    expect((await ficha()).descuento).toBe(25);
    expect(await hayPromo()).toBe(true);
    expect(await hayBanner()).toBe(true);
    expect((await config()).evento).toMatchObject({ clave: "navidad", nombre: "Navidad", hasta: null });

    // Con fecha de fin vencida el evento deja de estar vigente aunque siga prendido.
    expect((await evento({ activo: true, desde: en(-48), hasta: en(-1) })).statusCode).toBe(200);
    expect((await ficha()).descuento).toBeNull();
    expect((await config()).evento).toBeNull();
    // Programado para más adelante: tampoco.
    expect((await evento({ activo: true, desde: en(24), hasta: en(48) })).statusCode).toBe(200);
    expect(await hayBanner()).toBe(false);
    // Fechas al revés: no se aceptan.
    expect((await evento({ activo: true, desde: en(10), hasta: en(5) })).statusCode).toBe(400);

    // En curso con fecha de fin: la tienda la informa.
    const fin = en(48);
    expect((await evento({ activo: true, hasta: fin })).statusCode).toBe(200);
    expect((await config()).evento).toMatchObject({ clave: "navidad", nombre: "Navidad", hasta: fin });

    // Se apaga: vuelve todo a la normalidad.
    expect((await evento({ activo: false })).statusCode).toBe(200);
    expect((await ficha()).descuento).toBeNull();
    expect(await hayPromo()).toBe(false);
    expect(await hayBanner()).toBe(false);

    // Soltar los vínculos devuelve las filas a funcionar solas.
    await req("PUT", "/v1/admin/eventos/navidad/vinculos", operador, { descuentos: [], cupones: [], banners: [] });
    expect((await ficha()).descuento).toBe(25);
    expect(await hayPromo()).toBe(true);
    // Y todo quedó en la auditoría.
    const acciones = (await pool.query("SELECT accion FROM tienda.auditoria WHERE entidad = 'evento' AND entidad_id = 'navidad' AND actor = 'qa-adm-op@test.com'")).rows.map((r) => r.accion);
    expect(acciones).toEqual(expect.arrayContaining(["prender_evento", "apagar_evento", "vincular_evento"]));
  });

  it("un descuento relámpago o un id que no existe no se pueden atar; y hay un solo evento activo a la vez", async () => {
    const r = await req("POST", "/v1/admin/relampagos", dueno, { nombre: "QA adm relámpago evento", porcentaje: 10, productoIds: [ids["qa-adm-3"]], hasta: en(5) });
    expect(r.statusCode, r.body).toBe(201);
    expect((await req("PUT", "/v1/admin/eventos/navidad/vinculos", operador, { descuentos: [r.json().id] })).statusCode).toBe(400);
    expect((await req("PUT", "/v1/admin/eventos/navidad/vinculos", operador, { cupones: [2_000_000_000] })).statusCode).toBe(400);

    await pool.query("INSERT INTO tienda.eventos (clave, nombre) VALUES ('qa-adm-cupido', 'QA Cupido')");
    expect((await evento({ activo: true })).statusCode).toBe(200);
    expect((await req("PUT", "/v1/admin/eventos/qa-adm-cupido", operador, { activo: true })).statusCode).toBe(200);
    const activos = (await req("GET", "/v1/admin/eventos", operador)).json().eventos.filter((e: { activo: boolean }) => e.activo).map((e: { clave: string }) => e.clave);
    expect(activos).toEqual(["qa-adm-cupido"]);
    expect((await config()).evento).toMatchObject({ clave: "qa-adm-cupido" });
  });
  it("promos de Navidad: tope de 25 % por descuento, 2da unidad al 50 % y nunca se suma a la rebaja de la prenda", async () => {
    await pool.query("DELETE FROM tienda.descuentos WHERE nombre LIKE 'QA adm navidad%' OR nombre = 'QA adm relámpago evento'");
    await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA adm%'");   // las promos de pruebas anteriores no se mezclan con las de Navidad
    const carro = async (items: Array<{ sku: string; cantidad: number }>) => (await app.inject({ method: "POST", url: "/v1/carrito", payload: { items, medioPago: "mercadopago" } })).json();
    // Las dos promos de Navidad vienen atadas de la migración; el test anterior las soltó, así que se vuelven a atar.
    const promos = (await pool.query<{ id: number }>("SELECT id FROM tienda.cupones WHERE creado_por = 'migracion 0033'")).rows.map((r) => r.id);
    expect(promos).toHaveLength(2);
    const vincular = (descuentos: number[]) => req("PUT", "/v1/admin/eventos/navidad/vinculos", operador, { descuentos, cupones: promos });
    const joggers = [{ sku: "QA-ADM-2-1", cantidad: 1 }, { sku: "QA-ADM-2-2", cantidad: 1 }];   // 2 × $20.000, mayorista $8.000
    expect((await req("GET", "/v1/admin/eventos", operador)).json().eventos.find((e: { clave: string }) => e.clave === "navidad").descuentoMax).toBe(25);

    // El tope lo hace cumplir la base: ni atando uno de 30 %, ni subiéndole el % a uno ya atado.
    const alto = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm navidad 30", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-3"]] });
    const v = await vincular([alto.json().id]);
    expect([v.statusCode, v.json().error]).toEqual([400, "tope_evento"]);
    await req("DELETE", `/v1/admin/descuentos/${alto.json().id}`, dueno);   // sin atar, el de 30 % valdría siempre
    const bien = await req("POST", "/v1/admin/descuentos", dueno, { nombre: "QA adm navidad 25", porcentaje: 25, alcance: "productos", productoIds: [ids["qa-adm-3"]] });
    expect((await vincular([bien.json().id])).statusCode).toBe(200);
    const sube = await req("PUT", `/v1/admin/descuentos/${bien.json().id}`, dueno, { nombre: "QA adm navidad 25", porcentaje: 30, alcance: "productos", productoIds: [ids["qa-adm-3"]] });
    expect([sube.statusCode, sube.json().error]).toEqual([400, "tope_evento"]);

    // Con el evento apagado, las promos de Navidad (cargadas por la migración) no existen para el cliente.
    expect((await evento({ activo: false })).statusCode).toBe(200);
    let c = await carro(joggers);
    expect([c.descuentoCupon, c.cupon]).toEqual([0, null]);
    // Prendido: la 2da unidad al 50 % entre cualquier prenda (el piso mayorista deja $12.000 de margen, alcanza para los $10.000).
    expect((await evento({ activo: true })).statusCode).toBe(200);
    c = await carro(joggers);
    expect([c.subtotal, c.descuentoCupon, c.total, c.cupon.nombre]).toEqual([4_000_000, 1_000_000, 3_000_000, "2da unidad al 50%"]);
    // La campera ($50.000, mayorista $20.000) con el 25 % de Navidad queda en $37.500. La 2da unidad NO se suma: la 2da baja de
    // $37.500 a $25.000 (el 50 % de la lista), o sea $12.500 menos; no el 50 % sobre $37.500.
    c = await carro([{ sku: "QA-ADM-3-1", cantidad: 2 }]);
    expect([c.lineas[0].precio, c.subtotal, c.descuentoCupon, c.total]).toEqual([3_750_000, 7_500_000, 1_250_000, 6_250_000]);
  });
  it("Amigo invisible: la colección «evento» trae sólo las prendas con un descuento de Navidad vigente, y la config lista las promos del evento", async () => {
    // El test anterior dejó Navidad prendida y el 25 % atado a la campera.
    const slugs = async () => (await app.inject("/v1/productos?coleccion=evento")).json().productos.map((x: { slug: string }) => x.slug);
    expect(await slugs()).toEqual(["qa-adm-3"]);
    expect((await config()).evento.promos).toEqual(["10% OFF en compras de más de $120.000", "2da unidad al 50%"]);
    // Apagada: la colección queda vacía y la config no trae evento (la página da 404 y nada la enlaza).
    expect((await evento({ activo: false })).statusCode).toBe(200);
    expect(await slugs()).toEqual([]);
    expect((await config()).evento).toBeNull();
  });
});

describe("ruleta (0037)", () => {
  const sesion = (method: "GET" | "POST", url: string, token?: string, payload?: unknown) =>
    app.inject({ method, url, headers: { ...IP, ...(token ? { "x-isu-sesion": token } : {}) }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const registrar = async (n: string) => {
    const r = await app.inject({ method: "POST", url: "/v1/cuenta/registro", headers: IP, payload: { email: `qa-adm-ruleta-${n}@test.com`, contrasena: "una-clave-larga-1", nombre: "Ruleta", apellido: `Prueba ${n}` } });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().token as string;
  };
  const premios = (lista: Array<{ etiqueta: string; tipo: string; valor: number; peso: number; minimo?: number }>) =>
    req("PUT", "/v1/admin/ruleta/premios", operador, { premios: lista.map((p) => ({ minimo: 0, activo: true, ...p })) });
  const config = (c: Partial<{ manual: boolean; conEventos: boolean; cadaDias: number; venceDias: number }>) =>
    req("PUT", "/v1/admin/ruleta", operador, { manual: false, conEventos: true, cadaDias: 7, venceDias: 30, ...c });
  const carro = async (token: string | undefined, cupon: string, cantidad = 2) => (await sesion("POST", "/v1/carrito", token, { items: [{ sku: "QA-ADM-2-1", cantidad }], medioPago: "mercadopago", cupon })).json();
  const atras = (token: string, dias: number) => pool.query("UPDATE tienda.ruleta_giros SET creado_en = now() - make_interval(days => $1) WHERE cliente_id = (SELECT cliente_id FROM tienda.sesiones WHERE id = encode(sha256($2::bytea), 'hex'))", [dias, token]);
  const SOLO_10 = [{ etiqueta: "10% OFF", tipo: "porcentaje", valor: 10, peso: 100 }, { etiqueta: "Sin suerte", tipo: "nada", valor: 0, peso: 0 }];
  let original: Array<Record<string, unknown>> = [];
  let a = "", b = "";

  beforeAll(async () => {
    original = (await req("GET", "/v1/admin/ruleta", operador)).json().premios.map((p: Record<string, unknown>) => ({ id: p.id, etiqueta: p.etiqueta, tipo: p.tipo, valor: p.valor, minimo: p.minimo, peso: p.peso, activo: p.activo }));
    expect(original.length).toBeGreaterThanOrEqual(8);
  });
  afterAll(async () => {
    await req("PUT", "/v1/admin/ruleta/premios", operador, { premios: original });
    await config({});
    await req("PUT", "/v1/admin/eventos/navidad", operador, { activo: false });
  });

  it("sólo la cuenta ve y gira SU ruleta; el backoffice pide sesión y rol", async () => {
    for (const r of [await sesion("GET", "/v1/cuenta/ruleta"), await sesion("POST", "/v1/cuenta/ruleta/girar")]) expect(r.statusCode).toBe(401);
    // La sesión del backoffice no sirve para la cuenta, ni la de una cuenta para el backoffice.
    expect((await app.inject({ method: "GET", url: "/v1/cuenta/ruleta", headers: { ...IP, "x-isu-admin": operador } })).statusCode).toBe(401);
    a = await registrar("a");
    expect((await sesion("GET", "/v1/admin/ruleta", a)).statusCode).toBe(401);
    expect((await sesion("GET", "/v1/cuenta/ruleta", a)).statusCode).toBe(200);
    expect((await req("GET", "/v1/admin/ruleta")).statusCode).toBe(401);
    expect((await req("GET", "/v1/admin/ruleta", lectura2)).statusCode).toBe(200);
    expect((await req("PUT", "/v1/admin/ruleta", lectura2, { manual: true, conEventos: true, cadaDias: 7, venceDias: 30 })).statusCode).toBe(403);
    expect((await req("PUT", "/v1/admin/ruleta/premios", lectura2, { premios: SOLO_10.map((p) => ({ minimo: 0, activo: true, ...p })) })).statusCode).toBe(403);
    // Valores inválidos: no se aceptan.
    expect((await req("PUT", "/v1/admin/ruleta", operador, { manual: true, conEventos: true, cadaDias: 0, venceDias: 30 })).statusCode).toBe(400);
    expect((await premios([{ etiqueta: "x", tipo: "porcentaje", valor: 0, peso: 10 }, { etiqueta: "Nada", tipo: "nada", valor: 0, peso: 10 }])).statusCode).toBe(400);
    expect((await premios([{ etiqueta: "Sólo nada", tipo: "nada", valor: 0, peso: 0 }, { etiqueta: "Nada 2", tipo: "nada", valor: 0, peso: 0 }])).statusCode).toBe(400);
  });

  it("apagada (sin evento ni activación a mano) no deja girar", async () => {
    expect((await config({})).statusCode).toBe(200);
    const e = (await sesion("GET", "/v1/cuenta/ruleta", a)).json();
    expect([e.disponible, e.motivo]).toEqual([false, "apagada"]);
    const g = await sesion("POST", "/v1/cuenta/ruleta/girar", a);
    expect([g.statusCode, g.json().error]).toEqual([409, "ruleta_apagada"]);
  });

  it("prendida a mano: el sorteo es del servidor, el cupón es personal y de un solo uso, y se gira una vez por semana", async () => {
    expect((await premios(SOLO_10)).statusCode).toBe(200);
    expect((await config({ manual: true })).statusCode).toBe(200);
    b = await registrar("b");
    const g = await sesion("POST", "/v1/cuenta/ruleta/girar", a);
    expect(g.statusCode, g.body).toBe(200);
    const r = g.json();
    expect([r.premio.etiqueta, r.indice]).toEqual(["10% OFF", 0]);
    expect(r.cupon.codigo).toMatch(/^RULETA-[A-Z0-9]{8}$/);
    const fila = (await pool.query("SELECT c.tipo, c.valor, c.usos_max, c.acumula, c.evento_id, c.hasta, c.cliente_id, cl.email FROM tienda.cupones c JOIN tienda.clientes cl ON cl.id = c.cliente_id WHERE c.codigo = $1", [r.cupon.codigo])).rows[0];
    expect(fila).toMatchObject({ tipo: "porcentaje", valor: 10, usos_max: 1, acumula: false, evento_id: null, email: "qa-adm-ruleta-a@test.com" });
    expect(Math.round((new Date(fila.hasta).getTime() - Date.now()) / 86_400_000)).toBe(30);

    // Los cupones personales de la ruleta no ensucian la lista del backoffice (ni se editan desde ahí).
    expect((await req("GET", "/v1/admin/cupones", operador)).json().cupones.some((c: { codigo: string | null }) => c.codigo === r.cupon.codigo)).toBe(false);
    // Una vez por semana: el segundo giro inmediato se rechaza y dice cuándo.
    const otra = await sesion("POST", "/v1/cuenta/ruleta/girar", a);
    expect([otra.statusCode, otra.json().error]).toEqual([409, "ruleta_espera"]);
    expect(otra.json().proximoGiro).toBeTruthy();
    const e = (await sesion("GET", "/v1/cuenta/ruleta", a)).json();
    expect([e.disponible, e.motivo, e.cupones.map((c: { codigo: string }) => c.codigo)]).toEqual([false, "espera", [r.cupon.codigo]]);
    // Los cupones de A no aparecen en la cuenta de B.
    expect((await sesion("GET", "/v1/cuenta/ruleta", b)).json().cupones).toEqual([]);

    // Sólo A lo puede usar: B y un invitado no.
    const deA = await carro(a, r.cupon.codigo);
    expect([deA.descuentoCupon, deA.cupon?.codigo]).toEqual([400_000, r.cupon.codigo]);
    expect((await carro(b, r.cupon.codigo)).avisoCupon).toBe("Ese cupón no existe. Revisá que esté bien escrito.");
    expect((await carro(undefined, r.cupon.codigo)).avisoCupon).toBe("Ingresá a tu cuenta para usar este cupón.");

    // Pasada la semana vuelve a girar.
    await atras(a, 8);
    expect((await sesion("POST", "/v1/cuenta/ruleta/girar", a)).statusCode).toBe(200);
    expect((await sesion("GET", "/v1/cuenta/ruleta", a)).json().cupones).toHaveLength(2);
  });

  it("un premio «sin premio» no genera cupón pero gasta el giro", async () => {
    expect((await premios([{ etiqueta: "Casi ganás", tipo: "nada", valor: 0, peso: 100 }, { etiqueta: "10% OFF", tipo: "porcentaje", valor: 10, peso: 0 }])).statusCode).toBe(200);
    await atras(a, 8);
    const antes = (await pool.query("SELECT count(*)::int AS n FROM tienda.cupones WHERE creado_por = 'ruleta' AND cliente_id IS NOT NULL AND codigo LIKE 'RULETA-%' AND cliente_id = (SELECT id FROM tienda.clientes WHERE email = 'qa-adm-ruleta-a@test.com')")).rows[0].n;
    const g = await sesion("POST", "/v1/cuenta/ruleta/girar", a);
    expect([g.json().premio.etiqueta, g.json().cupon]).toEqual(["Casi ganás", null]);
    const despues = (await pool.query("SELECT count(*)::int AS n FROM tienda.cupones WHERE creado_por = 'ruleta' AND cliente_id = (SELECT id FROM tienda.clientes WHERE email = 'qa-adm-ruleta-a@test.com')")).rows[0].n;
    expect(despues).toBe(antes);
    expect((await sesion("POST", "/v1/cuenta/ruleta/girar", a)).statusCode).toBe(409);
  });

  it("en un evento aparece sola y el cupón queda atado a él: se va cuando el evento se apaga", async () => {
    expect((await premios(SOLO_10)).statusCode).toBe(200);
    expect((await config({ manual: false })).statusCode).toBe(200);
    expect((await sesion("GET", "/v1/cuenta/ruleta", b)).json().disponible).toBe(false);
    expect((await req("PUT", "/v1/admin/eventos/navidad", operador, { activo: true, hasta: new Date(Date.now() + 3 * 86_400_000).toISOString() })).statusCode).toBe(200);
    const e = (await sesion("GET", "/v1/cuenta/ruleta", b)).json();
    expect([e.disponible, e.evento]).toEqual([true, "Navidad"]);
    const g = (await sesion("POST", "/v1/cuenta/ruleta/girar", b)).json();
    const fila = (await pool.query("SELECT c.evento_id, c.hasta FROM tienda.cupones c WHERE c.codigo = $1", [g.cupon.codigo])).rows[0];
    expect(fila.evento_id).not.toBeNull();
    // Dura lo que queda del evento (3 días), no los 30 de la ruleta.
    expect(Math.round((new Date(fila.hasta).getTime() - Date.now()) / 86_400_000)).toBe(3);
    // (Con 1 prenda: con 2, la promo «2da unidad al 50%» del evento descuenta más y rige ella: uno solo por compra.)
    expect((await carro(b, g.cupon.codigo, 1)).descuentoCupon).toBe(200_000);
    expect((await carro(b, g.cupon.codigo)).cupon.nombre).toBe("2da unidad al 50%");
    // Se apaga el evento: la ruleta se cierra y el cupón deja de valer.
    expect((await req("PUT", "/v1/admin/eventos/navidad", operador, { activo: false })).statusCode).toBe(200);
    expect((await sesion("GET", "/v1/cuenta/ruleta", b)).json()).toMatchObject({ disponible: false, motivo: "apagada", cupones: [] });
    expect((await carro(b, g.cupon.codigo)).avisoCupon).toBe("Ese cupón ya no está vigente.");
  });

  it("sin cuenta también se puede girar (con el identificador del navegador): uno por dispositivo y semana, y un tope por conexión", async () => {
    const { randomBytes } = await import("node:crypto");
    const token = () => randomBytes(24).toString("base64url");
    const inv = (method: "GET" | "POST", url: string, ip: string, payload?: unknown) =>
      app.inject({ method, url, headers: { "x-isu-interno": INTERNO, "x-isu-ip": ip }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const girar = (t: string, ip: string) => inv("POST", "/v1/ruleta/girar", ip, { dispositivo: t });
    expect((await premios(SOLO_10)).statusCode).toBe(200);
    expect((await config({ manual: true })).statusCode).toBe(200);
    await pool.query("DELETE FROM tienda.ruleta_giros WHERE cliente_id IS NULL");
    // Un identificador inventado o corto no sirve.
    expect((await inv("GET", "/v1/ruleta?d=corto", "10.7.7.1")).statusCode).toBe(400);
    expect((await girar("corto", "10.7.7.1")).statusCode).toBe(400);

    const t1 = token();
    const e0 = (await inv("GET", `/v1/ruleta?d=${t1}`, "10.7.7.1")).json();
    expect([e0.disponible, e0.cupones]).toEqual([true, []]);
    const g = await girar(t1, "10.7.7.1");
    expect(g.statusCode, g.body).toBe(200);
    const cod = g.json().cupon.codigo as string;
    const fila = (await pool.query("SELECT cliente_id, usos_max, tipo, valor FROM tienda.cupones WHERE codigo = $1", [cod])).rows[0];
    expect(fila).toMatchObject({ cliente_id: null, usos_max: 1, tipo: "porcentaje", valor: 10 });
    // Se guarda el hash del identificador y de la IP, nunca el valor en claro.
    const giro = (await pool.query("SELECT dispositivo, ip_hash FROM tienda.ruleta_giros WHERE cupon_id = (SELECT id FROM tienda.cupones WHERE codigo = $1)", [cod])).rows[0];
    expect([giro.dispositivo === t1, giro.ip_hash.includes("10.7.7.1"), giro.dispositivo.length]).toEqual([false, false, 64]);

    // El mismo dispositivo no gira dos veces en la semana; y sólo ve SUS cupones.
    const otra = await girar(t1, "10.7.7.1");
    expect([otra.statusCode, otra.json().error]).toEqual([409, "ruleta_espera"]);
    expect((await inv("GET", `/v1/ruleta?d=${t1}`, "10.7.7.1")).json()).toMatchObject({ disponible: false, motivo: "espera", cupones: [{ codigo: cod }] });
    const t2 = token();
    expect((await inv("GET", `/v1/ruleta?d=${t2}`, "10.7.7.1")).json().cupones).toEqual([]);

    // El cupón del invitado es un código de un solo uso: sirve sin sesión.
    expect((await carro(undefined, cod)).descuentoCupon).toBe(400_000);

    // Tope por conexión: borrar el localStorage no da giros infinitos desde la misma IP.
    expect((await girar(t2, "10.7.7.1")).statusCode).toBe(200);
    expect((await girar(token(), "10.7.7.1")).statusCode).toBe(200);
    const tope = await girar(token(), "10.7.7.1");
    expect([tope.statusCode, tope.json().error]).toEqual([409, "ruleta_espera"]);
    expect(tope.json().proximoGiro).toBeTruthy();
    // Otra conexión sí; y una cuenta con sesión no se ve afectada por el tope de la conexión.
    expect((await girar(token(), "10.7.7.2")).statusCode).toBe(200);
    const cuenta = await registrar("inv");
    expect((await sesion("POST", "/v1/cuenta/ruleta/girar", cuenta)).statusCode).toBe(200);
    // Cerrada: el invitado tampoco puede.
    expect((await config({ manual: false })).statusCode).toBe(200);
    const cerrada = await girar(token(), "10.7.7.3");
    expect([cerrada.statusCode, cerrada.json().error]).toEqual([409, "ruleta_apagada"]);
  });

  it("el sorteo respeta los pesos (con una fuente de azar fija) y nunca elige un premio de peso 0", async () => {
    const { elegirPremio } = await import("../src/lib/ruleta.js");
    const ps = [{ id: 1, etiqueta: "A", tipo: "porcentaje" as const, valor: 5, minimo: 0, peso: 70 }, { id: 2, etiqueta: "B", tipo: "nada" as const, valor: 0, minimo: 0, peso: 30 }];
    expect([0, 69, 70, 99].map((x) => elegirPremio(ps, () => x).premio.etiqueta)).toEqual(["A", "A", "B", "B"]);
    expect(() => elegirPremio([{ ...ps[0]!, peso: 0 }], () => 0)).toThrow();
  });
});

describe("cupones visibles en la tienda (0038)", () => {
  const publico = async () => (await app.inject({ method: "GET", url: "/v1/cupones", headers: { "x-isu-interno": INTERNO, "x-isu-ip": "10.6.6.6" } })).json();
  const base = { automatico: false, tipo: "porcentaje", valor: 15 };
  it("sólo se muestra lo que el dueño marcó como visible (nunca un código secreto ni un cupón de la ruleta)", async () => {
    await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA adm%'");
    const vis = await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMVIS", nombre: "QA adm visible", visible: true, descripcion: "Para tu primera compra", minimo: 1_000_000 });
    const sec = await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMSEC", nombre: "QA adm secreto" });
    const vencido = await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMVEN", nombre: "QA adm vencido", visible: true, desde: "2020-01-01T00:00:00Z", hasta: "2020-01-02T00:00:00Z" });
    const auto = await req("POST", "/v1/admin/cupones", dueno, { automatico: true, tipo: "porcentaje", valor: 5, nombre: "QA adm promo auto", minimo: 5_000_000 });
    expect([vis.statusCode, sec.statusCode, vencido.statusCode, auto.statusCode]).toEqual([201, 201, 201, 201]);
    const p = await publico();
    expect(p.cupones.map((c: { codigo: string }) => c.codigo)).toEqual(["QAADMVIS"]);
    expect(p.cupones[0]).toMatchObject({ nombre: "QA adm visible", descripcion: "Para tu primera compra", detalle: "15% OFF", minimo: 1_000_000, hasta: null });
    expect(p.promociones.map((x: { nombre: string }) => x.nombre)).toContain("QA adm promo auto");
    expect(p.promociones.find((x: { nombre: string }) => x.nombre === "QA adm promo auto")).toMatchObject({ detalle: "5% OFF", minimo: 5_000_000 });
    // Las promos del evento sólo salen con el evento vigente.
    expect(p.promociones.map((x: { nombre: string }) => x.nombre)).not.toContain("2da unidad al 50%");
    expect(JSON.stringify(p)).not.toContain("RULETA-");
    expect(p.ruleta).toEqual({ abierta: false, evento: null, cadaDias: 7, venceDias: 30 });
    // Se aplica en el carrito como cualquier otro: lo visible no cambia las reglas.
    const c = (await app.inject({ method: "POST", url: "/v1/carrito", headers: { "x-isu-interno": INTERNO, "x-isu-ip": "10.6.6.6" }, payload: { items: [{ sku: "QA-ADM-2-1", cantidad: 1 }, { sku: "QA-ADM-2-2", cantidad: 1 }], medioPago: "mercadopago", cupon: "QAADMVIS" } })).json();
    expect([c.cupon?.codigo, c.descuentoCupon]).toEqual(["QAADMVIS", 600_000]);
  });

  it("«visible» es sólo para cupones con código: una promo automática lo rechaza; se puede volver a ocultar", async () => {
    const mal = await req("POST", "/v1/admin/cupones", dueno, { automatico: true, tipo: "porcentaje", valor: 5, nombre: "QA adm mal", visible: true });
    expect(mal.statusCode).toBe(400);
    const lista = (await req("GET", "/v1/admin/cupones", operador)).json().cupones as Array<{ id: number; codigo: string | null; visible: boolean }>;
    const vis = lista.find((c) => c.codigo === "QAADMVIS")!;
    expect(vis.visible).toBe(true);
    const ocultar = await req("PUT", `/v1/admin/cupones/${vis.id}`, dueno, { ...base, codigo: "QAADMVIS", nombre: "QA adm visible", visible: false });
    expect(ocultar.statusCode, ocultar.body).toBe(200);
    expect((await publico()).cupones).toEqual([]);
    // Sólo un operador cambia lo que se muestra.
    expect((await req("PUT", `/v1/admin/cupones/${vis.id}`, lectura2, { ...base, codigo: "QAADMVIS", nombre: "QA adm visible", visible: true })).statusCode).toBe(403);
  });

  it("con una ruleta abierta, la tienda lo avisa (sin datos de nadie)", async () => {
    expect((await req("PUT", "/v1/admin/ruleta", operador, { manual: true, conEventos: true, cadaDias: 7, venceDias: 30 })).statusCode).toBe(200);
    expect((await publico()).ruleta).toEqual({ abierta: true, evento: null, cadaDias: 7, venceDias: 30 });
    // Y la config le avisa a la tienda para enlazar /ruleta sólo entonces.
    expect((await app.inject("/v1/config")).json().hayRuleta).toBe(true);
    expect((await req("PUT", "/v1/admin/ruleta", operador, { manual: false, conEventos: true, cadaDias: 7, venceDias: 30 })).statusCode).toBe(200);
    expect((await app.inject("/v1/config")).json().hayRuleta).toBe(false);
  });

  it("«Cupones disponibles» del carrito: cada cupón evaluado contra ese carrito (ahorra $X o te faltan $Y), y sólo con los cupones de quien pregunta", async () => {
    await pool.query("DELETE FROM tienda.cupones WHERE nombre LIKE 'QA adm%'");
    await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMV10", nombre: "QA adm diez", valor: 10, visible: true });
    await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMV20", nombre: "QA adm veinte", valor: 20, visible: true, minimo: 6_000_000 });
    await req("POST", "/v1/admin/cupones", dueno, { ...base, codigo: "QAADMSE2", nombre: "QA adm secreto 2", valor: 50 });
    const dosJoggers = [{ sku: "QA-ADM-2-1", cantidad: 1 }, { sku: "QA-ADM-2-2", cantidad: 1 }];   // 2 × $20.000
    const evaluar = (payload: unknown, token?: string, ip = "10.5.5.5") =>
      app.inject({ method: "POST", url: "/v1/cupones/evaluar", headers: { "x-isu-interno": INTERNO, "x-isu-ip": ip, ...(token ? { "x-isu-sesion": token } : {}) }, payload: payload as object });
    const r = await evaluar({ items: dosJoggers });
    expect(r.statusCode, r.body).toBe(200);
    const c = r.json().cupones as Array<{ codigo: string; aplicable: boolean; ahorro: number; falta: number | null; propio: boolean; detalle: string }>;
    // Sólo lo visible (nunca el secreto); lo que se puede usar primero.
    expect(c.map((x) => x.codigo)).toEqual(["QAADMV10", "QAADMV20"]);
    expect(c[0]).toMatchObject({ aplicable: true, ahorro: 400_000, falta: null, propio: false, detalle: "10% OFF" });
    expect(c[1]).toMatchObject({ aplicable: false, ahorro: 0, falta: 2_000_000 });
    // Más prendas: el de 20% ya se desbloquea y pasa a ser la mejor opción (rige uno por compra, el que más descuenta).
    const cinco = [{ sku: "QA-ADM-2-1", cantidad: 2 }, { sku: "QA-ADM-2-2", cantidad: 2 }];   // $80.000
    const r2 = (await evaluar({ items: cinco })).json().cupones;
    expect([r2[0].codigo, r2[0].aplicable, r2[0].ahorro]).toEqual(["QAADMV20", true, 1_600_000]);
    // El carrito vacío o un identificador inventado no sirven.
    expect((await evaluar({ items: [] })).statusCode).toBe(400);
    expect((await evaluar({ items: dosJoggers, dispositivo: "corto" })).statusCode).toBe(400);

    // Los cupones propios (ruleta): con el identificador del navegador, o con la sesión; nunca los de otro.
    const guardado = (await req("GET", "/v1/admin/ruleta", operador)).json().premios.map((p: Record<string, unknown>) => ({ id: p.id, etiqueta: p.etiqueta, tipo: p.tipo, valor: p.valor, minimo: p.minimo, peso: p.peso, activo: p.activo }));
    try {
      await req("PUT", "/v1/admin/ruleta/premios", operador, { premios: [{ etiqueta: "10% OFF", tipo: "porcentaje", valor: 10, peso: 100, minimo: 0, activo: true }, { etiqueta: "Sin suerte", tipo: "nada", valor: 0, peso: 0, minimo: 0, activo: true }] });
      await req("PUT", "/v1/admin/ruleta", operador, { manual: true, conEventos: true, cadaDias: 7, venceDias: 30 });
      const { randomBytes } = await import("node:crypto");
      const t = randomBytes(24).toString("base64url"), otro = randomBytes(24).toString("base64url");
      const g = await app.inject({ method: "POST", url: "/v1/ruleta/girar", headers: { "x-isu-interno": INTERNO, "x-isu-ip": "10.5.5.9" }, payload: { dispositivo: t } });
      expect(g.statusCode, g.body).toBe(200);
      const codigo = g.json().cupon.codigo as string;
      const mio = (await evaluar({ items: dosJoggers, dispositivo: t })).json().cupones;
      expect(mio.find((x: { codigo: string }) => x.codigo === codigo)).toMatchObject({ propio: true, aplicable: true, ahorro: 400_000 });
      expect((await evaluar({ items: dosJoggers })).json().cupones.some((x: { codigo: string }) => x.codigo === codigo)).toBe(false);
      expect((await evaluar({ items: dosJoggers, dispositivo: otro })).json().cupones.some((x: { codigo: string }) => x.codigo === codigo)).toBe(false);
    } finally {
      await req("PUT", "/v1/admin/ruleta/premios", operador, { premios: guardado });
      await req("PUT", "/v1/admin/ruleta", operador, { manual: false, conEventos: true, cadaDias: 7, venceDias: 30 });
    }
  });
});

describe("catálogo en PDF (0040)", () => {
  it("elige frente y espalda: las de isu-fotos (modelo, si no la prenda sola), del mismo color; si no hay, las dos primeras", () => {
    const f = (clave: string, origen: string | null, color: number | null = 1) => ({ producto_id: 1, clave, origen, alt: null, color_id: color });
    const fotos = [f("a", "ia/Remera/Negro/Solo-Frente"), f("b", "ia/Remera/Rojo/Mujer/Espalda", 2), f("c", "ia/Remera/Negro/Mujer/Frente"), f("d", "ia/Remera/Negro/Mujer/Espalda")];
    expect(frenteYEspalda(fotos).map((x) => x?.clave)).toEqual(["c", "d"]);
    expect(frenteYEspalda([f("a", "ia/R/N/Solo-Frente"), f("b", "ia/R/N/Solo-Espalda")]).map((x) => x?.clave)).toEqual(["a", "b"]);
    // Frente del modelo en un color y espalda del modelo en otro: mejor el par de la prenda sola del mismo color (misma prenda adelante y atrás).
    expect(frenteYEspalda([f("m1", "ia/R/Azul/Mujer/Frente", 1), f("m2", "ia/R/Gris/Mujer/Espalda", 2), f("s1", "ia/R/Azul/Solo-Frente", 1), f("s2", "ia/R/Azul/Solo-Espalda", 1)]).map((x) => x?.clave)).toEqual(["s1", "s2"]);
    // Sin vistas (fotos viejas o subidas a mano): las dos primeras; con una sola, sin espalda.
    expect(frenteYEspalda([f("x", null), f("y", null), f("z", null)]).map((x) => x?.clave)).toEqual(["x", "y"]);
    // Sin vistas, la otra foto del mismo color antes que la de otro color.
    expect(frenteYEspalda([f("x", null, 1), f("y", null, 2), f("z", null, 1)]).map((x) => x?.clave)).toEqual(["x", "z"]);
    expect(frenteYEspalda([f("x", null)]).map((x) => x?.clave ?? null)).toEqual(["x", null]);
    // La vista también se lee del texto alternativo que pone isu-fotos («Nombre - Color - Espalda»).
    expect(frenteYEspalda([{ ...f("p", null), alt: "Remera - Negro - Espalda" }, { ...f("q", null), alt: "Remera - Negro - Frente" }]).map((x) => x?.clave)).toEqual(["q", "p"]);
  });

  it("sólo el backoffice: se elige qué entra (operador) y se descarga el PDF compacto", async () => {
    expect((await req("GET", "/v1/admin/catalogo")).statusCode).toBe(401);
    expect((await req("GET", "/v1/admin/catalogo/pdf")).statusCode).toBe(401);
    expect((await req("PUT", "/v1/admin/catalogo", lectura2, { ids: [ids["qa-adm-1"]] })).statusCode).toBe(403);
    // Sin nada elegido: aviso, no un PDF vacío.
    expect((await req("PUT", "/v1/admin/catalogo", operador, { ids: [] })).statusCode).toBe(200);
    const vacio = await req("GET", "/v1/admin/catalogo/pdf", operador);
    expect([vacio.statusCode, vacio.json().error]).toEqual([400, "catalogo_vacio"]);

    expect((await req("PUT", "/v1/admin/catalogo", operador, { ids: [ids["qa-adm-1"], ids["qa-adm-2"]] })).statusCode).toBe(200);
    const lista = (await req("GET", "/v1/admin/catalogo", lectura2)).json().productos as Array<{ id: number; enCatalogo: boolean; sku: string }>;
    expect(lista.filter((p) => p.enCatalogo).map((p) => p.sku).sort()).toEqual(["QA-ADM-1", "QA-ADM-2"]);
    const r = await req("GET", "/v1/admin/catalogo/pdf", lectura2);
    expect(r.statusCode, r.body.slice(0, 200)).toBe(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(String(r.headers["content-disposition"])).toMatch(/attachment; filename="catalogo-isuwaya-/);
    expect(r.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    // Compacto: 16 productos por hoja, sin tapa.
    expect((await PDFDocument.load(r.rawPayload)).getPageCount()).toBe(1);
    const acciones = (await pool.query("SELECT accion FROM tienda.auditoria WHERE entidad = 'catalogo'")).rows.map((x) => x.accion);
    expect(acciones).toEqual(expect.arrayContaining(["seleccionar_catalogo", "descargar_catalogo"]));
  });

  it("16 productos por hoja: 17 productos son 2 hojas; sin foto, igual sale la ficha", async () => {
    const ficha = { nombre: "Remera ñandú «prueba» 😀", sku: "ISUQA", colores: ["Negro"], talles: ["M", "S"], frente: null, espalda: null };
    const pdf = await armarPdfCatalogo(Array.from({ length: 17 }, () => ficha), async () => null);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBe(2);
  });
});
