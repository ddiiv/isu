import { CLAVE_CONSENTIMIENTO, leerEleccion, type MedicionPedido } from "@isu/shared";

/*
 * Lo que el checkout manda con el pedido para la API de conversiones de Meta y para Google Analytics: las cookies del Pixel y de GA, y el
 * navegador. Sólo si la persona aceptó las cookies; si no, undefined y esa compra no se informa a Meta.
 */
export function leerMedicion(): MedicionPedido | undefined {
  try {
    if (leerEleccion(localStorage.getItem(CLAVE_CONSENTIMIENTO)) !== "granted") return undefined;
    const cookie = (n: string) => document.cookie.split("; ").find((x) => x.startsWith(`${n}=`))?.slice(n.length + 1);
    const fbp = cookie("_fbp"), fbc = cookie("_fbc");
    // _ga = "GA1.1.<cid>"; _ga_<ID> = "GS1.1.<sesión>.…" o "GS2.1.s<sesión>$o…".
    const gaCid = /^GA\d\.\d\.(\d{1,12}\.\d{9,11})$/.exec(cookie("_ga") ?? "")?.[1];
    const idGa = (process.env.NEXT_PUBLIC_GA_ID ?? "").replace(/^G-/, "");
    const gaSid = idGa ? /^GS\d\.\d\.s?(\d{9,11})/.exec(cookie(`_ga_${idGa}`) ?? "")?.[1] : undefined;
    return { ...(fbp ? { fbp } : {}), ...(fbc ? { fbc } : {}), ...(gaCid ? { gaCid } : {}), ...(gaSid ? { gaSid } : {}), ua: navigator.userAgent.slice(0, 300) };
  } catch { return undefined; }
}
