// src/domains/inventario/inventario.routes.ts
//
// Subrouter Hono del módulo de inventario. Se monta en /v1/inventario (index.ts).
//
// - Auth de tenant en todas las rutas (JWT + device proof) vía `tenantAuth`.
// - LECTURAS (GET): directas a la base con `tenantQuery`.
// - ESCRITURAS (POST/PUT/PATCH/DELETE): pasan por el DO (`apply` de lib/rutas, que llama a
//   `applyViaHub`), que aplica en transacción con idempotencia por Op_Id (cabecera
//   X-Idempotency-Key) y hace broadcast del cambio. Requieren que haya una Main conectada
//   (si no, main_offline).
//
// SEC-SESION: cada ruta lleva la marca de quién la puede pedir desde una Handy (la de su comando en
// la Main: las lecturas, la sesión; cada escritura, su capacidad del catálogo), y quien da de alta o
// ajusta existencias sale de la sesión personal (`actor(c)`), nunca del cuerpo. Sólo las pide la Handy:
// la Main escribe en su base.

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { actor, conPermiso, conSesion, exigirAdemas } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";
import { permite } from "../../lib/permisos";
import { tenantQuery } from "../../lib/tenantClient";

import * as q from "./inventario.queries";
import * as cmd from "./inventario.commands";
import * as qi from "./ingredientes.queries";
import * as cmdi from "./ingredientes.commands";
import * as S from "./inventario.schemas";
import { badRequest } from "../../server/utils/response";
import { HubError } from "../../lib/errorHttp";
import { cuerpo } from "../../lib/validacion";
import { apply, parseId } from "../../lib/rutas";
import { redondearCantidad } from "../../lib/cantidad";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const inventarioRoutes = new Hono<Ctx>();

inventarioRoutes.use("*", tenantAuth, alHub);

// ───────────────── helpers ─────────────────

/** RI-55: lo visto sigue siendo lo que hay (con la tolerancia de `stock_sin_cambios` de Rust). */
function sigueComoSeVio(visto: number | null, actual: number | null): boolean {
	if (visto == null || actual == null) return visto == null && actual == null;
	return Math.abs(visto - actual) < 0.0005;
}

/** Una cantidad para un mensaje: sin ceros de más y con coma decimal («7», «0,5»). */
function cantidadTexto(x: number): string {
	return String(redondearCantidad(x)).replace(".", ",");
}

/** ¿Es el rechazo de la guarda de un ajuste: lo visto ya no era lo que había al aplicarlo? */
function esStockCambiado(e: unknown): boolean {
	return e instanceof HubError && e.code === "stock_cambiado";
}

/** El ajuste llega tarde: lo que se vio ya no es lo que hay (RI-55). */
function stockCambiado(c: any, actual: number | null) {
	const ahora = actual == null ? "ahora no lleva stock suelto" : `ahora hay ${cantidadTexto(actual)}`;
	return c.json(
		{
			ok: false,
			error: "stock_cambiado",
			message: `Las existencias han cambiado mientras las ajustabas (${ahora}). Revísalas y vuelve a ajustar.`,
		},
		409,
	);
}

// Aplica una escritura por el DO. Exige Op_Id (idempotencia).
// ───────────────── LECTURAS ─────────────────
//
// SEC-SESION: en la Main no tienen gate (cualquiera con sesión mira el catálogo y las existencias);
// la Handy las pide desde pantallas que sólo se ven con la sesión abierta (Inventario, Proveedores,
// la ficha de un producto en Venta rápida) y desde el caso de uso de guardar un producto.

inventarioRoutes.get("/categorias", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.listCategorias(db))),
);

inventarioRoutes.get("/proveedores-mini", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.listProveedoresMini(db))),
);

inventarioRoutes.get("/productos", conSesion(), async (c) => {
	const idCategoria = parseId(c.req.query("categoria"));
	if (idCategoria == null) return badRequest(c, "id_categoria_invalido");
	return c.json(
		await tenantQuery(c, (db) =>
			q.listProductosByCategoria(db, idCategoria),
		),
	);
});

inventarioRoutes.get("/resumen", conSesion(), async (c) => {
	const limit = Number(c.req.query("limit")) || 12;
	return c.json(await tenantQuery(c, (db) => q.resumen(db, limit)));
});

inventarioRoutes.get("/alergenos", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.listAlergenos(db))),
);

inventarioRoutes.get("/ingredientes", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => qi.catalogoIngredientes(db))),
);

inventarioRoutes.get("/productos/:id/ingredientes", conSesion(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_producto_invalido");
	return c.json(await tenantQuery(c, (db) => qi.ingredientesDeProducto(db, id)));
});

inventarioRoutes.get("/productos/:id/lotes", conSesion(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_producto_invalido");
	return c.json(
		await tenantQuery(c, (db) => q.listLotesByProducto(db, id)),
	);
});

inventarioRoutes.get("/productos/:id", conSesion(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_producto_invalido");
	return c.json(await tenantQuery(c, (db) => q.productDetail(db, id)));
});

// ───────────────── ESCRITURAS ─────────────────

// Ingredientes. Un nombre repetido o una categoría que ya no existe lo deciden las guardas del
// comando, dentro del lote (SYNC-30).
inventarioRoutes.post("/ingredientes/categorias", conPermiso("catalogo.editar"), cuerpo(S.guardarCategoriaIngredienteSchema), async (c) => {
	const id = await apply(c, cmdi.guardarCategoriaIngrediente(c.req.valid("json")));
	return c.json({ id_categoria_ingrediente: id });
});

inventarioRoutes.delete("/ingredientes/categorias/:id", conPermiso("catalogo.editar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_categoria_invalido");
	await apply(c, cmdi.borrarCategoriaIngrediente(id));
	return c.json({ ok: true });
});

inventarioRoutes.post("/ingredientes", conPermiso("catalogo.editar"), cuerpo(S.guardarIngredienteSchema), async (c) => {
	const id = await apply(c, cmdi.guardarIngrediente(c.req.valid("json")));
	return c.json({ id_ingrediente: id });
});

inventarioRoutes.delete("/ingredientes/:id", conPermiso("catalogo.editar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_ingrediente_invalido");
	await apply(c, cmdi.borrarIngrediente(id));
	return c.json({ ok: true });
});

inventarioRoutes.post("/categorias", conPermiso("catalogo.editar"), cuerpo(S.upsertCategoriaSchema), async (c) => {
	const datos = c.req.valid("json");
	const id = await apply(c, cmd.createCategoria(datos));
	return c.json({ id_categoria: id });
});

inventarioRoutes.delete("/categorias/:id", conPermiso("catalogo.borrar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_categoria_invalido");
	// Que ningún producto suyo esté en una comanda abierta lo decide la guarda del comando.
	await apply(c, cmd.borrarCategoria(id));
	return c.json({ ok: true });
});

// SEC-SESION: lo que antes decidía el cliente con los permisos de Rust (mandaba `conservar_precio` y
// quitaba las existencias de un alta sin `stock.recibir`) lo decide aquí la nube con los de la persona
// de la sesión, y dentro del lote, sin leer antes (SYNC-30):
//
//   · con `catalogo.precios`, la ficha entera, y la guarda del lote vuelve a mirar que lo siga teniendo;
//   · sin él, se conservan el precio y el IVA que hay en la base (RI-70), y un producto nuevo no entra
//     (`permiso_denegado`): darlo de alta es ponerle precio;
//   · con existencias (`stock_suelto` distinto de 0) en un alta, además `stock.recibir`: sin él, el
//     alta no entra; con él, la guarda del lote lo vuelve a mirar. Editando, las existencias no se tocan
//     (RI-55: van por el ajuste), así que no piden nada.
//
// Lo que manden de más una Handy de antes (`id_usuario`, `conservar_precio`) no se lee: el cuerpo lo
// descarta, y el autor del alta del suelto es la persona de la sesión.
inventarioRoutes.post("/productos", conPermiso("catalogo.editar"), cuerpo(S.upsertProductoSchema), async (c) => {
	const persona = actor(c);
	const datos = c.req.valid("json");
	const precios = permite(persona.rol, persona.permisos, "catalogo.precios");
	const recibir = permite(persona.rol, persona.permisos, "stock.recibir");
	if (precios) exigirAdemas(c, "catalogo.precios");
	if (S.traeExistencias(datos) && recibir) exigirAdemas(c, "stock.recibir");
	// Sin leer si existe: las dos sentencias del alta llevan su condición (el movimiento del suelto,
	// `WHERE NOT EXISTS`; el producto, `ON CONFLICT` sin tocar el suelto), así que con uno que ya existe
	// no cambian sus existencias, aquí ni en la Main. Cómo se construye, en `guardarProducto`.
	const id = await apply(c, cmd.guardarProducto(datos, { idUsuario: persona.idUsuario, precios, recibir }));
	return c.json({ id_producto: id });
});

inventarioRoutes.delete("/productos/:id", conPermiso("catalogo.borrar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_producto_invalido");
	// INV-05: sólo lo impide estar en una comanda abierta, y lo decide la guarda del comando dentro
	// del lote (SYNC-35): `producto_en_comanda_abierta`. Con ventas cerradas se archiva (RI-54), y
	// eso lo decide el propio comando.
	await apply(c, cmd.deleteProducto(id));
	return c.json({ ok: true });
});

// SEC-SESION: quien da de alta el lote (el autor de su movimiento) es la persona de la sesión.
inventarioRoutes.post("/lotes", conPermiso("stock.recibir"), cuerpo(S.createLoteSchema), async (c) => {
	const { idUsuario } = actor(c);
	const datos = c.req.valid("json");
	const id = await apply(c, cmd.createLote(datos, idUsuario));
	return c.json({ id_lote: id });
});

inventarioRoutes.put("/lotes/:id", conPermiso("stock.editar_lotes"), cuerpo(S.updateLoteSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_lote_invalido");
	const datos = c.req.valid("json");
	const info = await tenantQuery(c, (db) => q.getLoteStock(db, id));
	if (!info) return c.json({ error: "Lote no encontrado" }, 404);
	// RI-55: sólo los datos del lote; las existencias van por el ajuste (PATCH).
	await apply(c, cmd.updateLote(id, { ...datos, id_lote: id }));
	return c.json({ ok: true });
});

// SEC-SESION: quien ajusta (el autor del movimiento) es la persona de la sesión, aquí y en el suelto.
inventarioRoutes.patch("/lotes/:id", conPermiso("stock.ajustar"), cuerpo(S.ajusteLoteSchema), async (c) => {
	const { idUsuario } = actor(c);
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_lote_invalido");
	const datos = c.req.valid("json");
	const info = await tenantQuery(c, (db) => q.getLoteStock(db, id));
	if (!info) return c.json({ error: "Lote no encontrado" }, 404);
	// Ya está como se pide: no hay nada que ajustar.
	if (sigueComoSeVio(datos.stock_nuevo, redondearCantidad(info.stock_disponible))) return c.json({ ok: true });
	// RI-55: si lo que se vio ya no es lo que hay, alguien vendió o ajustó entre medias. Lo decide la
	// guarda del comando dentro del lote (SYNC-30), no esta lectura: el reintento de un ajuste que ya
	// entró vería aquí lo nuevo y no lo visto, y contestaba `stock_cambiado`. El rechazo se cuenta con
	// lo que hay ahora.
	try {
		await apply(c, cmd.ajustarLote(id, datos, idUsuario));
	} catch (e) {
		if (!esStockCambiado(e)) throw e;
		const ahora = await tenantQuery(c, (db) => q.getLoteStock(db, id));
		return stockCambiado(c, ahora ? redondearCantidad(ahora.stock_disponible) : null);
	}
	return c.json({ ok: true });
});

// RI-55: el stock suelto de un producto se ajusta aquí, con su movimiento, y no al guardar la ficha.
inventarioRoutes.patch(
	"/productos/:id/stock-suelto",
	conPermiso("stock.ajustar"),
	cuerpo(S.ajusteStockSueltoSchema),
	async (c) => {
		const { idUsuario } = actor(c);
		const id = parseId(c.req.param("id"));
		if (id == null) return badRequest(c, "id_producto_invalido");
		const datos = c.req.valid("json");
		const leido = await tenantQuery(c, (db) => q.getProductoStockSuelto(db, id));
		if (leido === undefined) return c.json({ error: "Producto no encontrado" }, 404);
		// Como en un lote: ya como se pide es ok, y lo visto lo decide la guarda del comando.
		if (sigueComoSeVio(datos.stock_nuevo ?? null, leido == null ? null : redondearCantidad(leido))) {
			return c.json({ ok: true });
		}
		try {
			await apply(c, cmd.ajustarStockSuelto(id, datos, idUsuario));
		} catch (e) {
			if (!esStockCambiado(e)) throw e;
			const ahora = await tenantQuery(c, (db) => q.getProductoStockSuelto(db, id));
			return stockCambiado(c, ahora == null ? null : redondearCantidad(ahora));
		}
		return c.json({ ok: true });
	},
);
