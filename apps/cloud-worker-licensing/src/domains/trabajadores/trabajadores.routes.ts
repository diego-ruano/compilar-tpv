// src/domains/trabajadores/trabajadores.routes.ts
//
// SEC-SESION: cada ruta lleva la marca del gate de su comando en la Main. Leer la plantilla, los roles,
// los turnos y el cuadrante pide sesión (todos los roles ven su cuadrante, y ninguna se pide antes del
// login: la lista del login es `/v1/login/users`); la ficha con sus datos y darla de alta, editarla o
// eliminarla, el rol Administrador (SEC-01); los horarios, `horarios.gestionar`.

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { actor, conPermiso, conSesion, soloAdministrador } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./trabajadores.commands";
import * as q from "./trabajadores.queries";
import * as S from "./trabajadores.schemas";
import { badRequest } from "../../server/utils/response";
import { consulta, cuerpo } from "../../lib/validacion";
import { apply, decidirPorEstado, parseId } from "../../lib/rutas";
import { hashPin } from "../login/login.crypto";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const trabajadoresRoutes = new Hono<Ctx>();

trabajadoresRoutes.use("*", tenantAuth, alHub);

// PERM-CACHE · SEC-SESION: los permisos de la persona de la sesión personal, para los gates de la
// Handy. Ya no hay `/permisos/:id`: con un id en el camino se leían los de cualquiera. Antes que `/:id`.
trabajadoresRoutes.get("/permisos", conSesion(), async (c) => {
	const { idUsuario } = actor(c);
	return c.json(await tenantQuery(c, (db) => q.permisosUsuario(db, idUsuario)));
});

trabajadoresRoutes.get("/roles", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.roles(db))),
);

trabajadoresRoutes.get("/turnos", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.turnos(db))),
);

trabajadoresRoutes.get("/by-usuario/:id", conSesion(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_usuario_invalido");
	return c.json(await tenantQuery(c, (db) => q.idByUsuario(db, id)));
});

trabajadoresRoutes.get("/horarios/semana", conSesion(), consulta(S.fechaLunesSchema), async (c) => {
	return c.json(
		await tenantQuery(c, (db) =>
			q.asignacionesSemana(db, c.req.valid("query").fecha_lunes),
		),
	);
});

trabajadoresRoutes.get("/", conSesion(), async (c) =>
	c.json(await tenantQuery(c, (db) => q.all(db))),
);

trabajadoresRoutes.get("/:id", soloAdministrador(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_trabajador_invalido");
	return c.json(await tenantQuery(c, (db) => q.detail(db, id)));
});

trabajadoresRoutes.post("/", soloAdministrador(), cuerpo(S.trabajadorCreateSchema), async (c) => {
	const datos = c.req.valid("json");
	// RI-63: llega el PIN y el hash se hace aquí, como la Main en su SQLite.
	const passwordHash = await hashPin(datos.pin);
	const id = await apply(c, cmd.createTrabajador(datos, passwordHash));
	return c.json({ ok: true, id_trabajador: id });
});

trabajadoresRoutes.put("/:id", soloAdministrador(), cuerpo(S.trabajadorUpdateSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_trabajador_invalido");
	const datos = c.req.valid("json");
	// SEC-SESION: el usuario que se edita (rol, estado, PIN) es el de la ficha del trabajador del camino,
	// y lo saca el comando dentro de sus sentencias: el `id_usuario` del cuerpo se ignora (con el de otro
	// se editaba la ficha de uno y el usuario de otro).
	// Que no deje el negocio sin administrador (RI-62) y que la ficha exista (RI-63) lo deciden las
	// guardas del comando, dentro del lote (SYNC-30, SYNC-35): `ultimo_administrador`,
	// `trabajador_no_encontrado`. La Main lo mira dentro de su transacción.
	const passwordHash = datos.pin ? await hashPin(datos.pin) : null;
	await apply(c, cmd.updateTrabajador(id, datos, passwordHash));
	return c.json({ ok: true });
});

// Eliminar a un trabajador: se borra si no tiene historia y se retira si la tiene (`retirado`).
// Que la ficha siga en la plantilla y que no deje el negocio sin administrador lo deciden las
// guardas del comando (SYNC-30); lo que se lee aquí sólo lo construye y dice cómo ha quedado.
trabajadoresRoutes.delete("/:id", soloAdministrador(), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_trabajador_invalido");
	const idUsuario = (await tenantQuery(c, (db) => q.usuarioDeTrabajador(db, id))) ?? "";
	// SEC-SESION: como la Main (`eliminar_trabajador`), nadie elimina su propia ficha: le cerraría la
	// sesión a mitad. Con la persona de la sesión (la Main pasa sin ella y lo mira en su caso de uso). El
	// usuario de una ficha no cambia, así que mirarlo antes del lote no se queda viejo.
	const persona = c.get("actor");
	if (persona && (persona.idTrabajador === id || (idUsuario !== "" && idUsuario === persona.idUsuario))) {
		return c.json({ error: "propia_ficha" }, 409);
	}
	await apply(c, cmd.eliminarTrabajador(id, idUsuario));
	const retirado = idUsuario !== "" && (await tenantQuery(c, (db) => q.usuarioExiste(db, idUsuario)));
	return c.json({ retirado });
});

trabajadoresRoutes.post("/horarios/guardar", conPermiso("horarios.gestionar"), cuerpo(S.asignacionGuardarSchema), async (c) => {
	const datos = c.req.valid("json");
	const existente = datos.id_asignacion ? await tenantQuery(c, db => q.grupoAsignacion(db, datos.id_asignacion!)) : null;
	if (datos.id_asignacion && !existente) return c.json({ error: "asignacion_no_encontrada", message: "Asignación no encontrada" }, 404);
	const guardado = await apply(c, cmd.guardarAsignacion(datos, existente));
	// `guardado` es el recuento del primer INSERT. Sin recuento (`null`: un reintento cuyo recuento no
	// se guardó, AUD-26), se mira si quedó como se pidió. Una asignación nueva no tiene guarda (su INSERT
	// siempre escribe); una edición sí: que el miembro principal siga siendo de ese trabajador y día.
	const hecho = await decidirPorEstado(guardado, async () =>
		!datos.id_asignacion || (await tenantQuery(c, (db) => q.asignacionComoSePidio(db, datos))),
	);
	if (!hecho) return c.json({ error: "asignacion_no_encontrada", message: "Asignación no encontrada" }, 404);
	return c.json({ ok: true });
});

// Marcar libre el día de un trabajador: tapa la plantilla. Se quita borrando esa asignación.
trabajadoresRoutes.post("/horarios/libre", conPermiso("horarios.gestionar"), cuerpo(S.horarioLibreSchema), async (c) => {
	await apply(c, cmd.marcarLibre(c.req.valid("json")));
	return c.json({ ok: true });
});

trabajadoresRoutes.delete("/horarios/asignaciones/:id", conPermiso("horarios.gestionar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_asignacion_invalido");
	await apply(c, cmd.deleteAsignacion(id));
	return c.json({ ok: true });
});

trabajadoresRoutes.post("/horarios/copy-semana", conPermiso("horarios.gestionar"), cuerpo(S.copySemanaSchema), async (c) => {
	const datos = c.req.valid("json");
	// TRAB-08: las filas origen se leen antes de construir el comando, para que cada copia lleve su
	// ID ya resuelto en la sentencia que se replica.
	const filas = await tenantQuery(c, (db) =>
		q.filasSemana(db, datos.from_monday),
	);
	const data = await apply(c, cmd.copySemana(datos, filas));
	return c.json({ ok: true, inserted: data });
});

trabajadoresRoutes.post("/horarios/predeterminado-desde-semana", conPermiso("horarios.gestionar"), cuerpo(S.fechaLunesSchema), async (c) => {
	const datos = c.req.valid("json");
	const items = await tenantQuery(c, (db) =>
		q.predeterminadoDesdeSemanaItems(db, datos.fecha_lunes),
	);
	const ok = await apply(
		c,
		cmd.setPredeterminadoDesdeSemana(datos.fecha_lunes, items),
	);
	return c.json({ ok: Boolean(ok) });
});
