"use client";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CLAVE_COMPRADOR, esBot, guardarComprador, leerComprador, type EleccionComprador, type EventoComprador } from "@isu/shared";
import { evento } from "@/lib/ga";
import { SITIO } from "@/lib/sitio";

// Quien está comprando, siguiendo un pedido o entrando desde un mail no se interrumpe.
const SIN_CARTEL = /^\/(carrito|checkout|pedido|seguimiento|cuenta|opinar|baja-recordatorios|arrepentimiento)(\/|$)/;
const YA_CONTADO = "isu:comprador:visto";

/* keepalive: el pedido sale aunque enseguida se navegue a la tienda mayorista. */
function contar(que: EventoComprador) {
  void fetch("/api/t/medir", { method: "POST", keepalive: true, headers: { "content-type": "application/json", "x-isu": "1" }, body: JSON.stringify({ evento: que }) }).catch(() => {});
}

/*
 * Primera visita: «¿compra mayorista o minorista?». Se monta tras hidratar (el contenido ya está en el HTML).
 * En el celular es una hoja abajo que no bloquea la página (Google penaliza los intersticiales que tapan);
 * en escritorio, un modal. Mientras está abierto, el aviso de cookies espera (globals.css).
 */
export function CartelComprador() {
  const ruta = usePathname();
  const [abierto, setAbierto] = useState(false);
  const dialogo = useRef<HTMLDialogElement>(null);
  const resuelto = useRef(false); // sin localStorage, la elección vale al menos hasta recargar

  useEffect(() => {
    let guardado: string | null = null;
    try { guardado = localStorage.getItem(CLAVE_COMPRADOR); } catch { /* sin storage */ }
    setAbierto(!resuelto.current && !SIN_CARTEL.test(ruta) && !esBot(navigator.userAgent) && !leerComprador(guardado, Date.now()));
  }, [ruta]);

  // Los links a la tienda mayorista (cabecera, menú, venta por mayor). El total propio lo cuenta /mayorista.
  useEffect(() => {
    const clic = (e: MouseEvent) => {
      const a = (e.target as Element).closest?.<HTMLAnchorElement>(`a[href="${SITIO.mayorista}"]`);
      if (a) evento("ir_mayorista", { origen: a.dataset.origen ?? location.pathname, transport_type: "beacon" });
    };
    document.addEventListener("click", clic, true);
    return () => document.removeEventListener("click", clic, true);
  }, []);

  useEffect(() => {
    const d = dialogo.current;
    if (!abierto || !d) return;
    if (window.matchMedia("(min-width: 640px)").matches) d.showModal(); else d.show();
    d.focus();
    document.documentElement.dataset.cartelComprador = "";
    // Una vez por sesión del navegador: recargar sin contestar no suma otra persona.
    try {
      if (!sessionStorage.getItem(YA_CONTADO)) { sessionStorage.setItem(YA_CONTADO, "1"); contar("cartel_visto"); }
    } catch { contar("cartel_visto"); }
    const tecla = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); elegir("cerrado"); } };
    document.addEventListener("keydown", tecla);
    return () => { document.removeEventListener("keydown", tecla); delete document.documentElement.dataset.cartelComprador; };
  }, [abierto]);

  function elegir(eleccion: EleccionComprador) {
    resuelto.current = true;
    try { localStorage.setItem(CLAVE_COMPRADOR, guardarComprador(eleccion, Date.now())); } catch { /* sin storage */ }
    try { if (eleccion !== "cerrado") window.gtag?.("set", "user_properties", { tipo_comprador: eleccion }); } catch { /* nada */ }
    evento("tipo_comprador", { eleccion, transport_type: "beacon" });
    contar(eleccion === "cerrado" ? "cerro" : `eligio_${eleccion}`);
    setAbierto(false);
    if (eleccion === "mayorista") window.location.assign(SITIO.mayorista);
  }

  if (!abierto) return null;
  return (
    <dialog ref={dialogo} tabIndex={-1} aria-label="¿Qué tipo de compra querés hacer?"
      className="fixed inset-x-0 bottom-0 top-auto z-[45] m-0 max-h-[40dvh] w-full max-w-none overflow-y-auto rounded-t-3xl border border-linea bg-white p-4 text-tinta shadow-[0_-4px_24px_rgba(0,0,0,0.18)] outline-none backdrop:bg-black/40 sm:inset-0 sm:m-auto sm:h-fit sm:max-h-[90dvh] sm:max-w-md sm:rounded-3xl sm:p-7 sm:shadow-2xl">
      <div className="flex items-start justify-between gap-3">
        <h2 className="font-display text-xl sm:text-2xl">¿Qué tipo de compra querés hacer?</h2>
        <button type="button" aria-label="Cerrar" onClick={() => elegir("cerrado")} className="-mr-1 -mt-1 grid size-10 shrink-0 place-items-center rounded-full text-2xl leading-none hover:bg-fondo-suave">×</button>
      </div>
      <div className="mt-3 flex flex-col gap-2">
        <button type="button" className="boton boton-borde" onClick={() => elegir("mayorista")}>Compra mayorista (revendedores)</button>
        <button type="button" className="boton boton-borde" onClick={() => elegir("minorista")}>Compra minorista</button>
      </div>
    </dialog>
  );
}
