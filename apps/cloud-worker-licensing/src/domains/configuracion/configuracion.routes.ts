// src/domains/configuracion/configuracion.routes.ts
//
// SEC-SESION: los tres ajustes los lee la Handy en cada conexión nueva y cuando cambian, haya alguien
// dentro o no (`recargarAjustes` en `socketHandy.ts`; el login enseña el nombre del negocio), así que
// leerlos no pide sesión, pero sí el enlace del aparato (`sinSesion`). Cambiarlos es del administrador,
// como en la Main (`config_patch_*`).

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { sinSesion, soloAdministrador } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./configuracion.commands";
import * as q from "./configuracion.queries";
import { negocioPatchSchema, ticketPatchSchema, contactoPatchSchema } from "./configuracion.schemas";
import { cuerpo } from "../../lib/validacion";
import { apply } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const configuracionRoutes = new Hono<Ctx>();

configuracionRoutes.use("*", tenantAuth, alHub);

/** Lo que lee la Handy antes de que entre nadie. */
const ANTES_DEL_LOGIN = "ajustes que lee el arranque de la Handy antes del login";

configuracionRoutes.get("/contact", sinSesion(ANTES_DEL_LOGIN), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getContact(db))),
);

configuracionRoutes.patch("/contact", soloAdministrador(), cuerpo(contactoPatchSchema), async (c) => {
	const datos = c.req.valid("json");
	await apply(c, cmd.patchContact(datos.patch));
	return c.json({ ok: true });
});

configuracionRoutes.get("/business", sinSesion(ANTES_DEL_LOGIN), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getBusiness(db))),
);

configuracionRoutes.get("/ticket", sinSesion(ANTES_DEL_LOGIN), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getTicket(db))),
);

configuracionRoutes.patch("/business", soloAdministrador(), cuerpo(negocioPatchSchema), async (c) => {
	const datos = c.req.valid("json");
	await apply(c, cmd.patchBusiness(datos.patch));
	return c.json({ ok: true });
});

configuracionRoutes.patch("/ticket", soloAdministrador(), cuerpo(ticketPatchSchema), async (c) => {
	const datos = c.req.valid("json");
	await apply(c, cmd.patchTicket(datos.patch));
	return c.json({ ok: true });
});
