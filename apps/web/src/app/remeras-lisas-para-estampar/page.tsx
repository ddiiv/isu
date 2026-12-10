import type { Metadata } from "next";
import Link from "next/link";
import { Migas } from "@/components/Migas";
import { SITIO } from "@/lib/sitio";

/* Puerta de entrada para quien busca «remeras lisas para estampar»: lleva a la tienda mayorista.
   Sin telas, técnicas de estampado, mínimos ni precios: eso no está confirmado. */
export const metadata: Metadata = {
  title: "Remeras lisas para estampar, por mayor",
  description: `Remeras lisas para estampar, de fábrica. ${SITIO.nombre}, en Flores: hacé tu pedido en la tienda mayorista. Envíos a todo el país.`,
  alternates: { canonical: "/remeras-lisas-para-estampar" },
};

export default function RemerasLisas() {
  return (
    <div className="contenedor pt-8">
      <Migas items={[{ nombre: "Remeras lisas para estampar", href: "/remeras-lisas-para-estampar" }]} />
      <section className="mt-6 rounded-[var(--radius-foto)] bg-marca-claro px-6 py-12 sm:px-12 sm:py-16">
        <h1 className="text-[clamp(2.4rem,6vw,4.5rem)] leading-[0.95] text-marca">Remeras lisas para estampar</h1>
        <p className="mt-5 max-w-2xl text-xl text-tinta-suave">Remeras lisas para tu marca, tu local o tu emprendimiento. Somos fabricantes, en Flores, y las vendemos por mayor en nuestra tienda mayorista.</p>
        <div className="mt-8">
          <a href={SITIO.mayorista} data-origen="remeras-lisas" className="boton-marca text-lg">Ir a la tienda mayorista <span aria-hidden="true">→</span></a>
        </div>
      </section>
      <p className="mt-10 text-tinta-suave">¿Comprás para vos? <Link href="/" className="font-bold text-marca underline underline-offset-2">Seguí en la tienda minorista</Link>.</p>
    </div>
  );
}
