import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type pg from "pg";
import type { Redis } from "ioredis";
import { esBot, MedicionComprador, type ResumenComprador } from "@isu/shared";
import type { Entorno } from "../../entorno.js";
import { ipDe } from "../../lib/cliente.js";
import { frenar } from "../../lib/frenos.js";
import { exigir } from "../admin/sesion.js";

/*
 * Contador anónimo del cartel mayorista / minorista (0043).
 *
 *   POST /v1/medir            suma 1 al total del día. La IP sólo se usa para el freno (en Redis): a la base no va.
 *   GET  /v1/admin/comprador  los totales por día de los últimos 30 días, para el panel.
 */
const HOY = "(now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date";

export async function rutasComprador(app: FastifyInstance, deps: { pool: pg.Pool; redis: Redis; env: Entorno }) {
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.post("/v1/medir", { schema: { body: MedicionComprador } }, async (req, reply) => {
    if (!esBot(req.headers["user-agent"])) {
      await frenar(deps.redis, "medir", ipDe(req, deps.env.INTERNO_TOKEN), 600, 600);
      await deps.pool.query(
        `INSERT INTO tienda.comprador_diario (dia, evento, n) VALUES (${HOY}, $1, 1)
         ON CONFLICT (dia, evento) DO UPDATE SET n = comprador_diario.n + 1`, [req.body.evento]);
    }
    return reply.code(204).send();
  });

  api.get("/v1/admin/comprador", async (req): Promise<ResumenComprador> => {
    await exigir(deps.pool, req);
    const [fechas, filas] = await Promise.all([
      deps.pool.query<{ hoy: string; desde7: string }>(`SELECT ${HOY}::text AS hoy, (${HOY} - 6)::text AS desde7`),
      deps.pool.query<ResumenComprador["filas"][number]>(`SELECT dia::text AS dia, evento, n FROM tienda.comprador_diario WHERE dia > ${HOY} - 30 ORDER BY dia DESC`),
    ]);
    return { ...fechas.rows[0]!, filas: filas.rows };
  });
}
