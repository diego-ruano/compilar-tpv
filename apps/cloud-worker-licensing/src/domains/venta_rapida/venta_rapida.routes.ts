// src/domains/venta_rapida/venta_rapida.routes.ts
//
// SEC-SESION · Cada ruta lleva su marca (`middleware/sesionPersonal.ts`), la misma puerta que el gate
// del comando de la Main que la usa (`commands/venta_rapida.rs`): todo, también las lecturas, pide
// `servicio.vender`, y cobrar es de la Main (`soloLaMainCobra`). La Handy pide todo esto con alguien
// dentro (la pantalla de la barra sólo se monta tras el login), nunca antes ni en segundo plano.
// Quién abre un ticket sale de la sesión (`actor(c)`), no del cuerpo.

import { Hono } from "hono";
import * as z from "zod";

import type { Env } from "../../env";
import { HubError } from "../../lib/hub";
import { recortar } from "../../lib/texto";
import { tenantQuery } from "../../lib/tenantClient";
import { soloLaMainCobra, tenantAuth, type TenantVars } from "../../middleware/tenant";
import { actor, conPermiso } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./venta_rapida.commands";
import * as q from "./venta_rapida.queries";
// El tipo de IVA de un producto es la misma lectura para barra y para mesa: vive en las queries de
// mesas y se reutiliza en vez de duplicarla.
import * as mesasQ from "../mesas/mesas.queries";
import * as S from "./venta_rapida.schemas";
import { badRequest } from "../../server/utils/response";
import { consulta, cuerpo } from "../../lib/validacion";
import { apply, lecturaPorPost, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const ventaRapidaRoutes = new Hono<Ctx>();

/**
 * Lo más que ocupa la lista de ids de `/index-rows`: la app pide el resumen de los tickets que
 * tiene en pantalla, 200 como mucho (unos 8 KB). 64 KB dejan sitio de sobra.
 */
const TOPE_DE_INDEX_ROWS = 64 * 1024;

// AUD-27: lecturas por POST. Lo que se escribe en el buscador va en el cuerpo, no en la URL; y
// `/index-rows` ya lo era (su lista de ids no cabe en una query).
ventaRapidaRoutes.use("/productos/search", lecturaPorPost());
ventaRapidaRoutes.use("/index-rows", lecturaPorPost(TOPE_DE_INDEX_ROWS));
ventaRapidaRoutes.use("*", tenantAuth, alHub);

function conflictStock(plan: any): never {
	throw new HubError(
		plan?.error === "insufficient_stock"
			? `insufficient_stock:${plan.productoId}:${plan.requested}:${plan.available}`
			: String(plan?.error || "conflict"),
		409,
	);
}

ventaRapidaRoutes.get("/categorias", conPermiso("servicio.vender"), async (c) =>
	c.json(await tenantQuery(c, (db) => q.categorias(db))),
);

ventaRapidaRoutes.post("/productos/search", conPermiso("servicio.vender"), cuerpo(S.searchProductosSchema), async (c) => {
	const { query, limit } = c.req.valid("json");
	return c.json(
		await tenantQuery(c, (db) => q.searchProductos(db, query, limit)),
	);
});

ventaRapidaRoutes.get("/productos/:idCategoria", conPermiso("servicio.vender"), async (c) => {
	const id = parseId(c.req.param("idCategoria"));
	if (id == null) return badRequest(c, "id_categoria_invalido");
	return c.json(
		await tenantQuery(c, (db) =>
			q.productosByCategoria(db, id),
		),
	);
});

ventaRapidaRoutes.get("/comandas", conPermiso("servicio.vender"), consulta(S.listComandasSchema), async (c) => {
	const { limit } = c.req.valid("query");
	return c.json(await tenantQuery(c, (db) => q.listComandas(db, limit)));
});

ventaRapidaRoutes.get("/comandas/:id/lineas", conPermiso("servicio.vender"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_comanda_invalido");
	return c.json(await tenantQuery(c, (db) => q.lineas(db, id)));
});

ventaRapidaRoutes.get("/comandas/:id/ticket-detalles", conPermiso("servicio.vender"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_comanda_invalido");
	return c.json(
		await tenantQuery(c, (db) =>
			q.detallesVerTicket(db, id),
		),
	);
});

ventaRapidaRoutes.post("/index-rows", conPermiso("servicio.vender"), cuerpo(S.idsSchema), async (c) => {
	const datos = c.req.valid("json");
	return c.json(
		await tenantQuery(c, (db) =>
			q.indexRows(db, datos.ids),
		),
	);
});

ventaRapidaRoutes.post("/comandas/barra", conPermiso("servicio.vender"), cuerpo(S.createComandaBarraSchema), async (c) => {
	// SEC-SESION: el ticket lo abre la persona de la sesión, con su ficha de trabajador (la que pone la
	// Main, `commands/venta_rapida.rs`), y la ruta la resuelve igual que antes.
	const { idTrabajador, idUsuario } = actor(c);
	const datos = { ...c.req.valid("json"), id_trabajador: idTrabajador };

	if (datos.get_or_create) {
		const existing = await tenantQuery(c, (db) =>
			q.openBarraComanda(db),
		);
		if (existing) return c.json({ ok: true, id_comanda: existing });
	}

	const idTrab = await tenantQuery(c, (db) =>
		q.resolveTrabajadorId(db, datos.id_trabajador),
	);
	// RI-28-AUD: quien lo abre, el usuario de la sesión (`Abierta_Por`).
	const id = await apply(c, cmd.createComandaBarra(datos, idTrab, idUsuario));
	return c.json({ ok: true, id_comanda: id });
});

ventaRapidaRoutes.post("/lineas", conPermiso("servicio.vender"), cuerpo(S.addLineaSchema), async (c) => {
	const entrada = c.req.valid("json");
	// El tipo de IVA y el precio se resuelven aquí y viajan como literales: dentro del INSERT
	// serían una subconsulta que la Main reevaluaría en otro estado. El precio vuelve en la
	// respuesta para que la pantalla enseñe el que se cobrará y no el de su carta en caché (RI-27).
	// Que el producto siga en la carta y el ticket sin cobrar lo deciden las guardas del comando,
	// dentro del lote (SYNC-30): `producto_archivado` o `comanda_cobrada`.
	const datos = await tenantQuery(c, (db) =>
		mesasQ.datosDeLinea(db, entrada.id_producto),
	);
	// RI-28-AUD: quien la añade, el usuario de la sesión (`Anadida_Por`, y `Abierta_Por` si recrea el ticket).
	const id = await apply(c, cmd.addLinea(entrada, datos.ivaPercent, datos.nombre, datos.precio, actor(c).idUsuario));
	return c.json({ ok: true, id_detalle: id, precio_unitario: datos.precio });
});

ventaRapidaRoutes.post("/lineas/remove-last-unpaid", conPermiso("servicio.vender"), cuerpo(S.removeLastLineaSchema), async (c) => {
	const datos = c.req.valid("json");
	await apply(c, cmd.removeLastUnpaidLinea(datos));
	return c.json({ ok: true });
});

ventaRapidaRoutes.post("/lineas/delete-if-unpaid", conPermiso("servicio.vender"), cuerpo(S.deleteLineaSchema), async (c) => {
	const datos = c.req.valid("json");
	await apply(c, cmd.deleteLineaIfUnpaid(datos));
	return c.json({ ok: true });
});

ventaRapidaRoutes.put("/lineas/nota", conPermiso("servicio.vender"), cuerpo(S.updateNotaSchema), async (c) => {
	const datos = c.req.valid("json");
	await apply(c, cmd.updateNotaDetalle(datos));
	return c.json({ ok: true });
});

ventaRapidaRoutes.post("/cobrar-fraccionado", soloLaMainCobra, cuerpo(S.cobrarFraccionadoSchema), async (c) => {
	const datos = c.req.valid("json");
	const plan = await tenantQuery(c, (db) =>
		q.cobrarPlan(db, datos),
	);
	if (!plan.ok) conflictStock(plan);
	await apply(c, cmd.cobrarFraccionado(datos, plan));
	return c.json({ ok: true, id_pago: plan.id_pago });
});

ventaRapidaRoutes.post("/comandas/delete-if-safe", conPermiso("servicio.vender"), cuerpo(z.object({ id_comanda: z.coerce.string().overwrite(recortar).min(1) })), async (c) => {
	const datos = c.req.valid("json");
	const hasPaid = await tenantQuery(c, (db) =>
		q.hasPaidLines(db, datos.id_comanda),
	);
	if (hasPaid) throw new HubError("comanda_has_paid_lines", 409);
	const borradas = await apply(c, cmd.deleteComandaIfSafe(datos.id_comanda));
	// AUD-14: el lote lleva dentro la misma condición que `hasPaidLines` (cobros de la comanda o
	// líneas suyas cobradas). Si no consta que haya borrado el ticket —`0` porque algo cobrado entró
	// en la base después de la lectura, o `null` porque es el reintento de una operación ya aplicada
	// y el resultado guardado no sabe qué borró— se vuelve a mirar: si la condición
	// lo impide, la Handy oye lo mismo que si lo hubiera visto antes; si no (el ticket ya no existe,
	// o sí se borró), lo de siempre.
	const consta = typeof borradas === "number" && borradas > 0;
	if (!consta && (await tenantQuery(c, (db) => q.hasPaidLines(db, datos.id_comanda)))) {
		throw new HubError("comanda_has_paid_lines", 409);
	}
	return c.json({ ok: true });
});
