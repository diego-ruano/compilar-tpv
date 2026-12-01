// src/domains/cuentas/cuentas.routes.ts
//
// SEC-SESION: las lecturas piden a la persona de la sesión la capacidad de su comando en la Main (los
// cobros, `cuentas.cobros`; los gastos y el resumen, `cuentas.gastos`; los cierres, `caja.cerrar`).
// Las escrituras siguen siendo sólo de la Main (`soloLaMainEscribeCaja`).

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import {
	soloLaMainEscribeCaja,
	tenantAuth,
	type TenantVars,
} from "../../middleware/tenant";
import { actor, conPermiso } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./cuentas.commands";
import * as q from "./cuentas.queries";
import * as S from "./cuentas.schemas";
import { badRequest } from "../../server/utils/response";
import { cuerpo } from "../../lib/validacion";
import { apply, lecturaPorPost, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const cuentasRoutes = new Hono<Ctx>();

// AUD-27: lecturas por POST. Lo que se busca en Cuentas (el nombre de un cliente, un concepto) va
// en el cuerpo, no en la URL.
cuentasRoutes.use("/entradas", lecturaPorPost());
cuentasRoutes.use("/salidas", lecturaPorPost());
cuentasRoutes.use("/resumen", lecturaPorPost());
cuentasRoutes.use("*", tenantAuth, alHub);

cuentasRoutes.post("/entradas", conPermiso("cuentas.cobros"), cuerpo(S.listadoSchema), async (c) => {
	const p = c.req.valid("json");
	return c.json(
		await tenantQuery(c, (db) =>
			q.entradas(db, p.del, p.al, p.q, p.page_size, p.cursor),
		),
	);
});

cuentasRoutes.post("/salidas", conPermiso("cuentas.gastos"), cuerpo(S.listadoSchema), async (c) => {
	const p = c.req.valid("json");
	return c.json(
		await tenantQuery(c, (db) =>
			q.salidas(db, p.del, p.al, p.q, p.page_size, p.cursor),
		),
	);
});

cuentasRoutes.post("/resumen", conPermiso("cuentas.gastos"), cuerpo(S.listadoSchema), async (c) => {
	const p = c.req.valid("json");
	return c.json(
		await tenantQuery(c, (db) =>
			q.resumen(db, p.del, p.al, p.q),
		),
	);
});

cuentasRoutes.post("/gastos", soloLaMainEscribeCaja, cuerpo(S.createGastoSchema), async (c) => {
	const datos = c.req.valid("json");
	const id = await apply(c, cmd.createGasto(datos));
	return c.json({ ok: true, id_gasto: id });
});

cuentasRoutes.put("/gastos/:id", soloLaMainEscribeCaja, cuerpo(S.updateGastoSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_gasto_invalido");
	const datos = c.req.valid("json");
	await apply(c, cmd.updateGasto(id, datos));
	return c.json({ ok: true });
});

cuentasRoutes.delete("/gastos/:id", soloLaMainEscribeCaja, async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_gasto_invalido");
	await apply(c, cmd.deleteGasto(id));
	return c.json({ ok: true });
});

cuentasRoutes.put("/pagos/:id", soloLaMainEscribeCaja, cuerpo(S.updatePagoSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_pago_invalido");
	const datos = c.req.valid("json");
	await apply(c, cmd.updatePago(id, datos));
	return c.json({ ok: true });
});

// POST y no DELETE: anular ya no borra nada (CUENTA-07). Marca el cobro, deja quién y por qué, y
// devuelve sus líneas a la comanda. Un `DELETE` diría lo contrario de lo que hace.
//
// SEC-SESION: quién anula ya no sale del cuerpo (`id_usuario`, que se descarta), sino de la sesión
// personal. Como sólo pasa la Main, que no tiene persona en la nube (su login es local y anula en su
// base), la ruta no anula nada: falla cerrada con `permiso_denegado` en vez de firmar con el nombre
// que diga el cuerpo. Se queda por el veto, que prueba `anularSoloMain`.
cuentasRoutes.post("/pagos/:id/anular", soloLaMainEscribeCaja, cuerpo(S.anularPagoSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_pago_invalido");
	const datos = c.req.valid("json");
	const { idUsuario } = actor(c);
	await apply(c, cmd.anularPago(id, { ...datos, id_usuario: idUsuario }));
	return c.json({ ok: true });
});

/* =========================================================
   Cierre de caja (arqueo) — SOLO LECTURA desde la Handy (CUENTA-06)
   Cerrar y reabrir viven en la Main: aquí no hay ruta que los haga.
========================================================= */

// Va ANTES de "/cierres/:id" a propósito: si no, "ultimo" entraría por el parámetro y se buscaría un
// cierre con ese id.
cuentasRoutes.get("/cierres/ultimo", conPermiso("caja.cerrar"), async (c) => {
	return c.json(
		await tenantQuery(c, (db) => q.ultimoCierre(db)),
	);
});

cuentasRoutes.get("/cierres", conPermiso("caja.cerrar"), async (c) => {
	const limite = Number(c.req.query("limite") ?? 50);
	return c.json(
		await tenantQuery(c, (db) =>
			q.listarCierres(db, Number.isFinite(limite) ? limite : 50),
		),
	);
});

cuentasRoutes.get("/cierres/:id", conPermiso("caja.cerrar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_cierre_invalido");
	return c.json(
		await tenantQuery(c, (db) => q.detalleCierre(db, id)),
	);
});
