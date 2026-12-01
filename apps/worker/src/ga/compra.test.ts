import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crearPool, migrar } from "@isu/db";
import { crearCompraGa } from "./compra.js";

const DB = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/stocker_test";
const pool = crearPool({ url: DB, max: 2 });
const recibidos: Array<{ url: string; cuerpo: any }> = [];
let estado = 204;
let srv: http.Server;
let url = "";

async function pedido(n: string, medicion: object | null, pagado = true) {
  const { rows } = await pool.query(
    `INSERT INTO tienda.pedidos (acceso_hash, email, nombre, apellido, telefono, dni, entrega, direccion, transporte, servicio_envio, medio_pago, subtotal, envio, total, estado, medicion, pagado_en)
     VALUES (repeat('a', 64), $1, 'Ana', 'Pérez', '1155551234', '30111222', 'envio', $2, 'andreani', 'domicilio', 'transferencia', 300000, 50000, 350000, 'pagado', $3, $4) RETURNING id, numero`,
    [`qa-ga-${n}@test.com`, JSON.stringify({ calle: "Bacacay", numero: "1", cp: "C1406ABC", localidad: "San Justo", provincia: "Buenos Aires" }), medicion && JSON.stringify(medicion), pagado ? new Date() : null]);
  await pool.query("INSERT INTO tienda.pedido_items (pedido_id, sku, nombre, precio, cantidad) VALUES ($1, 'SKU1', 'Remera', 100000, 3)", [rows[0].id]);
  return rows[0].numero as string;
}

beforeAll(async () => {
  await migrar(pool);
  await pool.query("DELETE FROM tienda.pedidos WHERE email LIKE 'qa-ga-%'");
  srv = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    recibidos.push({ url: req.url!, cuerpo: JSON.parse(b) });
    res.writeHead(estado); res.end();
  }).listen(0);
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(async () => { await pool.query("DELETE FROM tienda.pedidos WHERE email LIKE 'qa-ga-%'"); srv.close(); await pool.end(); });

describe("compra a Google Analytics", () => {
  const ga = () => crearCompraGa({ pool, ga: { medicionId: "G-TEST1234", apiSecret: "secreto-de-prueba", url } });

  it("con consentimiento: client_id y sesión del navegador, montos en pesos", async () => {
    const numero = await pedido("1", { gaCid: "123456789.1700000000", gaSid: "1700000123", ua: "x" });
    expect(await ga().compra(numero)).toEqual({ enviado: true });
    const r = recibidos.at(-1)!;
    expect(r.url).toBe("/mp/collect?measurement_id=G-TEST1234&api_secret=secreto-de-prueba");
    expect(r.cuerpo.client_id).toBe("123456789.1700000000");
    expect(r.cuerpo.events[0]).toMatchObject({ name: "purchase", params: { transaction_id: numero, currency: "ARS", value: 3500, shipping: 500, session_id: "1700000123",
      items: [{ item_id: "SKU1", item_name: "Remera", price: 1000, quantity: 3 }] } });
    expect(JSON.stringify(r.cuerpo)).not.toContain("qa-ga-");
  });

  it("sin consentimiento: client_id fijo por pedido, sin sesión ni datos personales", async () => {
    const numero = await pedido("2", null);
    await ga().compra(numero);
    const a = recibidos.at(-1)!.cuerpo;
    await ga().compra(numero);
    expect(recibidos.at(-1)!.cuerpo.client_id).toBe(a.client_id);
    expect(a.client_id).toMatch(/^\d+\.\d+$/);
    expect(a.events[0].params.session_id).toBeUndefined();
    expect(JSON.stringify(a)).not.toMatch(/Pérez|qa-ga-|1155551234/);
  });

  it("sin pagar no manda; un 400 no se reintenta y un 500 sí", async () => {
    const antes = recibidos.length;
    expect(await ga().compra(await pedido("3", null, false))).toEqual({ motivo: "sin_pagar" });
    expect(recibidos.length).toBe(antes);
    const numero = await pedido("4", null);
    estado = 400;
    await expect(ga().compra(numero)).rejects.toMatchObject({ sinReintento: true });
    estado = 500;
    await expect(ga().compra(numero)).rejects.toMatchObject({ sinReintento: false });
    estado = 204;
  });
});
