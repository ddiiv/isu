"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { ESTADOS, fecha, MEDIOS, pesos, useDatos } from "@/lib/api";
import { Cargando, claseEntrada, Insignia, Mensaje, Paginador, Titulo } from "@/components/ui";

const TRANSPORTES: Record<string, string> = { correo_argentino: "Correo Argentino", moto: "Moto", estandar: "Estándar", andreani: "Andreani", oca: "OCA", mercado_envios: "Mercado Envíos", cabify: "Cabify" };

interface Fila { numero: string; estado: string; medioPago: string; entrega: string; transporte: string | null; total: number; nombre: string; apellido: string; email: string; creadoEn: string; venceEn: string | null; origen: { fuente?: string; referido?: string } | null }

function Pedidos() {
  const sp = useSearchParams();
  const router = useRouter();
  const estado = sp.get("estado") ?? "";
  const envio = sp.get("envio") ?? "";
  const pago = sp.get("pago") ?? "";
  const pagina = Number(sp.get("pagina") ?? 1) || 1;
  const [q, setQ] = useState(sp.get("q") ?? "");
  const { datos, error, cargando } = useDatos<{ pedidos: Fila[]; total: number; porPagina: number }>("pedidos", { estado, envio, pago, q: sp.get("q"), pagina });
  const ir = (cambios: Record<string, string | number | null>) => {
    const n = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(cambios)) { if (v === null || v === "") n.delete(k); else n.set(k, String(v)); }
    router.replace(`/pedidos?${n}`);
  };

  return (
    <>
      <Titulo>Pedidos</Titulo>
      <form className="mb-4 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); ir({ q, pagina: null }); }}>
        <input className={`${claseEntrada} max-w-xs`} placeholder="Número, email, nombre o DNI" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar" />
        <select className={`${claseEntrada} max-w-60`} value={estado} onChange={(e) => ir({ estado: e.target.value, pagina: null })} aria-label="Estado">
          <option value="">Todos los estados</option>
          <optgroup label="Etapa">
            <option value="cobrados">Cobrados (sin enviar)</option>
            <option value="enviados">Enviados</option>
            <option value="recibidos">Recibidos</option>
          </optgroup>
          <optgroup label="Estado exacto">
            {Object.entries(ESTADOS).filter(([k]) => k !== "reservando").map(([k, [t]]) => <option key={k} value={k}>{t}</option>)}
          </optgroup>
        </select>
        <select className={`${claseEntrada} max-w-52`} value={envio} onChange={(e) => ir({ envio: e.target.value, pagina: null })} aria-label="Forma de envío">
          <option value="">Todas las entregas</option>
          <option value="retiro">Retiro en persona</option>
          {Object.entries(TRANSPORTES).map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </select>
        <select className={`${claseEntrada} max-w-52`} value={pago} onChange={(e) => ir({ pago: e.target.value, pagina: null })} aria-label="Medio de pago">
          <option value="">Todos los pagos</option>
          {Object.entries(MEDIOS).map(([k, t]) => <option key={k} value={k}>{t}</option>)}
        </select>
      </form>
      <Mensaje>{error}</Mensaje>
      {cargando && !datos ? <Cargando /> : datos && (
        <>
          <div className="overflow-x-auto rounded-2xl border border-linea bg-white">
            <table className="tabla-apilada w-full min-w-[820px] text-left text-sm">
              <thead className="border-b border-linea text-tinta-tenue"><tr>
                <th className="px-4 py-3">Pedido</th><th className="px-4 py-3">Cliente</th><th className="px-4 py-3">Estado</th><th className="px-4 py-3">Pago</th><th className="px-4 py-3">Entrega</th><th className="px-4 py-3">Origen</th><th className="px-4 py-3 text-right">Total</th>
              </tr></thead>
              <tbody className="divide-y divide-linea">
                {datos.pedidos.map((p) => (
                  <tr key={p.numero} className="hover:bg-fondo-suave">
                    <td className="px-4 py-3"><Link href={`/pedidos/${p.numero}`} className="font-bold text-marca hover:underline">{p.numero}</Link><br /><span className="text-xs text-tinta-tenue">{fecha(p.creadoEn)}</span></td>
                    <td className="px-4 py-3">{p.nombre} {p.apellido}<br /><span className="text-xs text-tinta-tenue">{p.email}</span></td>
                    <td className="px-4 py-3" data-etiqueta="Estado"><Insignia clase={ESTADOS[p.estado]?.[1]}>{ESTADOS[p.estado]?.[0] ?? p.estado}</Insignia></td>
                    <td className="px-4 py-3" data-etiqueta="Pago">{MEDIOS[p.medioPago] ?? p.medioPago}</td>
                    <td className="px-4 py-3" data-etiqueta="Entrega">{p.entrega === "envio" ? TRANSPORTES[p.transporte ?? ""] ?? "Envío" : "Retiro"}</td>
                    <td className="px-4 py-3 text-tinta-suave" data-etiqueta="Origen">{p.origen?.fuente ?? p.origen?.referido ?? "Directo"}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-right font-bold" data-etiqueta="Total">{pesos(p.total)}</td>
                  </tr>
                ))}
                {!datos.pedidos.length && <tr><td colSpan={7} className="px-4 py-10 text-center text-tinta-tenue">No hay pedidos con ese filtro.</td></tr>}
              </tbody>
            </table>
          </div>
          <Paginador pagina={pagina} total={datos.total} porPagina={datos.porPagina} onCambiar={(n) => ir({ pagina: n })} />
        </>
      )}
    </>
  );
}

export default function Pagina() { return <Suspense fallback={<Cargando />}><Pedidos /></Suspense>; }
