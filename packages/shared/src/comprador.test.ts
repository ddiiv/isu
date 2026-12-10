import { describe, expect, it } from "vitest";
import { esBot, guardarComprador, leerComprador } from "./comprador.js";

describe("cartel mayorista / minorista", () => {
  it("la elección vale 30 días y después se vuelve a preguntar", () => {
    const g = guardarComprador("minorista", 0);
    expect(leerComprador(g, 29 * 86_400_000)).toBe("minorista");
    expect(leerComprador(g, 30 * 86_400_000)).toBeNull();
    for (const roto of [null, "", "minorista", "{}", '{"eleccion":"otra","vence":9e15}', '{"eleccion":"cerrado","vence":9e15}']) expect(leerComprador(roto, 0)).toBeNull();
  });
  it("reconoce bots", () => {
    expect(esBot("Mozilla/5.0 (compatible; Googlebot/2.1)")).toBe(true);
    expect(esBot("facebookexternalhit/1.1")).toBe(true);
    expect(esBot(undefined)).toBe(true);
    expect(esBot("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148")).toBe(false);
  });
});
