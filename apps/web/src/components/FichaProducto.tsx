"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { conDescuento, centavos, descripcionAutomatica, esClaro, fotoPortada, formatearPesos, maxPorcentajePack, normalizarTalle, puestoGeneral, rutaPack, type ConfigPublica, type FotoPublica, type ProductoDetalle } from "@isu/shared/puro";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ResumenEstrellas } from "./Estrellas";
import { BotonGuiaTalles, useRecomendado } from "./GuiaTalles";
import { Foto, SinFoto } from "./Foto";
import { Precio } from "./Precio";
import { EtiquetaRelampago } from "./Relampago";
import { IconoBanco, IconoCamion, IconoLocal, IconoWhatsapp } from "./iconos";
import { evento, item } from "@/lib/ga";
import { useCarrito } from "./carrito/Carrito";
import { SITIO } from "@/lib/sitio";
import { BarraEnvioGratis } from "./BarraEnvioGratis";
import { src, srcVideo } from "@/lib/fotos";

/*
 * Ficha de producto: galería, color (con la foto de la prenda sola), talle,
 * precio y cómo llega. Todo lo que cambia con la elección del cliente vive
 * acá; el resto de la página es estático.
 *
 * Con stock: "Agregar al carrito" y "Comprar ahora" (agrega y va directo
 * al checkout). Sin stock en el color elegido: "Consultar por WhatsApp", con
 * el producto, el color y el talle ya escritos en el mensaje.
 */
/** La portada es la prenda sola de frente; después las de modelo y al final la sola de espalda (sin cambiar el orden dentro de cada grupo). */
const PUESTO = { frente: -1, espalda: 2 } as const;
/** Y después de todo, las generales: las manuales, la tarjeta de colores y la guía de talles. */
const puesto = (f: FotoPublica & { color?: string | null }) => puestoGeneral(f) ? 10 + puestoGeneral(f) : f.solo ? PUESTO[f.solo] : 0;
const soloAlFinal = (fotos: FotoPublica[]) => [...fotos].sort((a, b) => puesto(a) - puesto(b));

export function FichaProducto({ p, config }: { p: ProductoDetalle; config: ConfigPublica }) {
  const hay = (c: string | null) => p.variantes.some((v) => v.color === c && v.stock > 0);
  // Abre en el color de la foto principal (la primera de exhibición), si hay stock; si no, en el primero que tenga.
  const dePrincipal = p.exhibicion.find((f) => f.color !== null)?.color ?? null;
  const primerConStock = (dePrincipal && hay(dePrincipal) ? dePrincipal : null)
    ?? p.colores.find((c) => hay(c.clave))?.clave ?? p.colores[0]?.clave ?? null;
  const [color, setColor] = useState<string | null>(primerConStock);
  const [talle, setTalle] = useState<string | null>(null);
  const carrito = useCarrito();
  const router = useRouter();
  // Si el cliente ya cargó sus medidas (acá o en "Armá tu outfit"), se marca su talle.
  const recomendado = useRecomendado(p.guiaTalles);
  const [avisoTalle, setAvisoTalle] = useState(false);
  // Etapa 14: al elegir otro color, las fotos cambian con un fundido; en el celular, los puntitos dicen qué foto se ve.
  const [cambioColor, setCambioColor] = useState(false);
  const [fotoVista, setFotoVista] = useState(0);
  const galeria = useRef<HTMLUListElement>(null);

  // ?color=… desde la tarjeta de la grilla (la página es estática: se lee al hidratar).
  useEffect(() => {
    const c = new URLSearchParams(window.location.search).get("color");
    if (c && p.colores.some((x) => x.clave === c)) setColor(c);
    evento("view_item", { currency: "ARS", value: p.precio / 100, items: [item(p)] });
  }, [p]);

  const delColor = useMemo(() => p.variantes.filter((v) => v.color === color), [p.variantes, color]);
  const conTalle = delColor.some((v) => v.talle);
  const variante = conTalle ? delColor.find((v) => v.talle === talle) : delColor[0];
  const colorActual = p.colores.find((c) => c.clave === color);

  const fotos = useMemo(() => {
    const delColorElegido = [
      ...p.exhibicion.filter((f) => f.color === color),
      ...(colorActual?.fotos ?? []),
      ...p.exhibicion.filter((f) => f.color === null),
    ];
    // Un color sin ninguna foto: mejor las del producto (la principal primero) que "foto próximamente".
    const lista = delColorElegido.length ? delColorElegido : [...p.exhibicion, ...(p.colores.find((c) => c.fotos.length)?.fotos ?? [])];
    return soloAlFinal(lista);
  }, [p.exhibicion, p.colores, colorActual, color]);

  // El video (si está publicado) va segundo, después de la foto principal.
  const piezas: Array<FotoPublica | { video: string }> = p.video && fotos.length ? [fotos[0]!, { video: p.video }, ...fotos.slice(1)] : fotos;

  const base = delColor.length ? delColor : p.variantes;
  const precio = variante?.precio ?? Math.min(...base.map((v) => v.precio));
  const precioLista = variante ? variante.precioLista : p.descuento ? Math.min(...base.map((v) => v.precioLista ?? v.precio)) : null;
  const hayDelColor = delColor.some((v) => v.stock > 0);
  const listo = !!variante && variante.stock > 0;

  const mensaje = [
    `Hola Isuwaya! Busco esta prenda que figura sin stock: ${p.nombre}`,
    colorActual && colorActual.nombre !== "Único" ? `Color: ${colorActual.nombre}` : null,
    variante?.talle ? `Talle: ${variante.talle}` : null,
    `${SITIO.url}/producto/${p.slug}`,
  ].filter(Boolean).join("\n");
  const whatsapp = `https://wa.me/${config.whatsapp}?text=${encodeURIComponent(mensaje)}`;
  /** Compartir: el menú del celular si existe; si no, WhatsApp. El link lleva UTM para ver cuánto trae. */
  async function compartir() {
    const url = `${SITIO.url}/producto/${p.slug}?utm_source=compartido&utm_medium=whatsapp`;
    const texto = `Mirá esta prenda de Isuwaya: ${p.nombre} ${url}`;
    const nativo = typeof navigator.share === "function";
    evento("share", { method: nativo ? "nativo" : "whatsapp", content_type: "product", item_id: p.slug });
    if (!nativo) { window.open(`https://wa.me/?text=${encodeURIComponent(texto)}`, "_blank", "noopener,noreferrer"); return; }
    try { await navigator.share({ text: texto }); } catch { /* la persona cerró el menú */ }
  }
  /** Agrega la prenda elegida; "Comprar ahora" la agrega y va directo al checkout. */
  function agregar(comprarYa: boolean) {
    if (conTalle && !talle) { setAvisoTalle(true); return; }
    if (!listo || !variante) return;
    const foto = colorActual?.fotos[0] ?? fotoPortada(p) ?? null;
    // Si las que quedan ya están en el carrito (por ejemplo, dentro de un pack), no agrega y lo explica.
    const agregada = carrito.agregar({
      sku: variante.sku, nombre: p.nombre, slug: p.slug,
      color: colorActual && colorActual.nombre !== "Único" ? colorActual.nombre : null,
      talle: variante.talle, precio: variante.precio, foto: foto?.clave ?? null,
    }, 1, { abrir: !comprarYa, stock: variante.stock });
    if (agregada && comprarYa) router.push("/checkout");
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:gap-14">
      {/* Galería: carrusel con scroll en el celular, grilla en la compu. */}
      <section aria-label="Fotos" className="-mx-4 sm:mx-0">
        <ul ref={galeria} className="flex snap-x snap-mandatory gap-2 overflow-x-auto overscroll-x-contain px-4 [scrollbar-width:none] sm:px-0 lg:grid lg:grid-cols-2 lg:gap-3 lg:overflow-visible [&::-webkit-scrollbar]:hidden"
          onScroll={(e) => {
            const el = e.currentTarget;
            const ancho = (el.firstElementChild as HTMLElement | null)?.offsetWidth ?? el.clientWidth;
            setFotoVista(Math.round(el.scrollLeft / Math.max(1, ancho + 8)));
          }}>
          {piezas.length ? piezas.map((f, i) => "video" in f ? (
            <li key={f.video} className="relative aspect-[4/5] w-[85%] shrink-0 snap-center overflow-hidden rounded-[var(--radius-foto)] bg-fondo-suave sm:w-[60%] lg:w-auto">
              <VideoProducto clave={f.video} poster={src(fotos[0]!, 800)} nombre={p.nombre} />
            </li>
          ) : (
            <li key={f.clave} className={`group/foto aspect-[4/5] w-[85%] shrink-0 snap-center overflow-hidden rounded-[var(--radius-foto)] bg-fondo-suave sm:w-[60%] lg:w-auto ${i === 0 ? "lg:col-span-2" : ""} ${cambioColor ? "animate-fundido" : ""}`}>
              <Foto foto={f} alt={`${p.nombre}${colorActual ? ` ${colorActual.nombre}` : ""}`} sizes={i === 0 ? "(min-width:1024px) 55vw, 85vw" : "(min-width:1024px) 28vw, 85vw"} prioridad={i === 0}
                className="transition-transform duration-700 ease-suave group-hover/foto:scale-[1.03]" />
            </li>
          )) : (
            <li className="aspect-[4/5] w-full overflow-hidden rounded-[var(--radius-foto)]"><SinFoto alt={p.nombre} tono={colorActual?.hex} /></li>
          )}
        </ul>
        {/* En el celular, qué foto se ve (en la compu están todas a la vista). */}
        {piezas.length > 1 && (
          <div aria-hidden="true" className="mt-3 flex justify-center gap-1.5 lg:hidden">
            {piezas.map((f, i) => (
              <span key={"video" in f ? f.video : f.clave} className={`h-1.5 rounded-full transition-all duration-300 ease-suave ${i === Math.min(fotoVista, piezas.length - 1) ? "w-5 bg-tinta" : "w-1.5 bg-linea"}`} />
            ))}
          </div>
        )}
      </section>

      <section aria-label="Comprar" className="lg:sticky lg:top-32 xl:top-28 lg:self-start">
        {p.liquidacion && (
          <Link href="/liquidacion" className="mb-2 inline-block rounded-full bg-tinta px-3 py-1 text-xs font-bold uppercase tracking-wider text-white hover:bg-marca-fuerte">Liquidación</Link>
        )}
        <h1 className="text-[clamp(1.9rem,4vw,2.8rem)] leading-[1.05]">{p.nombre}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
          <p className="text-sm text-tinta-tenue">Art. {p.sku}</p>
          {p.resenas.cantidad > 0 && (
            <a href="#opiniones" className="hover:underline" aria-label={`Ver las ${p.resenas.cantidad} opiniones`}>
              <ResumenEstrellas promedio={p.resenas.promedio} cantidad={p.resenas.cantidad} />
            </a>
          )}
        </div>
        {/* Con fin de descuento se reserva el lugar de la etiqueta (sin salto al aparecer). */}
        {p.descuentoHasta && <div className="mt-4 min-h-8"><EtiquetaRelampago hasta={p.descuentoHasta} porcentaje={p.descuento} grande /></div>}
        <div className="mt-5"><Precio precio={precio} precioLista={precioLista} rebaja={p.descuento} hasta={p.descuentoHasta} descuento={config.descuentoTransferencia} cuotas={config.cuotasSinInteres} grande /></div>

        {p.pack && (
          <Link href={rutaPack(p.slug, config.packs.minimo)} className="mt-5 flex items-center justify-between gap-3 rounded-2xl border-2 border-ahorro bg-ahorro-claro p-4 hover:bg-white">
            <span>
              <span className="block font-bold text-ahorro">📦 Llevá más, pagá menos</span>
              <span className="block text-sm">
                Armá un pack de {config.packs.minimo} a {config.packs.maximo} con tus talles y colores: desde {formatearPesos(conDescuento(centavos(precio), maxPorcentajePack(config.packs)))} c/u ({maxPorcentajePack(config.packs)}% OFF).
              </span>
            </span>
            <span className="shrink-0 text-sm font-bold text-ahorro">Armar pack →</span>
          </Link>
        )}

        {p.colores.length > 0 && !(p.colores.length === 1 && p.colores[0]!.nombre === "Único") && (
          <fieldset className="mt-7">
            <legend className="text-sm"><span className="font-bold">Color:</span> {colorActual?.nombre}</legend>
            <div className="mt-2 flex flex-wrap gap-2">
              {p.colores.map((c) => {
                const hay = p.variantes.some((v) => v.color === c.clave && v.stock > 0);
                const activo = c.clave === color;
                return (
                  <button key={c.clave} type="button" aria-pressed={activo} aria-label={`${c.nombre}${hay ? "" : " (agotado)"}`} title={c.nombre}
                    onClick={() => { setCambioColor(true); setFotoVista(0); galeria.current?.scrollTo({ left: 0 }); setColor(c.clave); setTalle(null); }}
                    className={`relative size-16 overflow-hidden rounded-xl border-2 transition ${activo ? "border-tinta" : "border-transparent hover:border-linea"} ${hay ? "" : "opacity-45"}`}>
                    {c.fotos[0]
                      ? <Foto foto={c.fotos[0]} alt="" sizes="64px" />
                      : <span className={`block size-full ${c.hex && esClaro(c.hex) ? "border border-linea" : ""}`} style={{ background: c.hex ?? "#ccc" }} />}
                    {!hay && <span aria-hidden="true" className="absolute inset-0 grid place-items-center"><span className="h-0.5 w-[130%] rotate-45 bg-tinta/60" /></span>}
                  </button>
                );
              })}
            </div>
          </fieldset>
        )}

        {conTalle && (
          <div className="relative mt-6">
          {/* El botón queda fuera del <fieldset> (que es sólo de los talles), a la altura del título. */}
          {p.guiaTalles && (
            <div className="absolute right-0 top-0 z-10">
              <BotonGuiaTalles guia={p.guiaTalles} itemId={p.slug} disponibles={delColor.filter((v) => v.stock > 0 && v.talle).map((v) => v.talle!)}
                coloresCon={(t) => p.colores.filter((c) => c.clave !== color && p.variantes.some((v) => v.color === c.clave && v.stock > 0 && !!v.talle && normalizarTalle(v.talle) === t)).map((c) => c.nombre)}
                onElegir={(t) => { setTalle(t); setAvisoTalle(false); }} />
            </div>
          )}
          <fieldset>
            <legend className="text-sm font-bold">Talle{talle ? `: ${talle}` : ""}</legend>
            <div className="mt-2 flex flex-wrap gap-2">
              {delColor.map((v) => {
                const suyo = !!recomendado && !!v.talle && normalizarTalle(v.talle) === recomendado;
                return (
                  <button key={v.sku} type="button" disabled={v.stock === 0} aria-pressed={v.talle === talle} onClick={() => { setTalle(v.talle); setAvisoTalle(false); }}
                    aria-label={suyo ? `${v.talle} (tu talle recomendado)` : undefined}
                    className={`relative min-w-14 rounded-full border px-4 py-2.5 text-[15px] font-bold transition disabled:cursor-not-allowed disabled:border-linea disabled:text-tinta-tenue disabled:line-through ${v.talle === talle ? "border-tinta bg-tinta text-white" : suyo ? "border-marca text-marca hover:border-tinta" : "border-linea hover:border-tinta"}`}>
                    {v.talle}
                    {suyo && <span aria-hidden="true" className="absolute -right-1 -top-1 size-3 rounded-full border-2 border-white bg-marca" />}
                  </button>
                );
              })}
            </div>
            {recomendado && <p className="mt-2 text-xs text-tinta-suave">Con tus medidas te recomendamos talle <span className="font-bold text-marca">{recomendado}</span>.</p>}
          </fieldset>
          </div>
        )}

        <p className="mt-4 min-h-6 text-sm font-bold" aria-live="polite">
          {!hayDelColor ? <span className="text-oferta">Sin stock en este color</span>
            : variante && variante.stock > 0 && variante.stock <= config.avisoUltimas ? <span className="text-oferta">¡{variante.stock === 1 ? "Última unidad" : `Últimas ${variante.stock} unidades`}!</span>
            : conTalle && !talle ? <span className="font-normal text-tinta-tenue">Elegí tu talle</span>
            : null}
        </p>

        {/* Con stock: agregar o comprar ya. Sin stock en este color: consultar por WhatsApp. */}
        <div className="mt-3 space-y-2">
          {hayDelColor ? (
            <>
              <button type="button" onClick={() => agregar(false)} className="boton w-full bg-tinta py-4 text-base text-white hover:bg-marca-fuerte">
                Agregar al carrito
              </button>
              <button type="button" onClick={() => agregar(true)} className="boton w-full border-2 border-tinta py-3.5 text-base hover:bg-tinta hover:text-white">
                Comprar ahora
              </button>
              {avisoTalle && conTalle && !talle && <p className="text-center text-sm font-bold text-oferta" role="alert">Elegí un talle para agregarlo.</p>}
            </>
          ) : (
            <>
              <button type="button" disabled className="boton w-full cursor-not-allowed bg-linea py-4 text-base text-tinta-tenue">Sin stock</button>
              <a href={whatsapp} target="_blank" rel="noopener noreferrer"
                onClick={() => evento("generate_lead", { currency: "ARS", value: precio / 100, items: [item(p, { item_variant: variante?.sku })] })}
                className="boton w-full border border-linea py-3 text-[15px] hover:border-tinta">
                <IconoWhatsapp /> Consultar por WhatsApp
              </a>
            </>
          )}
        </div>
        <button type="button" onClick={compartir} className="boton mt-3 w-full border border-linea py-3 text-[15px] hover:border-tinta">
          <IconoWhatsapp /> Compartir
        </button>
        <BarraEnvioGratis desde={config.envioGratisDesde} className="mt-4" />

        <ul className="mt-7 divide-y divide-linea rounded-[var(--radius-foto)] border border-linea text-sm">
          <li className="flex gap-3 p-4"><IconoCamion className="size-5 shrink-0 text-marca" />
            <p><span className="font-bold">Envíos a todo el país.</span> En CABA y GBA te llega hoy o mañana.
              {config.envioGratisDesde ? <> <span className="font-bold text-ahorro">Gratis</span> desde {formatearPesos(config.envioGratisDesde)}.</> : null}</p></li>
          <li className="flex gap-3 p-4"><IconoLocal className="size-5 shrink-0 text-marca" />
            <p><span className="font-bold">Retirá gratis</span> en {config.locales.length > 1
              ? <Link href="/locales" className="underline underline-offset-2 hover:text-marca">nuestros locales</Link>
              : <>nuestro local{config.locales[0] ? <> ({config.locales[0].mapa
                ? <a href={config.locales[0].mapa} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-marca">{config.locales[0].nombre}</a>
                : config.locales[0].nombre})</> : null}</>}.</p></li>
          <li className="flex gap-3 p-4"><IconoBanco className="size-5 shrink-0 text-ahorro" />
            <p><span className="font-bold text-ahorro">{config.descuentoTransferencia}% OFF</span> pagando con transferencia · {config.cuotasSinInteres} cuotas sin interés con tarjeta.</p></li>
        </ul>

        {/* La descripción siempre se ve: la propia (backoffice) o, si no hay, una armada con lo que se sabe de la prenda. */}
        <div className="mt-8 divide-y divide-linea border-y border-linea">
          <Acordeon titulo="Descripción" abierto>
            <p className="whitespace-pre-line">{p.descripcion?.trim() || descripcionAutomatica(p, "Isuwaya")}</p>
          </Acordeon>
          {(p.composicion || config.cuidados) && (
            <Acordeon titulo={p.composicion ? "Composición y cuidados" : "Cuidados"}>
              {p.composicion && <p><b className="text-tinta">Composición:</b> {p.composicion}</p>}
              {config.cuidados && <p className={p.composicion ? "mt-2" : ""}>{config.cuidados}</p>}
            </Acordeon>
          )}
          <Acordeon titulo="Cambios y devoluciones">
            <p>Tenés <b className="text-tinta">30 días</b> desde que la recibís para cambiarla por otro talle o color. Si llegó con una falla, el cambio no te cuesta nada.</p>
            <p className="mt-2"><Link href="/devoluciones" className="font-bold text-marca underline underline-offset-2">Cómo hacer un cambio</Link> · <Link href="/arrepentimiento" className="font-bold text-marca underline underline-offset-2">Botón de arrepentimiento</Link></p>
          </Acordeon>
        </div>
      </section>
    </div>
  );
}

/* Un desplegable nativo (<details>): funciona sin JavaScript y lo leen bien los lectores de pantalla. */
function Acordeon({ titulo, abierto = false, children }: { titulo: string; abierto?: boolean; children: React.ReactNode }) {
  return (
    <details open={abierto} className="group py-1">
      <summary className="flex cursor-pointer list-none items-center justify-between py-3 text-lg font-bold [&::-webkit-details-marker]:hidden">
        {titulo}
        <span aria-hidden="true" className="text-2xl leading-none text-tinta-tenue transition-transform duration-300 ease-suave group-open:rotate-45">+</span>
      </summary>
      <div className="pb-4 leading-relaxed text-tinta-suave">{children}</div>
    </details>
  );
}

/*
 * El video del producto: sin sonido, en bucle y sólo mientras se ve (fuera de pantalla no gasta datos).
 * Con «reducir movimiento» no arranca solo. El botón lo pausa o lo sigue; si la persona lo pausó, no vuelve a arrancar solo.
 */
function VideoProducto({ clave, poster, nombre }: { clave: string; poster: string; nombre: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const pausadoAMano = useRef(false);
  const [andando, setAndando] = useState(false);
  useEffect(() => {
    const v = ref.current;
    if (!v || window.matchMedia("(prefers-reduced-motion: reduce)").matches || !("IntersectionObserver" in window)) return;
    const obs = new IntersectionObserver(([e]) => {
      if (e?.isIntersecting && !pausadoAMano.current) v.play().catch(() => {});
      else v.pause();
    }, { threshold: 0.5 });
    obs.observe(v);
    return () => obs.disconnect();
  }, []);
  function alternar() {
    const v = ref.current;
    if (!v) return;
    pausadoAMano.current = !v.paused;
    if (v.paused) v.play().catch(() => {});
    else v.pause();
  }
  return (
    <>
      <video ref={ref} src={srcVideo(clave)} poster={poster} muted loop playsInline preload="none" aria-label={`Video de ${nombre}`}
        onPlay={() => setAndando(true)} onPause={() => setAndando(false)} className="size-full object-contain" />
      <button type="button" onClick={alternar} aria-label={andando ? "Pausar el video" : "Reproducir el video"}
        className="absolute bottom-3 right-3 grid size-11 place-items-center rounded-full bg-white/90 text-tinta shadow-md ring-1 ring-black/10 transition hover:bg-white focus-visible:outline-2 focus-visible:outline-tinta">
        <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="currentColor">
          {andando ? <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" /> : <path d="M8 5.5v13l11-6.5z" />}
        </svg>
      </button>
    </>
  );
}
