import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { dibujarColores, dibujarGuia, type GuiaParaDibujar } from "./dibujo.js";

const valido = async (b: Buffer) => {
  const m = await sharp(b).metadata();
  expect([m.format, m.width, m.height]).toEqual(["jpeg", 1200, 1500]);
};
const guia = (talles: string[], medidas: string[]): GuiaParaDibujar => ({
  medidas: medidas.map((nombre) => ({ nombre })),
  filas: talles.map((talle, j) => ({ talle, valores: medidas.map((_, i) => (j % 4 === 3 ? null : j % 3 === 0 ? [40 + i, 42 + i] as [number, number] : [40 + i + j / 2, 40 + i + j / 2] as [number, number])) })),
});

describe("dibujarGuia", () => {
  it("guía chica y guía grande (20 talles × 8 medidas) dan un JPG de 1200 × 1500", async () => {
    await valido(await dibujarGuia({ titulo: "Remera & Co <básica>", guia: guia(["S", "M", "L", "XL"], ["Ancho de pecho", "Largo total"]) }));
    const t20 = ["XS", "S", "M", "L", "XL", "XXL", "3XL", "4XL", "5XL", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14"];
    await valido(await dibujarGuia({ titulo: "Ñandú Pantalón cargo algodón oversize con bolsillos laterales", guia: { ...guia(t20, ["a", "b", "c", "d", "e", "f", "g", "h"].map((x) => `Medida ${x}`)), nota: "Medidas de la prenda." } }));
  });
  it("dibuja distinto cuando cambia un valor", async () => {
    const a = await dibujarGuia({ titulo: "X", guia: guia(["S", "M"], ["Largo"]) });
    const g = guia(["S", "M"], ["Largo"]); g.filas[0]!.valores[0] = [99, 99];
    expect((await dibujarGuia({ titulo: "X", guia: g })).equals(a)).toBe(false);
  });
});

describe("dibujarColores", () => {
  it("1 color y 9 colores (con foto, con hex y sin nada) dan un JPG de 1200 × 1500", async () => {
    const foto = await sharp({ create: { width: 1000, height: 1250, channels: 3, background: "#224488" } }).jpeg().toBuffer();
    await valido(await dibujarColores({ titulo: "Remera", colores: [{ nombre: "Negro", foto }] }));
    const nueve = [{ nombre: "Negro", foto }, { nombre: "Blanco hueso", hex: "#f1ede2" }, { nombre: "Melang" }, { nombre: "Rojo", hex: "no-es-un-hex" }, { nombre: "Foto rota", foto: Buffer.from("x") },
      ...["Azul", "Verde militar", "Algodón crudo", "Beish"].map((nombre) => ({ nombre }))];
    await valido(await dibujarColores({ titulo: "Buzo algodón", colores: nueve }));
  });
});
