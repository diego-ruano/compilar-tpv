// src/domains/tareas/tareas.routes.ts
//
// Subrouter Hono del modulo de tareas. Se monta en /v1/tareas (index.ts).
// Lecturas directas a la base; escrituras por TenantHub con idempotencia.
//
// SEC-SESION: cada ruta lleva la marca del gate de su comando en la Main. Gestionar las tareas de
// todos es `tareas.gestionar`; ver y finalizar las propias, `tareas.propias`, y «las propias» son las
// del trabajador de la sesión personal (`actor(c)`), nunca las de un id que llegue en la query o el
// cuerpo.

import { Hono } from "hono";

import type { Env } from "../../env";
import { tenantQuery } from "../../lib/tenantClient";
import { tenantAuth, type TenantVars } from "../../middleware/tenant";
import { actor, conPermiso } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";

import * as cmd from "./tareas.commands";
import * as q from "./tareas.queries";
import * as S from "./tareas.schemas";
import { badRequest } from "../../server/utils/response";
import { cuerpo, cuerpoOpcional } from "../../lib/validacion";
import { apply, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const tareasRoutes = new Hono<Ctx>();

tareasRoutes.use("*", tenantAuth, alHub);

// Lecturas

tareasRoutes.get("/trabajadores", conPermiso("tareas.gestionar"), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getTrabajadores(db))),
);

tareasRoutes.get("/admin", conPermiso("tareas.gestionar"), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getTareasAdmin(db))),
);

// TAR-05. Ojo al orden: esta ruta va antes que `/:id`, que si no la captura como un id de tarea.
tareasRoutes.get("/papelera", conPermiso("tareas.gestionar"), async (c) =>
	c.json(await tenantQuery(c, (db) => q.getPapelera(db))),
);

// SEC-SESION: las tareas del trabajador de la sesión. Ya no hay `?trabajador=`: con otro id se leían
// las de cualquiera. Sin ficha de trabajador no tiene ninguna (la Main ni lo pregunta: «No tienes una
// ficha de trabajador»).
tareasRoutes.get("/mias", conPermiso("tareas.propias"), async (c) => {
	const { idTrabajador } = actor(c);
	if (idTrabajador == null) return c.json([]);
	return c.json(
		await tenantQuery(c, (db) =>
			q.getMisTareas(db, idTrabajador),
		),
	);
});

tareasRoutes.get("/:id/asignados", conPermiso("tareas.gestionar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	return c.json(
		await tenantQuery(c, (db) =>
			q.getTareaAsignados(db, id),
		),
	);
});

tareasRoutes.get("/:id", conPermiso("tareas.gestionar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	return c.json(await tenantQuery(c, (db) => q.getTareaById(db, id)));
});

// Escrituras

tareasRoutes.post("/", conPermiso("tareas.gestionar"), cuerpo(S.createTareaSchema), async (c) => {
	const datos = c.req.valid("json");
	// TAR-03: validar que los trabajadores asignados existen antes de aplicar.
	const okTrab = await tenantQuery(c, (db) =>
		q.trabajadoresExisten(db, datos.ids_trabajadores),
	);
	if (!okTrab) return badRequest(c, "trabajador_inexistente");
	const id = await apply(c, cmd.createTarea(datos));
	return c.json({ ok: true, id_tarea: id });
});

tareasRoutes.put("/:id", conPermiso("tareas.gestionar"), cuerpo(S.updateTareaSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	const datos = c.req.valid("json");
	await apply(c, cmd.updateTarea(id, datos));
	return c.json({ ok: true });
});

tareasRoutes.put("/:id/asignaciones", conPermiso("tareas.gestionar"), cuerpo(S.setAsignacionesTareaSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	const datos = c.req.valid("json");
	// TAR-03: validar que los trabajadores asignados existen antes de aplicar.
	const okTrab = await tenantQuery(c, (db) =>
		q.trabajadoresExisten(db, datos.ids_trabajadores),
	);
	if (!okTrab) return badRequest(c, "trabajador_inexistente");
	await apply(c, cmd.setAsignacionesTarea(id, datos));
	return c.json({ ok: true });
});

tareasRoutes.post("/:id/restaurar", conPermiso("tareas.gestionar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	await apply(c, cmd.restaurarTarea(id));
	return c.json({ ok: true });
});

tareasRoutes.delete("/papelera", conPermiso("tareas.gestionar"), async (c) => {
	const borradas = await apply(c, cmd.vaciarPapelera());
	return c.json({ ok: true, borradas: Number(borradas ?? 0) });
});

tareasRoutes.delete("/:id", conPermiso("tareas.gestionar"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	await apply(c, cmd.deleteTarea(id));
	return c.json({ ok: true });
});

// SEC-SESION: finaliza la asignación del trabajador de la sesión; el cuerpo ya no lleva a quién (el de
// una Handy de antes se ignora). Que la tarea la tenga asignada lo decide la guarda del comando, dentro
// del lote (SYNC-30): si no, `tarea_no_asignada`. Sin ficha de trabajador no tiene ninguna asignada.
// RI-28-AUD: `Finalizada_Por` es el usuario de la sesión, y una ya finalizada no se vuelve a firmar
// (`tarea_ya_finalizada`, guarda del lote y `AND Estado = 'PENDIENTE'` en la sentencia).
tareasRoutes.post("/:id/finalizar", conPermiso("tareas.propias"), cuerpoOpcional(S.finalizarTareaSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	const { idTrabajador, idUsuario } = actor(c);
	await apply(c, cmd.marcarFinalizada(id, { id_trabajador: idTrabajador ?? "" }, idUsuario));
	return c.json({ ok: true });
});

// RI-28-AUD: quien gestiona las tareas marca finalizada la asignación de otro (el gate de
// `tareas_finalizar_asignacion` en la Main). El cuerpo lleva el DESTINATARIO; quien la finaliza sale
// de la sesión. Las guardas del lote: la asignación existe (`asignacion_no_existe`) y sigue pendiente
// (`tarea_ya_finalizada`).
tareasRoutes.post("/:id/finalizar-asignacion", conPermiso("tareas.gestionar"), cuerpo(S.finalizarAsignacionSchema), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_tarea_invalido");
	await apply(c, cmd.finalizarAsignacion(id, c.req.valid("json"), actor(c).idUsuario));
	return c.json({ ok: true });
});
