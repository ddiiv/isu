/* eslint-disable @typescript-eslint/no-explicit-any -- los datos estructurados son JSON sin tipo */
import { describe, expect, it } from "vitest";
import {
  RedireccionEntrada, descripcionAutomatica, descripcionConEvento, tituloConEvento, descripcionCategoria, descripcionCategoriaPrincipal, descripcionInicio, descripcionProducto, tituloProducto, calificadorProducto, categoriaGoogle, detalleWhatsapp, feedXml, guiaEnTexto, horarioSchema, itemWhatsapp, itemsFeed, itemsFeedMayorista, jsonLdProducto, publicoDe, rutaPropia, rutaVieja, tipoDesdePortal, variantesWhatsapp,
  type ContextoSeo, type ProductoDetalle, type ProductoTarjeta,
} from "./index.js";

const ctx: ContextoSeo = {
  sitio: "https://www.isuwaya.com", marca: "Isuwaya", foto: (f, w) => `https://fotos.isuwaya.com/${f.clave}-${w}.webp`,
  costoEnvio: 790_000, envioGratisDesde: 5_000_000, cuotas: 3, descuentoTransferencia: 20, diasDevolucion: 30,
};
const foto = (clave: string) => ({ clave, ancho: 1200, alto: 1500, alt: null });
const producto = (cambios: Partial<ProductoDetalle> = {}): ProductoDetalle => ({
  id: 1, slug: "abel-pantalon-hombre", nombre: "Abel Pantalón Hombre", descripcion: null, seoTitulo: null, seoDescripcion: null, sku: "ISUABEPAN",
  migas: [{ nombre: "Hombre", ruta: "/hombre" }, { nombre: "Pantalones", ruta: "/hombre/pantalones" }],
  colores: [
    { clave: "negro", nombre: "Negro", hex: "#000", fotos: [foto("p/1/negro1"), foto("p/1/negro2")] },
    { clave: "azul", nombre: "Azul", hex: "#00f", fotos: [foto("p/1/azul1")] },
  ],
  exhibicion: [{ ...foto("p/1/principal"), color: "negro" }],
  variantes: [
    { sku: "ISUABEPANNEGS", color: "negro", talle: "S", precio: 4_000_000, precioLista: null, stock: 5 },
    { sku: "ISUABEPANNEGM", color: "negro", talle: "M", precio: 4_000_000, precioLista: null, stock: 1 },
    { sku: "ISUABEPANAZUS", color: "azul", talle: "S", precio: 3_200_000, precioLista: 4_000_000, stock: 0 },
  ],
  precio: 3_200_000, precioHasta: 4_000_000, precioLista: null, descuento: null, agotado: false, guiaTalles: null, actualizadoEn: "2026-10-01T00:00:00Z",
  ...cambios,
});

describe("video del producto en los datos estructurados", () => {
  const clave = "v/0123456789ab/0123456789abcdef.mp4";
  const conVideo = { ...ctx, video: (c: string) => `https://fotos.isuwaya.com/${c}` };
  it("va como VideoObject con miniatura, archivo y fecha", () => {
    const d = jsonLdProducto(producto({ video: clave }), conVideo, "Una descripción", []) as any;
    expect(d.video).toEqual({
      "@type": "VideoObject", name: "Abel Pantalón Hombre", description: "Una descripción",
      thumbnailUrl: d.image[0], contentUrl: `https://fotos.isuwaya.com/${clave}`, uploadDate: "2026-10-01T00:00:00Z",
    });
  });
  it("sin video, o sin la dirección del video, no sale", () => {
    expect((jsonLdProducto(producto(), conVideo, "x", []) as any).video).toBeUndefined();
    expect((jsonLdProducto(producto({ video: clave }), ctx, "x", []) as any).video).toBeUndefined();
  });
});

describe("direcciones de las redirecciones", () => {
  it("guarda la dirección vieja normalizada", () => {
    expect(rutaVieja("https://www.isuwaya.com/Abel-Pantalon-Hombre/?ref=x#top")).toBe("/abel-pantalon-hombre");
    expect(rutaVieja("/minorista//hombre/remeras/")).toBe("/minorista/hombre/remeras");
    expect(rutaVieja("contact")).toBe("/contact");
  });
  it("no redirige la raíz ni rutas internas", () => {
    expect(rutaVieja("/")).toBeNull();
    expect(rutaVieja("https://www.isuwaya.com/")).toBeNull();
    expect(rutaVieja("/api/salud")).toBeNull();
    expect(rutaVieja("/_next/static/x.js")).toBeNull();
    expect(rutaVieja("/con espacio")).toBe("/con%20espacio");
  });
  it("el destino es siempre una página de esta tienda", () => {
    expect(rutaPropia("/hombre/remeras")).toBe("/hombre/remeras");
    expect(rutaPropia("/buscar?q=lino")).toBe("/buscar?q=lino");
    expect(rutaPropia("https://www.isuwaya.com/locales?x=1")).toBe("/locales?x=1");
    for (const malo of ["//evil.com", "/\\evil.com", "https://evil.com//x", "javascript:alert(1)", "hombre", "/a b", "", "/\tx"]) {
      expect(rutaPropia(malo), malo).toBeNull();
    }
  });
  it("valida la entrada del backoffice", () => {
    expect(RedireccionEntrada.parse({ desde: "https://www.isuwaya.com/Akil-Short", hacia: "/hombre", sku: "isuakisho" })).toEqual({ desde: "/akil-short", hacia: "/hombre", sku: "ISUAKISHO" });
    expect(RedireccionEntrada.safeParse({ desde: "/", hacia: "/hombre" }).success).toBe(false);
    expect(RedireccionEntrada.safeParse({ desde: "/x", hacia: "https://evil.com/" }).success).toBe(true); // se queda con la ruta: "/"
    expect(RedireccionEntrada.parse({ desde: "/x", hacia: "https://evil.com/robar" }).hacia).toBe("/robar");
    expect(RedireccionEntrada.safeParse({ desde: "/hombre", hacia: "/hombre" }).success).toBe(false);
    expect(RedireccionEntrada.safeParse({ desde: "/x", hacia: "//evil.com" }).success).toBe(false);
  });
});

describe("datos estructurados del producto", () => {
  it("arma un ProductGroup con una variante por talle y color", () => {
    const d = jsonLdProducto(producto(), ctx, "desc") as Record<string, any>;
    expect(d["@type"]).toBe("ProductGroup");
    expect(d.productGroupID).toBe("ISUABEPAN");
    expect(d.variesBy).toEqual(["https://schema.org/color", "https://schema.org/size"]);
    expect(d.hasVariant).toHaveLength(3);
    const azul = d.hasVariant.find((v: any) => v.sku === "ISUABEPANAZUS");
    expect(azul).toMatchObject({ color: "Azul", size: "S", name: "Abel Pantalón Hombre · Azul · talle S" });
    expect(azul.image[0]).toBe("https://fotos.isuwaya.com/p/1/azul1-1200.webp");
    expect(azul.offers).toMatchObject({ price: "32000.00", priceCurrency: "ARS", availability: "https://schema.org/OutOfStock", url: "https://www.isuwaya.com/producto/abel-pantalon-hombre?color=azul" });
    expect(azul.offers.priceSpecification).toMatchObject({ priceType: "https://schema.org/StrikethroughPrice", price: "40000.00" });
    const m = d.hasVariant.find((v: any) => v.sku === "ISUABEPANNEGM");
    expect(m.offers.availability).toBe("https://schema.org/LimitedAvailability");
    expect(m.offers.shippingDetails.shippingRate.value).toBe("7900.00");
    expect(m.offers.hasMerchantReturnPolicy).toMatchObject({ merchantReturnDays: 30, applicableCountry: "AR" });
    expect(d.audience.suggestedGender).toBe("male");
    expect(d.image[0]).toContain("principal");
  });
  it("si la prenda sola llega al envío gratis, publica el envío en $0", () => {
    const d = jsonLdProducto(producto({ variantes: [{ sku: "A", color: "negro", talle: "S", precio: 6_000_000, precioLista: null, stock: 3 }, { sku: "B", color: "negro", talle: "M", precio: 6_000_000, precioLista: null, stock: 3 }] }), ctx, "d") as Record<string, any>;
    expect(d.hasVariant[0].offers.shippingDetails.shippingRate.value).toBe("0.00");
  });
  it("una sola variante va como Product simple", () => {
    const d = jsonLdProducto(producto({ variantes: [{ sku: "ISUX", color: null, talle: "Único", precio: 1_000_000, precioLista: null, stock: 4 }], colores: [] }), ctx, "d") as Record<string, any>;
    expect(d["@type"]).toBe("Product");
    expect(d.sku).toBe("ISUX");
    expect(d.offers.price).toBe("10000.00");
  });
  it("el público sale de la categoría", () => {
    expect(publicoDe(["/mujer/remeras-y-tops"])).toEqual({ genero: "female", edad: "adult" });
    expect(publicoDe(["/ninos/remeras"])).toEqual({ genero: "unisex", edad: "kids" });
    expect(publicoDe(["/hombre", "/mujer"])).toEqual({ genero: "unisex", edad: "adult" });
  });
});

describe("descripciones automáticas", () => {
  it("producto: colores, talles con stock y precio, sin cortar a mitad de frase", () => {
    const d = descripcionProducto(producto(), ctx);
    expect(d).toContain("en Negro y Azul");
    expect(d).toContain("talles S al M");
    expect(d).toContain("Desde $");
    expect(d.length).toBeLessThanOrEqual(158);
    expect(d.endsWith(".")).toBe(true);
    const muchos = producto({ nombre: "Pantalón cargo de gabardina elastizada con puño", colores: ["Negro", "Verde militar", "Beige arena", "Gris topo", "Azul marino", "Bordó"].map((n, i) => ({ clave: `c${i}`, nombre: n, hex: null, fotos: [] })) });
    const dm = descripcionProducto(muchos, ctx);
    expect(dm.length).toBeLessThanOrEqual(158);
    expect(dm).toContain("y más colores");
    expect(dm.endsWith(".")).toBe(true);
  });
  it("usa la del backoffice o la descripción larga si hay", () => {
    expect(descripcionProducto(producto({ seoDescripcion: "La mía" }), ctx)).toBe("La mía");
    const larga = "Pantalón de gabardina elastizada con bolsillos cargo, cintura con elástico y cordón. Ideal para todos los días.";
    expect(descripcionProducto(producto({ descripcion: larga }), ctx)).toMatch(/^Pantalón de gabardina/);
  });
  it("categoría: cantidad, precio desde y talles", () => {
    const t = (precio: number, talles: string[]) => ({ precio, talles }) as unknown as ProductoTarjeta;
    const d = descripcionCategoria("Remeras de hombre", [t(1_800_000, ["S", "M"]), t(2_500_000, ["XL"])], ctx);
    expect(d.replace(/\s/g, " ")).toBe("2 modelos de remeras de hombre de Isuwaya desde $ 18.000, talles S al XL. 20% OFF con transferencia, 3 cuotas sin interés, envíos a todo el país.");
  });
});

describe("cómo se ve la marca en Google (etapa 13)", () => {
  it("inicio: qué es, para quién y las condiciones, en lo que entra", () => {
    const d = descripcionInicio(["Mujer", "Hombre", "Niños"], ctx);
    expect(d).toBe("Isuwaya — Tienda online de ropa que fabricamos con talles reales, para mujer, hombre y niños — Envíos a todo el país y 20% OFF con transferencia.");
    expect(d.length).toBeLessThanOrEqual(158);
    // Sin descuento ni cuotas, quedan los envíos.
    expect(descripcionInicio(["Mujer"], { ...ctx, descuentoTransferencia: 0, cuotas: 1 })).toBe("Isuwaya — Tienda online de ropa urbana y casual. La fabricamos con talles reales para mujer — Envíos a todo el país.");
  });
  it("categoría de arriba: «Explorá toda la ropa de…» con sus subcategorías", () => {
    const d = descripcionCategoriaPrincipal("Mujer", ["Remeras y tops", "Pantalones y calzas", "Buzos y camperas"], ctx);
    expect(d).toBe("Explorá toda la ropa de mujer Isuwaya: remeras y tops, pantalones y calzas, buzos y camperas. Talles reales, 20% OFF con transferencia, 3 cuotas sin interés.");
    expect(d.length).toBeLessThanOrEqual(158);
    // Muchas subcategorías: las que entran, «y más».
    const muchas = descripcionCategoriaPrincipal("Hombre", ["Remeras", "Chombas", "Camisas", "Buzos", "Camperas", "Joggers", "Jeans", "Bermudas"], ctx);
    expect(muchas).toMatch(/^Explorá toda la ropa de hombre Isuwaya: remeras, chombas, .+ y más\. Talles reales/);
    expect(muchas.length).toBeLessThanOrEqual(158);
    expect(descripcionCategoriaPrincipal("Niños", [], ctx)).toBe("Explorá toda la ropa de niños Isuwaya. Talles reales, 20% OFF con transferencia, 3 cuotas sin interés, envíos a todo el país.");
  });
});

describe("horario de los locales", () => {
  it("entiende las formas habituales", () => {
    expect(horarioSchema("Lunes a viernes de 8 a 14 h")).toEqual([{ "@type": "OpeningHoursSpecification", dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], opens: "08:00", closes: "14:00" }]);
    expect(horarioSchema("Lunes a viernes de 9 a 18 h y sábados de 10:30 a 14 h").map((h) => [h.dayOfWeek.length, h.opens, h.closes])).toEqual([[5, "09:00", "18:00"], [1, "10:30", "14:00"]]);
  });
  it("lo que no entiende no lo inventa", () => {
    expect(horarioSchema("Lunes, miércoles y viernes de 9 a 13")).toEqual([]);
    expect(horarioSchema("Consultar por WhatsApp")).toEqual([]);
    expect(horarioSchema("Lunes a viernes de 18 a 9")).toEqual([]);
  });
});

describe("feed de Google Shopping", () => {
  it("una fila por variante, con oferta, foto del color y envío", () => {
    const items = itemsFeed(producto(), ctx, "Descripción <con> & cosas");
    expect(items).toHaveLength(3);
    const azul = items.find((i) => i.id === "ISUABEPANAZUS")!;
    expect(azul).toMatchObject({ item_group_id: "ISUABEPAN", color: "Azul", size: "S", price: "40000.00 ARS", sale_price: "32000.00 ARS", availability: "out_of_stock", gender: "male", age_group: "adult", shipping_price: "7900.00 ARS" });
    expect(azul.image_link).toBe("https://fotos.isuwaya.com/p/1/azul1-1200.webp");
    expect(azul.link).toBe("https://www.isuwaya.com/producto/abel-pantalon-hombre?color=azul");
    const xml = feedXml(items, ctx);
    expect(xml).toContain('xmlns:g="http://base.google.com/ns/1.0"');
    expect(xml).toContain("Descripción &lt;con&gt; &amp; cosas");
    expect(xml.match(/<item>/g)).toHaveLength(3);
  });
  it("categoría de Google por nombre; lo dudoso queda en 1604", () => {
    const c = categoriaGoogle;
    expect([c("Queen Short Sastrero Dama"), c("Scout Bermuda"), c("Abel Pantalón"), c("Visa Remera baby tee rayada")]).toEqual(["207", "207", "204", "212"]);
    expect([c("Loix Campera Mujer"), c("Chaleco Puffer"), c("Monaco Buzo con capucha"), c("Stop Cinturón")]).toEqual(["5598", "1831", "1604", "1604"]);
  });
  it("talle en mayúsculas, público por nombre y sin color sólo si Google lo exige", () => {
    const p = producto({ nombre: "Kids Remera Niña", migas: [{ nombre: "Niños", ruta: "/ninos" }], variantes: [
      { sku: "A", color: "negro", talle: "3Xl", precio: 1, precioLista: null, stock: 1 }, { sku: "B", color: "negro", talle: "10", precio: 1, precioLista: null, stock: 1 },
      { sku: "C", color: "negro", talle: "Único", precio: 1, precioLista: null, stock: 1 }, { sku: "D", color: null, talle: "S", precio: 1, precioLista: null, stock: 1 },
    ] });
    const items = itemsFeed(p, ctx, "d", { exigirColor: true });
    expect(items.map((i) => i.size)).toEqual(["3XL", "10", "Único"]);
    expect(items[0]).toMatchObject({ gender: "female", age_group: "kids", google_product_category: "212" });
    expect(itemsFeed(p, ctx, "d")).toHaveLength(4);
    expect(itemsFeed(producto({ nombre: "Abel Pantalón Unisex" }), ctx, "d")[0]!.gender).toBe("unisex");
  });
  it("sin fotos no se publica (Merchant Center la rechaza)", () => {
    expect(itemsFeed(producto({ exhibicion: [], colores: [{ clave: "negro", nombre: "Negro", hex: null, fotos: [] }] }), ctx, "d")).toEqual([]);
  });
  it("para Meta, la disponibilidad lleva espacio; Google sigue igual", () => {
    const items = itemsFeed(producto(), ctx, "d");
    expect(feedXml(items, ctx)).toContain("<g:availability>out_of_stock</g:availability>");
    const meta = feedXml(items, ctx, { disponibilidadConEspacio: true });
    expect(meta).toContain("<g:availability>out of stock</g:availability>");
    expect(meta).toContain("<g:availability>in stock</g:availability>");
    expect(meta).not.toMatch(/availability>\w+_\w+/);
  });
  it("mayorista: sólo las variantes con precio > 0 del portal, sin oferta ni envío, con fotos .jpg", () => {
    const items = itemsFeed(producto(), ctx, "d");
    const [a, b] = items;
    const precios = new Map([[a!.id.toUpperCase(), 12345.5], [b!.id.toUpperCase(), 0]]);
    const out = itemsFeedMayorista(items, precios, "https://mayorista.example/");
    expect(out.map((i) => i.id)).toEqual([a!.id]);
    expect(out[0]).toMatchObject({ price: "12345.50 ARS", sale_price: null, shipping_price: null, link: "https://mayorista.example/" });
    // Con CDN las fotos no son de /fotos/: quedan como están.
    expect(out[0]!.image_link).toBe(a!.image_link);
    // El SKU de la tienda cruza aunque venga con minúsculas o espacios (en Stocker hay "ISUFluSHO…").
    expect(itemsFeedMayorista([{ ...a!, id: ` ${a!.id.toLowerCase()} ` }], precios, "https://m/")).toHaveLength(1);
    const api = itemsFeedMayorista([{ ...a!, image_link: "https://api.test/fotos/p/1/azul1-1200.webp", additional_image_link: ["https://api.test/fotos/p/1/azul2-1200.webp?v=1", "https://cdn.test/p/1/x-1200.webp"] }], precios, "https://m/");
    expect(api[0]).toMatchObject({ image_link: "https://api.test/fotos/p/1/azul1-1200.jpg", additional_image_link: ["https://api.test/fotos/p/1/azul2-1200.webp?v=1", "https://cdn.test/p/1/x-1200.webp"] });
  });
  it("WhatsApp: cada color con sus fotos; sin propias, las generales; nunca las de otro color", () => {
    const conGeneral = producto({
      colores: [
        { clave: "negro", nombre: "Negro", hex: "#000", fotos: [foto("p/1/negro1")] },
        { clave: "azul", nombre: "Azul", hex: "#00f", fotos: [] },
      ],
      exhibicion: [{ ...foto("p/1/principal"), color: "negro" }, { ...foto("p/1/general"), color: null }],
    });
    const fotos = (items: ReturnType<typeof itemsFeed>, color: string) => {
      const i = items.find((x) => x.color === color)!;
      return [i.image_link, ...i.additional_image_link].map((u) => u.split("/").pop());
    };
    const wa = itemsFeed(conGeneral, ctx, "d", { soloFotosDelColor: true });
    expect(fotos(wa, "Negro")).toEqual(["principal-1200.webp", "negro1-1200.webp", "general-1200.webp"]);
    expect(fotos(wa, "Azul")).toEqual(["general-1200.webp"]);
    // Google sigue mostrando las generales también en el color que tiene propias.
    expect(fotos(itemsFeed(conGeneral, ctx, "d"), "Negro")).toContain("general-1200.webp");
    // Sin propias ni generales, sale con la foto de otro color del producto (mejor que sin foto).
    const sinNada = producto({ colores: [{ clave: "negro", nombre: "Negro", hex: "#000", fotos: [foto("p/1/negro1")] }, { clave: "azul", nombre: "Azul", hex: "#00f", fotos: [] }], exhibicion: [] });
    expect(itemsFeed(sinNada, ctx, "d", { soloFotosDelColor: true }).map((i) => i.color)).toEqual(["Negro", "Negro", "Azul"]);
    expect(fotos(itemsFeed(sinNada, ctx, "d", { soloFotosDelColor: true }), "Azul")).toEqual(["negro1-1200.webp"]);
    expect(itemsFeed(sinNada, ctx, "d").map((i) => i.color)).toContain("Azul");
  });
  it("fotos generales: al final, nunca la principal salvo que sea la única; WhatsApp con tope de 10 que conserva colores y guía", () => {
    const g = (clave: string, auto?: "colores" | "guia") => ({ ...foto(clave), color: null, ...(auto && { auto }) });
    const nombres = (i: { image_link: string; additional_image_link: string[] }) => [i.image_link, ...i.additional_image_link].map((u) => u.split("/").pop()!.replace("-1200.webp", ""));
    const base = {
      // Las generales vienen primero a propósito: la regla las manda atrás igual.
      exhibicion: [g("guia", "guia"), g("colores", "colores"), g("manual"), { ...foto("modelo"), color: "negro" }],
      colores: [{ clave: "negro", nombre: "Negro", hex: "#000", fotos: [foto("n1")] }],
    };
    for (const opciones of [{}, { soloFotosDelColor: true }]) {
      expect(nombres(itemsFeed(producto(base), ctx, "d", opciones)[0]!)).toEqual(["modelo", "n1", "manual", "colores", "guia"]);
    }
    const unica = producto({ exhibicion: [g("colores", "colores"), g("guia", "guia")], colores: [{ clave: "negro", nombre: "Negro", hex: "#000", fotos: [] }] });
    expect(nombres(itemsFeed(unica, ctx, "d", { soloFotosDelColor: true })[0]!)).toEqual(["colores", "guia"]);
    // 12 del color + 2 manuales + las 2 automáticas: se recortan las del color y las manuales.
    const muchas = producto({
      exhibicion: [g("manual1"), g("manual2"), g("colores", "colores"), g("guia", "guia")],
      colores: [{ clave: "negro", nombre: "Negro", hex: "#000", fotos: Array.from({ length: 12 }, (_, i) => foto(`n${i + 1}`)) }],
    });
    const wa = nombres(itemsFeed(muchas, ctx, "d", { soloFotosDelColor: true })[0]!);
    expect(wa).toHaveLength(10);
    expect(wa[0]).toBe("n1");
    expect(wa.slice(-2)).toEqual(["colores", "guia"]);
    expect(wa).not.toContain("manual1");
  });
  it("WhatsApp: variantes con el título del producto, la misma descripción, todas disponibles y una sola principal", () => {
    const precios = new Map([["ISUABEPANNEGS", 10000], ["ISUABEPANNEGM", 10000], ["ISUABEPANAZUS", 10000]]);
    const variantes = itemsFeedMayorista(itemsFeed(producto(), ctx, "Descripción", { soloFotosDelColor: true }), precios, "https://m/");
    const wa = variantesWhatsapp(producto(), ctx, variantes, "Hombre > Pantalones");
    expect(wa.map((v) => v.item_group_id)).toEqual(["ISUABEPAN", "ISUABEPAN", "ISUABEPAN"]);
    expect(new Set(wa.map((v) => v.title))).toEqual(new Set(["Abel Pantalón Hombre"]));
    expect(wa.every((v) => v.availability === "in_stock")).toBe(true);
    // WhatsApp separaba el producto si las descripciones no eran iguales: una sola, con lo que no tiene stock en una línea.
    expect(new Set(wa.map((v) => v.description)).size).toBe(1);
    expect(wa[0]!.description).toMatch(/^Poco stock en: Azul \(S\)\. Consultanos antes de pedir\.\n\nDescripción\n\nColores: Negro, Azul\.\nTalles: S, M\.$/);
    // La principal: con stock y con la foto principal (la azul no tiene stock).
    expect(wa.filter((v) => v.custom_label_0 === "principal").map((v) => v.id)).toEqual(["ISUABEPANNEGS"]);
    expect(feedXml(wa, ctx)).toContain("<g:custom_label_0>principal</g:custom_label_0>");
    // La de Google no la lleva.
    expect(feedXml(itemsFeed(producto(), ctx, "d"), ctx)).not.toContain("custom_label_0");
  });
  it("WhatsApp: los talles más caros van como otro producto que lo aclara, con su propia principal", () => {
    const precios = new Map([["ISUABEPANNEGS", 10000], ["ISUABEPANNEGM", 12000], ["ISUABEPANAZUS", 10000]]);
    const variantes = itemsFeedMayorista(itemsFeed(producto(), ctx, "d", { soloFotosDelColor: true }), precios, "https://m/");
    const wa = variantesWhatsapp(producto(), ctx, variantes, "Hombre > Pantalones");
    const grupo = (id: string) => wa.find((v) => v.id === id)!;
    expect([grupo("ISUABEPANNEGS").item_group_id, grupo("ISUABEPANAZUS").item_group_id, grupo("ISUABEPANNEGM").item_group_id]).toEqual(["ISUABEPAN", "ISUABEPAN", "ISUABEPAN-2"]);
    expect(grupo("ISUABEPANNEGM").title).toBe("Abel Pantalón Hombre · Talles especiales M");
    expect(grupo("ISUABEPANNEGS").title).toBe("Abel Pantalón Hombre");
    // Cada grupo con un solo precio y una principal.
    for (const g of ["ISUABEPAN", "ISUABEPAN-2"]) {
      const del = wa.filter((v) => v.item_group_id === g);
      expect(new Set(del.map((v) => v.price)).size).toBe(1);
      expect(del.filter((v) => v.custom_label_0 === "principal")).toHaveLength(1);
    }
  });
  it("la guía de talles de la tienda en texto, para la descripción", () => {
    const guia = {
      nombre: "Remeras", tipo: "adulto" as const, nota: "Medidas de la prenda.",
      medidas: [{ clave: "pecho", nombre: "Pecho", tipo: "prenda" as const, ayuda: "" }, { clave: "largo", nombre: "Largo", tipo: "prenda" as const, ayuda: "" }],
      filas: [{ talle: "S", valores: [[48, 50], [68, 68]] as [number, number][] }, { talle: "M", valores: [[50, 52], null] }],
    };
    expect(guiaEnTexto(guia)).toBe("Guía de talles (en cm):\nS: Pecho 48–50 · Largo 68\nM: Pecho 50–52\nMedidas de la prenda.");
    expect(guiaEnTexto(null)).toBeNull();
  });
  it("WhatsApp: una variante sin fotos sale con la imagen de la marca en vez de quedar afuera", () => {
    const sinFotos = producto({ colores: [{ clave: "negro", nombre: "Negro", hex: "#000", fotos: [] }, { clave: "azul", nombre: "Azul", hex: "#00f", fotos: [] }], exhibicion: [] });
    expect(itemsFeed(sinFotos, ctx, "d", { soloFotosDelColor: true })).toEqual([]);
    const conRelleno = itemsFeed(sinFotos, ctx, "d", { soloFotosDelColor: true, sinFoto: "https://t/icon.png" });
    expect(conRelleno.map((i) => i.image_link)).toEqual(["https://t/icon.png", "https://t/icon.png", "https://t/icon.png"]);
  });
  it("WhatsApp: un producto que sólo está en el portal sale como un artículo, con colores, talles y el precio más bajo", () => {
    const combinaciones = [{ color: "Negro", talle: "XL", precio: 21000 }, { color: "Negro", talle: "S", precio: 17000 }, { color: "Blanco", talle: "s", precio: 17000 }];
    // El formato de pesos pone un espacio duro después del "$".
    expect(detalleWhatsapp(combinaciones)!.texto).toMatch(/^Colores: Negro, Blanco\.\nTalles: S, XL\.\nPrecio por mayor de \$\s17\.000 a \$\s21\.000 según talle y color\.$/);
    const item = itemWhatsapp({ sku: "ISUSOFREM", titulo: "Soft Remera", descripcion: "", combinaciones, fotos: [], tipo: "Mujer > Remeras y tops", genero: "female", edad: "adult", sinStock: true }, ctx, "https://m/")!;
    expect(item).toMatchObject({ id: "ISUSOFREM", item_group_id: "", price: "17000.00 ARS", availability: "in_stock", image_link: "https://www.isuwaya.com/icon.png", custom_label_0: "principal" });
    expect(item.description).toMatch(/^Poco stock.*\n\nSoft Remera\n\nColores/s);
    expect(itemWhatsapp({ sku: "X", titulo: "X", descripcion: "", combinaciones: [], fotos: [], tipo: "", genero: "unisex", edad: "adult", sinStock: false }, ctx, "https://m/")).toBeNull();
  });
  it("las categorías del portal caen en las de la tienda, que filtran los conjuntos", () => {
    expect(tipoDesdePortal("Mujer", "Top")).toBe("Mujer > Remeras y tops");
    expect(tipoDesdePortal("Mujer", "Musculosa")).toBe("Mujer > Remeras y tops");
    expect(tipoDesdePortal("Hombre", "Remeras")).toBe("Hombre > Remeras");
    expect(tipoDesdePortal("Hombre", "Buzos")).toBe("Hombre > Buzos y camperas");
    expect(tipoDesdePortal("Niños", "Camperas")).toBe("Niños > Camperas");
    expect(tipoDesdePortal("Niños", "Shorts")).toBe("Niños > Shorts y bermudas");
    expect(tipoDesdePortal("Mujer", "Calzas")).toBe("Mujer > Pantalones y calzas");
  });
  it("escapa caracteres de control que romperían el XML", () => {
    const items = itemsFeed(producto({ nombre: "Remera\u0001 «Box»" }), ctx, "d");
    expect(feedXml(items, ctx).includes("\u0001")).toBe(false);
  });
});

describe("reseñas y descripción (etapa 8)", () => {
  it("con reseñas publicadas, las estrellas van en los datos para Google", () => {
    const p = producto({ resenas: { promedio: 4.5, cantidad: 2 }, composicion: "100% algodón" } as never);
    const d = jsonLdProducto(p, ctx, "desc", [
      { id: 1, nombre: "Ana G.", estrellas: 5, texto: "Hermosa", calce: "justo", talle: "M", color: null, fecha: "2026-10-01T12:00:00.000Z", respuesta: null },
    ]) as Record<string, any>;
    expect(d.aggregateRating).toEqual({ "@type": "AggregateRating", ratingValue: 4.5, reviewCount: 2, bestRating: 5, worstRating: 1 });
    expect(d.review[0]).toMatchObject({ author: { name: "Ana G." }, reviewRating: { ratingValue: 5 }, datePublished: "2026-10-01", reviewBody: "Hermosa" });
    expect(d.material).toBe("100% algodón");
    // Sin reseñas, nada (Google castiga estrellas inventadas).
    expect((jsonLdProducto(producto(), ctx, "d") as Record<string, any>).aggregateRating).toBeUndefined();
  });
  it("la descripción automática dice sólo lo que se sabe", () => {
    const t = descripcionAutomatica(producto({ composicion: "100% Algodón jersey" } as never), "Isuwaya");
    expect(t).toContain(", 100% Algodón jersey.");
    expect(t).toMatch(/Disponible en /);
    expect(t).toMatch(/Isuwaya/);
  });
});

describe("título de la ficha sin seoTitulo", () => {
  const migas = (...n: string[]) => n.map((nombre) => ({ nombre, ruta: `/${nombre.toLowerCase()}` }));
  it("el del backoffice manda; si el nombre ya dice género, no se agrega nada", () => {
    expect(tituloProducto(producto({ seoTitulo: "Mi título" }))).toBe("Mi título");
    expect(tituloProducto(producto())).toBe("Abel Pantalón Hombre");
  });
  it("agrega el género, y el tipo si el nombre no lo dice", () => {
    expect(tituloProducto(producto({ nombre: "Visa Remera baby tee", migas: migas("Mujer") }))).toBe("Visa Remera baby tee de mujer");
    expect(tituloProducto(producto({ nombre: "Moron Short", migas: migas("Hombre", "Shorts y bermudas") }))).toBe("Moron Short de hombre");
    expect(tituloProducto(producto({ nombre: "Mary", migas: migas("Mujer", "Pantalones y calzas") }))).toBe("Mary: pantalones y calzas de mujer");
  });
  it("sin categoría o si no entra, queda el nombre", () => {
    expect(calificadorProducto(producto({ nombre: "Mary", migas: [] }))).toBe("");
    expect(tituloProducto(producto({ nombre: "Montreal Pantalón deportivo frizado termosellado", migas: migas("Mujer") }))).toBe("Montreal Pantalón deportivo frizado termosellado");
  });
  it("la composición, si está cargada, entra en la descripción", () => {
    expect(descripcionProducto(producto({ composicion: "100% Algodón" } as never), ctx)).toContain(", 100% Algodón, de Isuwaya");
  });
  it("el título del feed lleva el género", () => {
    const f = itemsFeed(producto({ nombre: "Moron Short", migas: migas("Hombre", "Shorts y bermudas") }), ctx, "d");
    expect(f[0]!.title).toMatch(/^Moron Short de hombre - /);
  });
});

describe("palabras clave de un evento de temporada (Navidad…)", () => {
  const navidad = { ...ctx, evento: { nombre: "Navidad" } };
  it("sin evento no cambia nada", () => {
    expect(tituloConEvento("Packs", ctx)).toBe("Packs");
    expect(descripcionConEvento("Hola.", ctx)).toBe("Hola.");
    expect(descripcionInicio(["Mujer"], ctx)).not.toMatch(/Navidad/);
  });
  it("el título suma « · Navidad» sólo si entra en lo que muestra Google", () => {
    expect(tituloConEvento("Nuevos ingresos", navidad)).toBe("Nuevos ingresos · Navidad");
    const largo = "Ropa de mujer: remeras, tops y pantalones";
    expect(tituloConEvento(largo, navidad)).toBe(largo);
  });
  it("las descripciones de inicio y categorías dicen «ofertas y regalos de Navidad», sin pasar de 158 caracteres", () => {
    for (const d of [
      descripcionInicio(["Mujer", "Hombre", "Niños"], navidad),
      descripcionCategoriaPrincipal("Mujer", ["Remeras y tops", "Pantalones y calzas", "Buzos y camperas"], navidad),
      descripcionCategoria("Remeras de hombre", [], navidad),
    ]) {
      expect(d).toMatch(/ofertas y regalos de Navidad/);
      expect(d.length).toBeLessThanOrEqual(158);
    }
  });
  it("la descripción de una prenda no habla del evento (no se sabe si esa prenda está en oferta)", () => {
    const p = { nombre: "Remera", precio: 1_000_000, precioHasta: 1_000_000, colores: [], variantes: [], composicion: null, descripcion: null, seoDescripcion: null } as unknown as ProductoDetalle;
    expect(descripcionProducto(p, navidad)).not.toMatch(/Navidad/);
  });
  it("una descripción ya armada suma la frase del evento si entra, y si no la deja como está", () => {
    expect(descripcionConEvento("Lo último que llegó a Isuwaya.", navidad)).toBe("Lo último que llegó a Isuwaya. Ofertas y regalos de Navidad.");
    const larga = "x".repeat(150);
    expect(descripcionConEvento(larga, navidad)).toBe(larga);
  });
});
