import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp, { type OverlayOptions } from "sharp";

/*
 * Las dos imágenes que la tienda dibuja sola de cada producto (1200 × 1500, JPG): la guía de talles y la tarjeta de
 * colores. Texto con la opción `text.fontfile` de sharp y fuentes del repo (packages/almacen/fuentes): no depende de
 * las fuentes del contenedor. Funciones puras: datos adentro, JPG afuera.
 *
 * Ojo con pango: fontfile registra UNA fuente por llamada y la familia hay que nombrarla exacta; woff2 no sirve (por eso
 * son .ttf); & < > se escapan en el markup; y sharp recorta el alto del texto al tinte, así que para alinear en vertical
 * se usa la altura de una cadena de referencia con ascendentes y descendentes.
 */
const FUENTES = fileURLToPath(new URL("../fuentes/", import.meta.url));
const W = 1200, H = 1500, M = 60;
const C = { fondo: "#ffffff", tinta: "#111111", suave: "#6b6b6b", linea: "#d9d9d9", zebra: "#f4f4f2", gris: "#cfcfcf" };

const FUENTE = {
  titulo: ["Outfit-Bold.ttf", "Outfit Bold"],
  texto: ["InstrumentSans-Regular.ttf", "Instrument Sans"],
  negrita: ["InstrumentSans-Bold.ttf", "Instrument Sans Bold"],
} as const;
type Tipo = keyof typeof FUENTE;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function dibujar(t: string, tipo: Tipo, tam: number, color: string) {
  const [archivo, familia] = FUENTE[tipo];
  const buf = await sharp({ text: { text: `<span foreground="${color}">${esc(t)}</span>`, font: `${familia} ${tam}`, fontfile: path.join(FUENTES, archivo), rgba: true } }).png().toBuffer();
  const m = await sharp(buf).metadata();
  return { buf, w: m.width, h: m.height };
}
const alturas = new Map<string, number>();
async function alturaRef(tipo: Tipo, tam: number) {
  const k = `${tipo}${tam}`;
  if (!alturas.has(k)) alturas.set(k, (await dibujar("Ágjq", tipo, tam, "#000000")).h);
  return alturas.get(k)!;
}
/** El mayor tamaño (≤ `tam`) con el que TODOS los textos entran en `ancho`: la misma letra en toda la tabla. */
async function ajuste(textos: string[], tipo: Tipo, tam: number, ancho: number) {
  for (let s = tam; s > 10; s -= 2) {
    let entra = true;
    for (const t of textos) if ((await dibujar(t, tipo, s, "#000000")).w > ancho) { entra = false; break; }
    if (entra) return s;
  }
  return 10;
}
/** Un texto solo (título): se achica hasta entrar. */
async function texto(t: string, tipo: Tipo, tam: number, color: string, ancho: number) {
  let s = tam;
  for (; s > 10; s -= 2) if ((await dibujar(t, tipo, s, color)).w <= ancho) break;
  return dibujar(t, tipo, s, color);
}
type Capa = OverlayOptions;
async function centrado(capas: Capa[], t: string, tipo: Tipo, tam: number, color: string, cx: number, cy: number) {
  const r = await dibujar(t, tipo, tam, color);
  capas.push({ input: r.buf, left: Math.round(cx - r.w / 2), top: Math.round(cy - (await alturaRef(tipo, tam)) / 2) });
}
const lienzo = () => sharp({ create: { width: W, height: H, channels: 3, background: C.fondo } });
const jpg = (capas: Capa[]) => lienzo().composite(capas).jpeg({ quality: 88 }).toBuffer();

/** Título y subtítulo; devuelve dónde empieza el contenido. */
async function encabezado(capas: Capa[], titulo: string, sub: string) {
  const t = await texto(titulo, "titulo", 64, C.tinta, W - 2 * M);
  const s = await texto(sub, "texto", 34, C.suave, W - 2 * M);
  capas.push({ input: t.buf, left: M, top: M }, { input: s.buf, left: M, top: M + t.h + 12 });
  return M + t.h + 12 + s.h + 40;
}

export interface GuiaParaDibujar {
  medidas: Array<{ nombre: string }>;
  filas: Array<{ talle: string; valores: Array<[number, number] | null> }>;
  nota?: string | null;
}
const num = (n: number) => String(n).replace(".", ",");
const valor = (v: [number, number] | null) => (!v ? null : v[0] === v[1] ? num(v[0]) : `${num(v[0])}-${num(v[1])}`);

/** La guía como tabla: talles en columnas, medidas en filas (en cm). Un valor vacío es una raya. */
export async function dibujarGuia({ titulo, guia }: { titulo: string; guia: GuiaParaDibujar }): Promise<Buffer> {
  const capas: Capa[] = [];
  const top0 = await encabezado(capas, titulo, "Guía de talles · medidas en cm");
  const talles = guia.filas.map((f) => f.talle);
  const nc = talles.length, nf = guia.medidas.length;
  const hayNota = !!guia.nota?.trim();
  const libre = H - M - top0 - (hayNota ? 70 : 0);
  // Filas más altas cuando hay pocas medidas (hasta 160 px) y la tabla algo bajada (hasta 120 px) para no dejar todo el blanco abajo.
  const rowH = Math.min(160, Math.floor(libre / (nf + 1)));
  const th = rowH * (nf + 1);
  const top = top0 + Math.min(120, Math.max(0, Math.floor((libre - th) / 2)));
  const labelW = nc > 12 ? 230 : nc > 6 ? 290 : 330;
  const colW = (W - 2 * M - labelW) / nc;
  const tw = W - 2 * M;
  const tamMax = Math.round(Math.min(44, rowH * 0.4));
  // El ancho de cada columna manda: el encabezado ("XXL", "3XL") también tiene que entrar, con aire a los lados.
  const sT = await ajuste(talles, "negrita", tamMax, colW - 24);
  const vistos = guia.filas.flatMap((f) => guia.medidas.map((_, i) => valor(f.valores[i] ?? null)));
  const sV = await ajuste(vistos.filter((v): v is string => v !== null), "texto", tamMax, colW - 16);
  const sL = await ajuste([...guia.medidas.map((m) => m.nombre), "Medida"], "negrita", tamMax, labelW - 30);

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">`;
  svg += `<rect x="${M}" y="${top}" width="${tw}" height="${rowH}" fill="${C.tinta}"/>`;
  for (let r = 1; r <= nf; r++) if (r % 2 === 0) svg += `<rect x="${M}" y="${top + r * rowH}" width="${tw}" height="${rowH}" fill="${C.zebra}"/>`;
  for (let r = 1; r <= nf + 1; r++) svg += `<line x1="${M}" x2="${M + tw}" y1="${top + r * rowH}" y2="${top + r * rowH}" stroke="${C.linea}" stroke-width="2"/>`;
  for (let k = 0; k < nc; k++) { const x = M + labelW + k * colW; svg += `<line x1="${x}" x2="${x}" y1="${top + rowH}" y2="${top + th}" stroke="${C.linea}" stroke-width="2"/>`; }
  svg += `<rect x="${M}" y="${top}" width="${tw}" height="${th}" fill="none" stroke="${C.linea}" stroke-width="2"/>`;
  // El vacío es una raya dibujada (el guion del texto queda más arriba que los números).
  const raya = Math.min(26, colW * 0.3);
  for (let r = 0; r < nf; r++) for (let j = 0; j < nc; j++) {
    if (valor(guia.filas[j]!.valores[r] ?? null) !== null) continue;
    const cx = M + labelW + (j + 0.5) * colW, cy = top + (r + 1.5) * rowH;
    svg += `<line x1="${cx - raya / 2}" x2="${cx + raya / 2}" y1="${cy}" y2="${cy}" stroke="${C.suave}" stroke-width="3" stroke-linecap="round"/>`;
  }
  capas.push({ input: Buffer.from(`${svg}</svg>`), left: 0, top: 0 });

  const hy = top + rowH / 2;
  await centrado(capas, "Medida", "negrita", sL, "#ffffff", M + labelW / 2, hy);
  for (let j = 0; j < nc; j++) await centrado(capas, talles[j]!, "negrita", sT, "#ffffff", M + labelW + (j + 0.5) * colW, hy);
  for (let r = 0; r < nf; r++) {
    const y = top + (r + 1.5) * rowH;
    const l = await dibujar(guia.medidas[r]!.nombre, "negrita", sL, C.tinta);
    capas.push({ input: l.buf, left: M + 20, top: Math.round(y - (await alturaRef("negrita", sL)) / 2) });
    for (let j = 0; j < nc; j++) {
      const v = valor(guia.filas[j]!.valores[r] ?? null);
      if (v !== null) await centrado(capas, v, "texto", sV, C.tinta, M + labelW + (j + 0.5) * colW, y);
    }
  }
  if (hayNota) capas.push({ input: (await texto(guia.nota!.trim(), "texto", 28, C.suave, tw)).buf, left: M, top: top + th + 24 });
  return jpg(capas);
}

export interface ColorParaDibujar { nombre: string; foto?: Buffer | null; hex?: string | null }

/*
 * shortcut: la tela se saca de una zona fija de la foto solo-frente (un cuadrado de 18% del ancho, a la izquierda del
 * centro y algo más abajo: lejos de la tapeta, el cuello y la estampa del pecho). Es heurístico: una prenda con estampa
 * grande o una foto muy recortada puede caer sobre algo que no es tela lisa. Para corregirlo, mirar la foto del color
 * (la solo-frente) o sacar el color de la tela con un promedio en vez de recortar.
 */
async function cuadradito(c: ColorParaDibujar, lado: number) {
  const gris = () => sharp({ create: { width: lado, height: lado, channels: 3, background: /^#[0-9a-f]{6}$/i.test(c.hex ?? "") ? c.hex! : C.gris } });
  let img = gris();
  if (c.foto) {
    try {
      const m = await sharp(c.foto).metadata();
      const l = Math.round(m.width * 0.18);
      const left = Math.max(0, Math.min(m.width - l, Math.round(m.width * 0.4 - l / 2)));
      const top = Math.max(0, Math.min(m.height - l, Math.round(m.height * 0.58 - l / 2)));
      img = sharp(await sharp(c.foto).extract({ left, top, width: l, height: l }).resize(lado, lado).png().toBuffer());
    } catch { /* foto ilegible: queda el hex o el gris */ }
  }
  const mascara = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${lado}" height="${lado}"><rect width="${lado}" height="${lado}" rx="${Math.round(lado * 0.08)}"/></svg>`);
  return img.composite([{ input: mascara, blend: "dest-in" }]).png().toBuffer();
}

/** La tarjeta de colores: un cuadradito redondeado por color con su nombre abajo. */
export async function dibujarColores({ titulo, colores }: { titulo: string; colores: ColorParaDibujar[] }): Promise<Buffer> {
  const capas: Capa[] = [];
  const top0 = await encabezado(capas, titulo, "Colores disponibles");
  const n = colores.length;
  const cols = n <= 2 ? Math.max(n, 1) : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const gap = 40, etiqueta = 70;
  const filas = Math.ceil(n / cols);
  const libre = H - M - top0;
  const lado = Math.min(Math.floor((W - 2 * M - (cols - 1) * gap) / cols), 460, Math.floor(libre / filas) - etiqueta - gap);
  const celda = lado + etiqueta + gap;
  const top = top0 + Math.min(150, Math.max(0, Math.floor((libre - filas * celda) / 2)));
  const tam = await ajuste(colores.map((c) => c.nombre), "texto", 34, lado + gap - 6);
  for (let i = 0; i < n; i++) {
    const col = i % cols, fila = Math.floor(i / cols);
    const enFila = Math.min(cols, n - fila * cols); // la última fila queda centrada
    const x = Math.round(M + (W - 2 * M - (enFila * lado + (enFila - 1) * gap)) / 2 + col * (lado + gap));
    const y = top + fila * celda;
    capas.push({ input: await cuadradito(colores[i]!, lado), left: x, top: y });
    await centrado(capas, colores[i]!.nombre, "texto", tam, C.tinta, x + lado / 2, y + lado + etiqueta / 2);
  }
  return jpg(capas);
}
