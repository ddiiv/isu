import type { Metadata, Viewport } from "next";
import { display, texto } from "@isu/ui/fuentes";
import { Anuncio } from "@/components/Anuncio";
import { CartelRelampago } from "@/components/Relampago";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { BotonWhatsapp } from "@/components/BotonWhatsapp";
import { BotonAsistente } from "@/components/chat/BotonAsistente";
import { Analytics, ConsentimientoGa, idGa } from "@/components/Analytics";
import { AvisoCookies } from "@/components/AvisoCookies";
import { CartelComprador } from "@/components/CartelComprador";
import { Pixeles } from "@/components/Pixeles";
import { idClarity, idMeta } from "@isu/shared";
import { OrigenYCupon } from "@/components/OrigenYCupon";
import { WebVitals } from "@/components/WebVitals";
import { Hidratado } from "@/components/Hidratado";
import { ProveedorCarrito } from "@/components/carrito/Carrito";
import { CajonCarrito } from "@/components/carrito/CajonCarrito";
import { obtenerCategorias, obtenerConfig, obtenerMenu } from "@/lib/api";
import { SITIO } from "@/lib/sitio";
import { preconnect } from "react-dom";

const CDN_FOTOS = (process.env.NEXT_PUBLIC_CDN_IMAGENES ?? "").split(",")[0]?.trim();
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(SITIO.url),
  title: { default: `${SITIO.nombre} · Ropa urbana y casual para todos tus días`, template: `%s · ${SITIO.nombre}` },
  description: SITIO.descripcion,
  applicationName: SITIO.nombre,
  alternates: { canonical: "/" },
  openGraph: { type: "website", locale: "es_AR", siteName: SITIO.nombre, url: "/" },
  twitter: { card: "summary_large_image" },
  robots: { index: true, follow: true, "max-image-preview": "large" },
  formatDetection: { telephone: false },
  // Search Console y Bing Webmaster (método "etiqueta HTML"). Mejor por DNS en Cloudflare; esto es la alternativa.
  verification: {
    ...(process.env.GOOGLE_SITE_VERIFICATION ? { google: process.env.GOOGLE_SITE_VERIFICATION } : {}),
    ...(process.env.BING_SITE_VERIFICATION ? { other: { "msvalidate.01": process.env.BING_SITE_VERIFICATION } } : {}),
  },
};

export const viewport: Viewport = {
  themeColor: "#ffffff",
  width: "device-width",
  initialScale: 1,
};

export default async function Layout({ children }: { children: React.ReactNode }) {
  const [config, categorias, fotos] = await Promise.all([obtenerConfig(), obtenerCategorias(), obtenerMenu()]);
  // La primera foto es casi siempre lo más grande de la pantalla: conectarse antes al dominio de fotos.
  if (CDN_FOTOS?.startsWith("http")) preconnect(new URL(CDN_FOTOS).origin);
  return (
    <html lang="es-AR" className={`${display.variable} ${texto.variable}`} data-evento={config.evento?.clave}>
      <head><ConsentimientoGa /></head>
      <body>
        <a href="#contenido" className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-full focus:bg-white focus:px-4 focus:py-2 focus:shadow">Saltar al contenido</a>
        <ProveedorCarrito>
          <CartelRelampago relampago={config.relampago} />
          <Anuncio texto={config.anuncio} envioGratisDesde={config.envioGratisDesde} />
          <Header categorias={categorias} menu={{ hayPacks: config.hayPacks, hayLiquidacion: config.hayLiquidacion, hayRuleta: config.hayRuleta, fotos }} evento={config.evento?.clave ?? null} />
          <main id="contenido">{children}</main>
          <OrigenYCupon />
          <Footer config={config} categorias={categorias} />
          {/* Con el asistente prendido, la burbuja es el chat (con WhatsApp adentro); si no, WhatsApp directo. */}
          {config.chatbot.activo ? <BotonAsistente saludo={config.chatbot.saludo} whatsapp={config.whatsapp} /> : <BotonWhatsapp numero={config.whatsapp} />}
          <CajonCarrito descuento={config.descuentoTransferencia} montoMinimo={config.montoMinimoCarrito} cuotas={config.cuotasSinInteres} medios={config.mediosPago} />
        </ProveedorCarrito>
        <Analytics />
        <Pixeles meta={idMeta(process.env.NEXT_PUBLIC_META_PIXEL_ID)} clarity={idClarity(process.env.NEXT_PUBLIC_CLARITY_ID)} />
        {(idGa() || idMeta(process.env.NEXT_PUBLIC_META_PIXEL_ID) || idClarity(process.env.NEXT_PUBLIC_CLARITY_ID)) && <AvisoCookies />}
        <CartelComprador />
        <WebVitals />
        <Hidratado />
      </body>
    </html>
  );
}
