import Anthropic from "@anthropic-ai/sdk";

/* Descripción on-page y metadatos SEO con Claude (visión sobre las fotos). Nunca inventa telas. */
export const MODELO = process.env.SEO_MODELO?.trim() || "claude-sonnet-5-5";

export const clienteIa = (apiKey: string) => new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });

export interface ProductoSeo {
  id: number; nombre: string; composicion: string | null; stocker_genero: string | null; stocker_categoria: string | null;
}
export interface TextosSeo { descripcion: string; seoTitulo: string; seoDescripcion: string }

/** Productos a los que les falta descripción o algún campo SEO. */
export const FALTANTES_SQL = `(descripcion IS NULL OR btrim(descripcion) = '' OR seo_titulo IS NULL OR btrim(seo_titulo) = '' OR seo_descripcion IS NULL OR btrim(seo_descripcion) = '')`;
export const COLUMNAS_SEO = "id, nombre, composicion, stocker_genero, stocker_categoria";

const SYSTEM = `Sos redactor SEO de una tienda de ropa argentina (marca "isu"). Escribís en castellano rioplatense, con tono cercano y vendedor pero sobrio, sin exagerar.

Reglas duras:
- PROHIBIDO inventar materiales o telas. Solo podés nombrar la tela si viene dada en el dato "Tela/composición". Si no viene, NO menciones material ni composición: describí por lo visible en la foto (corte, calce, estilo, ocasión, detalles) sin afirmar de qué está hecho.
- No inventes medidas, talles ni afirmaciones falsas. No prometas stock.
- Devolvé EXCLUSIVAMENTE un JSON válido (sin markdown, sin \`\`\`) con exactamente estas claves:
  - "descripcion": 2 a 4 oraciones (aprox. 220 a 400 caracteres), descripción atractiva para la página del producto.
  - "seoTitulo": título para Google, MÁXIMO 70 caracteres. Incluí el nombre del producto y el género o la categoría cuando entren, y la marca "isu" si entra. Sin comillas.
  - "seoDescripcion": meta descripción para Google, MÁXIMO 160 caracteres, con un gancho claro y el género si aplica.
- Respetá SIEMPRE los máximos de caracteres (70 y 160). Si no entra, acortá.`;

/** Corta en el último espacio antes del límite, sin cortar palabra ni agregar "…". */
export function recortar(texto: string, max: number): string {
  const t = texto.trim();
  if (t.length <= max) return t;
  const corte = t.slice(0, max + 1).lastIndexOf(" ");
  return t.slice(0, corte > 0 ? corte : max).replace(/[\s,;:.\-–]+$/, "");
}

export function ficha(p: ProductoSeo, hayFoto: boolean): string {
  return [
    `Nombre: ${p.nombre}`,
    `Género: ${p.stocker_genero?.trim() || "no especificado"}`,
    `Categoría: ${p.stocker_categoria?.trim() || "no especificada"}`,
    `Tela/composición: ${p.composicion?.trim() || "no especificada — NO inventar material"}`,
    hayFoto ? "Se adjuntan fotos del producto." : "No hay fotos: generá solo con los datos de texto.",
    "",
    'Devolvé solo el JSON con "descripcion", "seoTitulo" y "seoDescripcion".',
  ].filter((l) => l !== null).join("\n");
}

export function parsear(texto: string): TextosSeo {
  const i = texto.indexOf("{");
  const f = texto.lastIndexOf("}");
  if (i < 0 || f < i) throw new Error("la respuesta no trae JSON");
  let j: Record<string, unknown>;
  try { j = JSON.parse(texto.slice(i, f + 1)) as Record<string, unknown>; } catch { throw new Error("JSON inválido en la respuesta"); }
  const campo = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? recortar(v, max) : "");
  return { descripcion: campo(j.descripcion, 500), seoTitulo: campo(j.seoTitulo, 70), seoDescripcion: campo(j.seoDescripcion, 160) };
}

/** Las fotos llegan como bytes (webp) leídos del almacén: la URL pública no sirve (CDN/R2, tamaños con sufijo). */
export async function generarUno(client: Anthropic, producto: ProductoSeo, fotos: Array<{ datos: Buffer }>): Promise<TextosSeo> {
  const armar = (conFotos: boolean): Anthropic.ContentBlockParam[] => [
    { type: "text", text: ficha(producto, conFotos && fotos.length > 0) },
    ...(conFotos ? fotos.map((f): Anthropic.ImageBlockParam => ({ type: "image", source: { type: "base64", media_type: "image/webp", data: f.datos.toString("base64") } })) : []),
  ];
  const llamar = (content: Anthropic.ContentBlockParam[]) => client.messages.create({ model: MODELO, max_tokens: 700, system: SYSTEM, messages: [{ role: "user", content }] });
  let r: Anthropic.Message;
  try { r = await llamar(armar(true)); } catch (e) {
    // Una foto rota (400) no tiene que tumbar el producto: una vez más, solo con el texto. 429/529 ya los reintenta el SDK.
    if (fotos.length === 0 || (e as { status?: number })?.status !== 400) throw e;
    r = await llamar(armar(false));
  }
  return parsear(r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""));
}
