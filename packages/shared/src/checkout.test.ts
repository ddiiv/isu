import { describe, it, expect } from "vitest";
import { emailCanonico } from "./checkout.js";

describe("emailCanonico", () => {
  it("saca la etiqueta +tag en cualquier proveedor", () => {
    expect(emailCanonico("ana+promo@hotmail.com")).toBe("ana@hotmail.com");
    expect(emailCanonico("ana+1@gmail.com")).toBe("ana@gmail.com");
  });
  it("en gmail saca los puntos; en otros no", () => {
    expect(emailCanonico("a.n.a@gmail.com")).toBe("ana@gmail.com");
    expect(emailCanonico("a.n.a@googlemail.com")).toBe("ana@googlemail.com");
    expect(emailCanonico("a.n.a@hotmail.com")).toBe("a.n.a@hotmail.com");
  });
  it("los alias del mismo buzón de gmail colapsan en el mismo canónico", () => {
    const base = emailCanonico("ana@gmail.com");
    expect(emailCanonico("a.na+1@gmail.com")).toBe(base);
    expect(emailCanonico("an.a+cualquiera@gmail.com")).toBe(base);
  });
});
