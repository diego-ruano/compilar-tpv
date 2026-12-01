// src/domains/notificaciones/notificaciones.routes.ts
//
// Subrouter Hono del módulo de notificaciones. Se monta en /v1/notificaciones (index.ts).
// Lecturas directas a la base; escrituras por TenantHub (idempotencia + broadcast por WebSocket).
//
// SEC-SESION (9.7): el centro de notificaciones es de la persona de la sesión personal. Todas las rutas
// piden sesión (`conSesion()`, en el `use` del router), y lo que se ve, se marca leído o va a la
// papelera es lo dirigido a ella (a todos, a su usuario o a su rol), con su usuario sacado de la
// sesión (`actor(c)`): ya no hay `?usuario=` ni `id_usuario` en el cuerpo, que con otro id dejaban
// leer y tocar las de otra persona. Crear y resolver avisos piden, además, el permiso de la acción
// que los emite (`notificaciones.permisos.ts`). La Main no usa estas rutas: tiene las suyas en local.

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { actor, conSesion } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./notificaciones.commands";
import * as q from "./notificaciones.queries";
import * as S from "./notificaciones.schemas";
import { exigirPermisoDelAviso, permisoParaCrear, permisoParaResolver } from "./notificaciones.permisos";
import { badRequest } from "../../server/utils/response";
import { cuerpo, cuerpoOpcional } from "../../lib/validacion";
import { apply, decidirPorEstado, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const notificacionesRoutes = new Hono<Ctx>();

notificacionesRoutes.use("*", tenantAuth, alHub, conSesion());

// Lecturas

notificacionesRoutes.get("/", async (c) => {
	const { idUsuario } = actor(c);
	const soloNoLeidas = c.req.query("solo_no_leidas") === "true";
	return c.json(
		await tenantQuery(c, (db) => q.listar(db, idUsuario, soloNoLeidas)),
	);
});

notificacionesRoutes.get("/papelera", async (c) => {
	const { idUsuario } = actor(c);
	return c.json(
		await tenantQuery(c, (db) => q.listarPapelera(db, idUsuario)),
	);
});

notificacionesRoutes.get("/count", async (c) => {
	const { idUsuario } = actor(c);
	return c.json(await tenantQuery(c, (db) => q.contarNoLeidas(db, idUsuario)));
});

// Escrituras

notificacionesRoutes.post("/", cuerpo(S.crearNotificacionSchema), async (c) => {
	const datos = c.req.valid("json");

	// SEC-SESION (seguridad-8): una Handy sólo crea los avisos de sus acciones, con su permiso.
	const nueva = cmd.normalizar(datos);
	const denegado = exigirPermisoDelAviso(c, permisoParaCrear(nueva));
	if (denegado) return denegado;

	// Con clave de dedupe y una activa con ella no se crea otra: se actualiza si ha cambiado (RI-12,
	// espejo de `emitir` en la Main) y se devuelve su id.
	if (nueva.clave_dedupe) {
		const activa = await tenantQuery(c, (db) => q.activaPorClave(db, nueva.clave_dedupe as string));
		if (activa) {
			const cambio = cmd.actualizar(activa.id, activa.contenido, nueva);
			if (cambio) await apply(c, cambio);
			return c.json({ ok: true, id_notificacion: activa.id });
		}
	}

	const id = await apply(c, cmd.crear(datos));
	return c.json({ ok: true, id_notificacion: id });
});

notificacionesRoutes.post("/leer-todas", cuerpoOpcional(S.enNombreDeLaSesionSchema), async (c) => {
	const { idUsuario } = actor(c);

	const ids = await tenantQuery(c, (db) =>
		q.idsNoLeidas(db, idUsuario),
	);
	if (ids.length === 0) return c.json({ ok: true, marcadas: 0 });

	await apply(c, cmd.marcarLeidasBatch(ids, idUsuario));
	return c.json({ ok: true, marcadas: ids.length });
});

notificacionesRoutes.post("/resolver", cuerpo(S.resolverSchema), async (c) => {
	const datos = c.req.valid("json");
	// SEC-SESION (seguridad-8): una Handy sólo resuelve los avisos de sus acciones, con su permiso.
	const denegado = exigirPermisoDelAviso(c, permisoParaResolver(datos.clave_dedupe));
	if (denegado) return denegado;
	// Sin nada activo no se escribe: quien resuelve lo hace en cada comprobación periódica, y cada
	// escritura viaja a la Main y a las demás Handy (RI-12).
	const activa = await tenantQuery(c, (db) => q.activaPorClave(db, datos.clave_dedupe));
	if (!activa) return c.json({ ok: true });
	await apply(c, cmd.resolverPorClave(datos.clave_dedupe));
	return c.json({ ok: true });
});

// AUD-26: la papelera y marcar leída actúan en nombre de quien tiene la sesión (SEC-SESION: su
// usuario sale de la sesión personal, no del cuerpo) y sólo sobre una notificación dirigida a él y en
// el estado que toca: la condición va dentro de la sentencia (`DIRIGIDA_AL_USUARIO`), como en la Main.
// Si no toca ninguna fila, 404. Cuando no se sabe cuántas filas tocó (`null`: un reintento cuyo
// recuento no se guardó), se mira cómo ha quedado la notificación (`decidirPorEstado`, en
// `lib/rutas.ts`), con la misma condición de destino.
const noEstaEnTuLista = (c: any) => c.json({ error: "notificacion_no_encontrada" }, 404);

notificacionesRoutes.post("/:id/descartar", cuerpoOpcional(S.enNombreDeLaSesionSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_notificacion_invalido");
	const { idUsuario } = actor(c);
	const hecho = await decidirPorEstado(await apply(c, cmd.descartar(id, idUsuario)), () =>
		tenantQuery(c, (db) => q.dirigidaYEn(db, id, idUsuario, "descartada")),
	);
	if (!hecho) return noEstaEnTuLista(c);
	return c.json({ ok: true });
});

notificacionesRoutes.post("/:id/restaurar", cuerpoOpcional(S.enNombreDeLaSesionSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_notificacion_invalido");
	const { idUsuario } = actor(c);
	const hecho = await decidirPorEstado(await apply(c, cmd.restaurar(id, idUsuario)), () =>
		tenantQuery(c, (db) => q.dirigidaYEn(db, id, idUsuario, "activa")),
	);
	if (!hecho) return noEstaEnTuLista(c);
	return c.json({ ok: true });
});

notificacionesRoutes.post("/:id/eliminar", cuerpoOpcional(S.enNombreDeLaSesionSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_notificacion_invalido");
	const { idUsuario } = actor(c);
	// Borrar es idempotente: si ya no está, está hecho. Si sigue ahí, no se borró, fuera suya o no.
	const hecho = await decidirPorEstado(await apply(c, cmd.eliminar(id, idUsuario)), async () =>
		!(await tenantQuery(c, (db) => q.existe(db, id))),
	);
	if (!hecho) return noEstaEnTuLista(c);
	return c.json({ ok: true });
});

notificacionesRoutes.post("/:id/leer", cuerpoOpcional(S.enNombreDeLaSesionSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_notificacion_invalido");
	const { idUsuario } = actor(c);
	// Ya leída, el INSERT no toca ninguna fila y no es un error: se mira antes si es suya. La
	// sentencia lleva la misma condición, que es la que vale al aplicarse.
	if (!(await tenantQuery(c, (db) => q.dirigidaA(db, id, idUsuario)))) return noEstaEnTuLista(c);
	await apply(c, cmd.marcarLeida(id, idUsuario));
	return c.json({ ok: true });
});
