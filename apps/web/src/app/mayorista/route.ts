import { after, NextResponse, type NextRequest } from "next/server";
import { aLaApi } from "@/lib/bff";
import { destinoMayorista } from "@/lib/mayorista";

/*
 * Botón "Mayorista": lleva a la tienda por mayor. El destino se lee en CADA
 * clic (no en el build): cambiar MAYORISTA_URL en Railway vale al instante,
 * sin volver a publicar la tienda.
 *
 * Cada entrada se cuenta acá (venga del cartel, de un link o de la dirección
 * escrita), después de contestar: medir nunca demora ni frena la redirección.
 */
export const dynamic = "force-dynamic";

export function GET(req: NextRequest) {
  if (req.method === "GET" && !["sec-purpose", "purpose"].some((h) => req.headers.get(h)?.includes("prefetch")) && !req.headers.get("next-router-prefetch")) {
    after(() => aLaApi(req, "/v1/medir", { metodo: "POST", cuerpo: JSON.stringify({ evento: "entro_mayorista" }), tipo: "application/json" }).catch(() => {}));
  }
  return NextResponse.redirect(destinoMayorista(), { status: 302, headers: { "cache-control": "no-store", "x-robots-tag": "noindex" } });
}
