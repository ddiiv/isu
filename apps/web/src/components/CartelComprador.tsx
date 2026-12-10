"use client";
import Image from "next/image";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CLAVE_COMPRADOR, esBot, guardarComprador, leerComprador, type EleccionComprador, type EventoComprador } from "@isu/shared";
import { evento } from "@/lib/ga";
import { SITIO } from "@/lib/sitio";
import isotipo from "@isu/ui/marca/isotipo-96.png";

// Quien está comprando, siguiendo un pedido o entrando desde un mail no se interrumpe.
const SIN_CARTEL = /^\/(carrito|checkout|pedido|seguimiento|cuenta|opinar|baja-recordatorios|arrepentimiento)(\/|$)/;
const YA_CONTADO = "isu:comprador:visto";

/* keepalive: el pedido sale aunque enseguida se navegue a la tienda mayorista. */
function contar(que: EventoComprador) {
  void fetch("/api/t/medir", { method: "POST", keepalive: true, headers: { "content-type": "application/json", "x-isu": "1" }, body: JSON.stringify({ evento: que }) }).catch(() => {});
}

/*
 * Primera visita: «¿compra mayorista o minorista?», a pantalla completa y sin forma de saltearlo (pedido del
 * dueño). Se monta tras hidratar: el contenido ya está en el HTML y los buscadores no ven el cartel.
 */
export function CartelComprador() {
  const ruta = usePathname();
  const [abierto, setAbierto] = useState(false);
  const [saliendo, setSaliendo] = useState(false); // la cortina sube y descubre la tienda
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
    d.showModal();
    d.focus();
    document.documentElement.dataset.cartelComprador = "";
    // Una vez por sesión del navegador: recargar sin contestar no suma otra persona.
    try {
      if (!sessionStorage.getItem(YA_CONTADO)) { sessionStorage.setItem(YA_CONTADO, "1"); contar("cartel_visto"); }
    } catch { contar("cartel_visto"); }
    const tecla = (e: KeyboardEvent) => { if (e.key === "Escape") e.preventDefault(); };
    document.addEventListener("keydown", tecla);
    return () => { document.removeEventListener("keydown", tecla); delete document.documentElement.dataset.cartelComprador; };
  }, [abierto]);

  function elegir(eleccion: EleccionComprador) {
    resuelto.current = true;
    try { localStorage.setItem(CLAVE_COMPRADOR, guardarComprador(eleccion, Date.now())); } catch { /* sin storage */ }
    try { window.gtag?.("set", "user_properties", { tipo_comprador: eleccion }); } catch { /* nada */ }
    evento("tipo_comprador", { eleccion, transport_type: "beacon" });
    contar(`eligio_${eleccion}`);
    if (eleccion === "mayorista") { setAbierto(false); window.location.assign(SITIO.mayorista); return; }
    setSaliendo(true);
    setTimeout(() => { setAbierto(false); setSaliendo(false); }, 900);
  }

  if (!abierto) return null;
  const opcion = "group flex min-h-36 flex-col items-center justify-center gap-1 rounded-3xl border-2 p-6 text-center shadow-xl transition duration-200 hover:-translate-y-1 hover:shadow-2xl focus-visible:outline-white active:scale-95";
  return (
    <dialog ref={dialogo} tabIndex={-1} aria-label="¿Qué tipo de compra querés hacer?"
      // El «atrás» de Android o un segundo Escape cierran el diálogo igual: se vuelve a abrir.
      onClose={(e) => { if (!resuelto.current) e.currentTarget.showModal(); }}
      className={`fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto border-0 bg-linear-to-br from-marca-fuerte to-marca p-0 text-white outline-none transition duration-500 ease-in ${saliendo ? "delay-300 -translate-y-full" : ""}`}>
      <div className="flex min-h-full flex-col items-center justify-center px-5 py-10">
        <span className="grid size-20 place-items-center rounded-full bg-white shadow-xl"><Image src={isotipo} alt="" width={56} height={56} /></span>
        <p className="mt-3 font-display text-4xl tracking-tight sm:text-5xl">Isuwaya</p>
        {saliendo ? (
          <p role="status" className="mt-2 animate-[sube_0.3s_ease-out] text-xl text-white/90">minorista · ¡Bienvenido!</p>
        ) : (
          <>
            <h2 className="mt-6 text-center font-display text-2xl sm:text-3xl">¿Cómo querés comprar?</h2>
            <div className="mt-8 grid w-full max-w-2xl gap-4 sm:grid-cols-2">
              <button type="button" className={`${opcion} border-white bg-white text-marca-fuerte`} onClick={() => elegir("minorista")}>
                <span className="font-display text-2xl">Compra minorista</span>
                <span className="text-sm text-tinta-suave">Para vos, por unidad</span>
              </button>
              <button type="button" className={`${opcion} border-white/70 text-white hover:bg-white/10`} onClick={() => elegir("mayorista")}>
                <span className="font-display text-2xl">Compra mayorista</span>
                <span className="text-sm text-white/85">Para revendedores</span>
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  );
}
