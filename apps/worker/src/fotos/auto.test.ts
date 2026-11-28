import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { crearPool, migrar } from "@isu/db";
import { almacenEnDisco, PATRON_FOTOS } from "@isu/almacen";
import { regenerarFotosAuto, type DepsAuto } from "./auto.js";

const pool = crearPool({ url: process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/stocker_test", max: 3 });
const BASE = 7_400_000;
const SLUG = "qa-auto-remera";
let producto = 0, guia = 0, d: DepsAuto;
const avisados: string[][] = [];

const GUIA = { nombre: "QA auto guía", tipo: "adulto", medidas: ["pecho", "Largo total"], filas: [{ talle: "S", valores: [[44, 46], [60, 60]] }, { talle: "M", valores: [[46.5, 46.5], null] }] };
const jpg = (w = 1000, h = 1250) => sharp({ create: { width: w, height: h, channels: 3, background: "#224488" } }).jpeg().toBuffer();
const auto = async () => (await pool.query("SELECT origen, clave, alt, tipo, color_id, ancho, alto, auto_hash FROM tienda.fotos WHERE producto_id = $1 AND origen LIKE 'auto/%' ORDER BY origen", [producto])).rows;

beforeAll(async () => { await migrar(pool); });
afterAll(async () => {
  await pool.query("DELETE FROM tienda.productos WHERE stocker_id >= $1 AND stocker_id < $2", [BASE, BASE + 100]);
  await pool.query("DELETE FROM tienda.guias_talles WHERE nombre = $1", [GUIA.nombre]);
  await pool.end();
});
beforeEach(async () => {
  await pool.query("DELETE FROM tienda.productos WHERE stocker_id >= $1 AND stocker_id < $2", [BASE, BASE + 100]);
  await pool.query("DELETE FROM tienda.guias_talles WHERE nombre = $1", [GUIA.nombre]);
  guia = (await pool.query("INSERT INTO tienda.guias_talles (nombre, tipo, medidas, filas) VALUES ($1,$2,$3,$4) RETURNING id", [GUIA.nombre, GUIA.tipo, JSON.stringify(GUIA.medidas), JSON.stringify(GUIA.filas)])).rows[0].id;
  producto = (await pool.query("INSERT INTO tienda.productos (stocker_id, stocker_padre, nombre, slug, visible, guia_talles_id) VALUES ($1,'QA-AUTO','Remera & auto <1>',$2,true,$3) RETURNING id", [BASE + 1, SLUG, guia])).rows[0].id;
  for (const [i, [clave, nombre]] of [["negro", "Negro"], ["rojo", "Rojo"]].entries()) {
    const c = (await pool.query("INSERT INTO tienda.producto_colores (producto_id, clave, nombre, hex, orden) VALUES ($1,$2,$3,'#c62828',$4) RETURNING id", [producto, clave, nombre, i])).rows[0].id;
    await pool.query("INSERT INTO tienda.variantes (producto_id, color_id, stocker_id, sku, talle, precio, stock, orden) VALUES ($1,$2,$3,$4,'M',1000,5,$5)", [producto, c, BASE * 10 + i, `QA-AUTO-${i}`, i]);
  }
  avisados.length = 0;
  d = { pool, fotos: almacenEnDisco(await mkdtemp(path.join(os.tmpdir(), "auto-")), PATRON_FOTOS), invalidar: async (s) => { avisados.push(s); }, borrarVieja: 0 };
});

describe("fotos automáticas: guía de talles y colores", () => {
  it("crea las dos como fotos generales 1200 × 1500, sin color, con su alt", async () => {
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "creada", guia: "creada" });
    const f = await auto();
    expect(f.map((x) => [x.origen, x.alt, x.tipo, x.color_id, x.ancho, x.alto])).toEqual([
      ["auto/colores", "Remera & auto <1> - Colores disponibles", "exhibicion", null, 1200, 1500],
      ["auto/guia", "Remera & auto <1> - Guía de talles", "exhibicion", null, 1200, 1500],
    ]);
    expect(avisados).toEqual([[SLUG]]);
    expect(((await d.fotos.leer(`${f[0].clave}-1200.webp`)))!.length).toBeGreaterThan(1000);
  });

  it("si nada cambió no dibuja de nuevo; si cambia la guía o un color, reemplaza sólo esa imagen", async () => {
    await regenerarFotosAuto(d, SLUG);
    const antes = await auto();
    avisados.length = 0;
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "igual", guia: "igual" });
    expect(await auto()).toEqual(antes);
    expect(avisados).toEqual([]);

    await pool.query("UPDATE tienda.guias_talles SET filas = $2 WHERE id = $1", [guia, JSON.stringify([{ talle: "S", valores: [[50, 50], [60, 60]] }, { talle: "M", valores: [[51, 51], [61, 61]] }])]);
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "igual", guia: "creada" });
    const despues = await auto();
    expect(despues[0]).toEqual(antes[0]); // los colores, intactos
    expect(despues[1].clave).not.toBe(antes[1].clave);
    await new Promise((r) => setTimeout(r, 100)); // el borrado de la vieja corre en un timer
    expect(await d.fotos.leer(`${antes[1].clave}-1200.webp`)).toBeNull(); // la imagen vieja se borró

    await pool.query("UPDATE tienda.producto_colores SET nombre = 'Rojo ladrillo' WHERE producto_id = $1 AND clave = 'rojo'", [producto]);
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "creada", guia: "igual" });
  });

  it("sin guía no hay foto de guía (y se borra la que había); con un solo color «Único» no hay foto de colores", async () => {
    await regenerarFotosAuto(d, SLUG);
    await pool.query("UPDATE tienda.productos SET guia_talles_id = NULL WHERE id = $1", [producto]);
    await pool.query("UPDATE tienda.producto_colores SET activo = false WHERE producto_id = $1 AND clave = 'rojo'", [producto]);
    await pool.query("UPDATE tienda.producto_colores SET nombre = 'Único' WHERE producto_id = $1 AND clave = 'negro'", [producto]);
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "borrada", guia: "borrada" });
    expect(await auto()).toEqual([]);
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "sin", guia: "sin" });
  });

  it("no cuenta para el tope de fotos y no toca las demás; el cuadradito sale de la solo-frente del color", async () => {
    const negro = (await pool.query("SELECT id FROM tienda.producto_colores WHERE producto_id = $1 AND clave = 'negro'", [producto])).rows[0].id;
    // Las 10 fotos que admite el producto (5 × 2 colores), una de ellas la solo-frente.
    for (let i = 0; i < 5; i++) await pool.query("INSERT INTO tienda.fotos (producto_id, tipo, color_id, orden, clave, ancho, alto, alt, origen) VALUES ($1,'color',$2,$3,$4,1000,1250,'x',$5)", [producto, negro, i, `p/aaaaaaaaaaaa/${String(i).repeat(16)}`, i === 0 ? "ia/Negro/Solo-frente" : null]);
    const rojo = (await pool.query("SELECT id FROM tienda.producto_colores WHERE producto_id = $1 AND clave = 'rojo'", [producto])).rows[0].id;
    for (let i = 0; i < 5; i++) await pool.query("INSERT INTO tienda.fotos (producto_id, tipo, color_id, orden, clave, ancho, alto) VALUES ($1,'color',$2,$3,$4,1000,1250)", [producto, rojo, i, `p/bbbbbbbbbbbb/${String(i).repeat(16)}`]);
    await d.fotos.guardar(`p/aaaaaaaaaaaa/${"0".repeat(16)}-1200.webp`, await sharp(await jpg()).webp().toBuffer(), "image/webp");
    expect(await regenerarFotosAuto(d, SLUG)).toEqual({ colores: "creada", guia: "creada" });
    expect((await pool.query("SELECT count(*)::int n FROM tienda.fotos WHERE producto_id = $1", [producto])).rows[0].n).toBe(12);
    // Cambia la solo-frente: cambian los datos y se dibuja de nuevo.
    await pool.query("UPDATE tienda.fotos SET clave = $2 WHERE producto_id = $1 AND origen = 'ia/Negro/Solo-frente'", [producto, "p/cccccccccccc/" + "9".repeat(16)]);
    expect((await regenerarFotosAuto(d, SLUG))?.colores).toBe("creada");
  });

  it("un producto que no está publicado no se toca", async () => {
    await pool.query("UPDATE tienda.productos SET visible = false WHERE id = $1", [producto]);
    expect(await regenerarFotosAuto(d, SLUG)).toBeNull();
    expect(await auto()).toEqual([]);
  });
});
