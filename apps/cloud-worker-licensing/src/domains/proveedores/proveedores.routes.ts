// src/domains/proveedores/proveedores.routes.ts
//
// SEC-SESION: cada ruta lleva la marca de quién la puede pedir desde una Handy, la de su comando en la
// Main: las lecturas, la sesión (la pantalla de Proveedores la ve también quien sólo hace pedidos);
// guardar, borrar y vincular productos, `proveedores.gestionar`.

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { conPermiso, conSesion } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./proveedores.commands";
import * as q from "./proveedores.queries";
import * as S from "./proveedores.schemas";
import { badRequest } from "../../server/utils/response";
import { cuerpo } from "../../lib/validacion";
import { apply, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const proveedoresRoutes = new Hono<Ctx>();

proveedoresRoutes.use("*", tenantAuth, alHub);

proveedoresRoutes.get("/", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getAll(db))),
);

proveedoresRoutes.get("/categorias", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getCategorias(db))),
);

proveedoresRoutes.get("/productos", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getProductosAll(db))),
);

proveedoresRoutes.get("/:id/productos", conSesion(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_proveedor_invalido");
	return c.json(
		await tenantQuery(c, (db) => q.getProductos(db, id)),
	);
});

proveedoresRoutes.post("/", conPermiso("proveedores.gestionar"), cuerpo(S.proveedorSaveSchema), async (c) => {
	const datos = c.req.valid("json");
	const id = await apply(c, cmd.guardarProveedor(datos));
	return c.json({ ok: true, id_proveedor: id });
});

proveedoresRoutes.delete("/:id", conPermiso("proveedores.gestionar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_proveedor_invalido");
	await apply(c, cmd.eliminarProveedor(id));
	return c.json({ ok: true });
});

proveedoresRoutes.put("/:id/vinculos", conPermiso("proveedores.gestionar"), cuerpo(S.setVinculosSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_proveedor_invalido");
	const datos = c.req.valid("json");
	await apply(c, cmd.setVinculos(id, datos));
	return c.json({ ok: true });
});
