// src/domains/clientes/clientes.routes.ts
//
// SEC-SESION: todas piden `clientes.gestionar` a la persona de la sesión, como sus comandos en la Main
// (la marca va en el `use("*")`, delante de leer el cuerpo).

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { conPermiso } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./clientes.commands";
import * as q from "./clientes.queries";
import * as S from "./clientes.schemas";
import { badRequest } from "../../server/utils/response";
import { cuerpo } from "../../lib/validacion";
import { apply, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const clientesRoutes = new Hono<Ctx>();

clientesRoutes.use("*", tenantAuth, alHub, conPermiso("clientes.gestionar"));

clientesRoutes.get("/overview", async (c) => {
	const ranking = c.req.query("ranking") || "todos";
	return c.json(
		await tenantQuery(c, (db) => q.overview(db, ranking)),
	);
});

clientesRoutes.get("/:id/form", async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_cliente_invalido");
	return c.json(await tenantQuery(c, (db) => q.form(db, id)));
});

clientesRoutes.post("/", cuerpo(S.createClienteSchema), async (c) => {
	const datos = c.req.valid("json");
	// CLI-04: un email que ya es de otro cliente lo rechaza la guarda del comando
	// (`email_duplicado`, 409), dentro del lote que escribe (SYNC-30).
	const id = await apply(c, cmd.createCliente(datos));
	return c.json({ ok: true, id_cliente: id });
});

clientesRoutes.put("/:id", cuerpo(S.updateClienteSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_cliente_invalido");
	const datos = c.req.valid("json");
	await apply(c, cmd.updateCliente(id, datos));
	return c.json({ ok: true });
});
