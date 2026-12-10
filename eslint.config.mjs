import js from "@eslint/js";
import tseslint from "typescript-eslint";
import security from "eslint-plugin-security";
import globals from "globals";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/.next/**", "**/node_modules/**", "**/next-env.d.ts", "coverage/**", "playwright-report/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  security.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": "error",
      // Da falsos positivos con cada obj[clave] tipado; los accesos dinámicos
      // con datos del usuario se validan con Zod antes de llegar acá.
      "security/detect-object-injection": "off",
      "no-console": ["error", { allow: ["warn", "error"] }],
      eqeqeq: ["error", "always"],
    },
  },
  {
    // Los scripts de prueba imprimen su informe: ahí la consola es la salida.
    files: ["tests/**/*.mjs"],
    rules: { "no-console": "off" },
  },
  {
    // Pruebas y scripts de muestra trabajan con carpetas temporales que arman ellos mismos.
    files: ["**/*.test.ts", "scripts/**/*.mjs"],
    rules: { "security/detect-non-literal-fs-filename": "off" },
  },
  {
    // Los dobles de prueba guardan cuerpos ajenos tal cual llegan.
    files: ["**/*.test.ts"],
    rules: { "@typescript-eslint/no-explicit-any": "off" },
  },
  {
    // Scripts para pegar en la consola del navegador: la salida es la consola.
    files: ["docs/**/*.js"],
    rules: { "no-console": "off" },
  },
);
