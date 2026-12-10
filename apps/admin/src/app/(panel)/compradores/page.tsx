"use client";
import type { EventoComprador, ResumenComprador } from "@isu/shared";
import { useDatos } from "@/lib/api";
import { Cargando, Mensaje, Titulo } from "@/components/ui";

const COLUMNAS: Array<[EventoComprador, string]> = [
  ["cartel_visto", "Vieron el cartel"],
  ["eligio_mayorista", "Eligieron mayorista"],
  ["eligio_minorista", "Eligieron minorista"],
  ["cerro", "Lo cerraron"],
  ["entro_mayorista", "Entradas a mayorista"],
];

/* El cartel de la primera visita y las entradas a la tienda mayorista. Son totales anónimos por día. */
export default function Compradores() {
  const { datos, error } = useDatos<ResumenComprador>("comprador");
  const total = (evento: EventoComprador, desde: string) => (datos?.filas ?? []).filter((f) => f.evento === evento && f.dia >= desde).reduce((s, f) => s + f.n, 0);
  const dias = [...new Set((datos?.filas ?? []).map((f) => f.dia))];
  const periodos: Array<[string, string]> = datos ? [["Hoy", datos.hoy], ["Últimos 7 días", datos.desde7], ["Últimos 30 días", ""]] : [];
  const tabla = (primera: string, filas: Array<[string, (e: EventoComprador) => number]>) => (
    <div className="mb-6 overflow-x-auto rounded-2xl border border-linea bg-white">
      <table className="w-full min-w-[640px] text-left text-sm">
        <thead className="border-b border-linea text-tinta-tenue"><tr><th className="px-4 py-3">{primera}</th>{COLUMNAS.map(([e, texto]) => <th key={e} className="px-4 py-3 text-right">{texto}</th>)}</tr></thead>
        <tbody className="divide-y divide-linea">
          {filas.map(([nombre, valor]) => (
            <tr key={nombre}><th scope="row" className="whitespace-nowrap px-4 py-2.5 font-bold">{nombre}</th>{COLUMNAS.map(([e]) => <td key={e} className="px-4 py-2.5 text-right tabular-nums">{valor(e)}</td>)}</tr>
          ))}
          {!filas.length && <tr><td colSpan={COLUMNAS.length + 1} className="px-4 py-10 text-center text-tinta-tenue">Todavía no hay datos.</td></tr>}
        </tbody>
      </table>
    </div>
  );
  return (
    <>
      <Titulo>Mayorista / minorista</Titulo>
      <Mensaje>{error}</Mensaje>
      {!datos ? <Cargando /> : (
        <>
          {tabla("Totales", periodos.map(([nombre, desde]) => [nombre, (e) => total(e, desde)]))}
          {tabla("Día", dias.map((dia) => [dia.split("-").reverse().join("/"), (e) => datos.filas.find((f) => f.dia === dia && f.evento === e)?.n ?? 0]))}
          <p className="text-sm text-tinta-tenue">«Entradas a mayorista» cuenta cada intento (desde el cartel o desde un link). Se descartan los bots conocidos; es un número orientativo.</p>
        </>
      )}
    </>
  );
}
