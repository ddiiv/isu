import { test, expect } from "./base";

test.use({ storageState: { cookies: [], origins: [] } }); // primera visita

test("primera visita: hay que elegir; minorista descubre la tienda y no se vuelve a preguntar", async ({ page }) => {
  await page.goto("/");
  const selector = page.getByRole("dialog", { name: "¿Qué tipo de compra querés hacer?" });
  await expect(selector).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(selector).toBeVisible();
  await selector.getByRole("button", { name: /Compra minorista/ }).click();
  await expect(selector).toHaveCount(0);
  await page.reload();
  await expect(selector).toHaveCount(0);
});
