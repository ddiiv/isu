import type { Metadata } from "next";
import Link from "next/link";
import { obtenerCategorias, obtenerConfig } from "@/lib/api";
import { Migas } from "@/components/Migas";
import { IconoWhatsapp } from "@/components/iconos";
import { SITIO } from "@/lib/sitio";

/* Puerta de entrada para quien busca «remeras lisas para estampar» (por mayor o por menor).
   Sin telas, técnicas de estampado, mínimos ni precios: eso se consulta. */
export const metadata: Metadata = {
  title: "Remeras lisas para estampar, por mayor y menor",
  description: `Remeras lisas para estampar, de fábrica. ${SITIO.nombre}, en Flores: comprá por menor en la tienda o por mayor en la tienda mayorista. Envíos a todo el país.`,
  alternates: { canonical: "/remeras-lisas-para-estampar" },
};
export const revalidate = 300;

export default async function RemerasLisas() {
  const [config, categorias] = await Promise.all([obtenerConfig(), obtenerCategorias()]);
  // Las categorías de remeras que existan hoy (se arman desde Stocker).
  const remeras = categorias.flatMap((c) => c.hijas.filter((h) => h.slug.includes("remera")).map((h) => ({ href: `/${c.slug}/${h.slug}`, nombre: `${h.nombre} de ${c.nombre.toLowerCase()}` })));
  return (
    <div className="contenedor pt-8">
      <Migas items={[{ nombre: "Remeras lisas para estampar", href: "/remeras-lisas-para-estampar" }]} />
      <section className="mt-6 rounded-[var(--radius-foto)] bg-marca-claro px-6 py-12 sm:px-12 sm:py-16">
        <h1 className="text-[clamp(2.4rem,6vw,4.5rem)] leading-[0.95] text-marca">Remeras lisas para estampar</h1>
        <p className="mt-5 max-w-2xl text-xl text-tinta-suave">Tenemos remeras lisas que podés usar como base para tu marca, tu local o tu emprendimiento. Somos fabricantes, en Flores.</p>
        <div className="mt-8 flex flex-wrap items-center gap-4">
          <a href={SITIO.mayorista} data-origen="remeras-lisas" className="boton-marca text-lg">Comprar por mayor <span aria-hidden="true">→</span></a>
          <a href={`https://wa.me/${config.whatsapp}`} className="boton-borde"><IconoWhatsapp className="size-5" /> Consultanos por WhatsApp</a>
        </div>
      </section>

      <section className="mt-12 max-w-3xl space-y-4 text-lg text-tinta-suave">
        <h2 className="text-3xl text-tinta">¿Cuáles sirven para estampar?</h2>
        <p>Las lisas. Escribinos y te decimos qué modelos, colores y talles hay disponibles para lo que querés hacer.</p>
        {remeras.length > 0 && (
          <>
            <h2 className="pt-4 text-3xl text-tinta">Comprá por menor</h2>
            <ul className="space-y-2">
              {remeras.map((r) => <li key={r.href}><Link href={r.href} className="font-bold text-marca underline underline-offset-2">{r.nombre}</Link></li>)}
            </ul>
          </>
        )}
        <p className="pt-4">¿Buscás otras prendas para revender? Mirá la <Link href="/venta-por-mayor" className="font-bold text-marca underline underline-offset-2">venta por mayor</Link>.</p>
      </section>
    </div>
  );
}
