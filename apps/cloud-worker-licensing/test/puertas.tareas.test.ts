// test/puertas.tareas.test.ts
//
// SEC-SESION · Las puertas de `/v1/tareas`, por la `app` entera: la petición sale firmada por la Handy,
// pasa por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio y allí la marca de la
// ruta mira la sesión personal de verdad, abierta por `POST /v1/login/login`
// (`helpers/puertasDelDominio.ts`). Como en la Main:
//
//   · gestionar las tareas de todos pide `tareas.gestionar`; ver y finalizar las propias,
//     `tareas.propias`;
//   · una Handy sin sesión → 403 `sesion_caducada`; una persona sin el permiso → 403
//     `permiso_denegado`, sin escribir nada; con él, la ruta contesta lo suyo;
//   · «las propias» son las del trabajador de la sesión: ni `?trabajador=` ni el `id_trabajador` del
//     cuerpo cuentan, y que la tarea esté asignada a quien la finaliza lo decide la guarda del lote;
//   · la Main, que no pide estas rutas, lee lo de gestionar como siempre y no tiene persona para «las
//     propias»: `permiso_denegado`, sin escribir nada.
//
// Que la guarda de «asignada» va en el lote, en `tareaNoAsignada.test.ts`.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, laMain, respuestas, rolCon, sinNadie, todas, valor, type Ruta } from "./helpers/puertasDelDominio";

/** Camarera con ficha: tareas propias, no gestiona. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-0000002a0a01";
/** Camarero sin sesión: sus ids son los que se cuelan en la query y el cuerpo. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-0000002b0b02";
/** Encargada: gestiona las tareas. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-0000002e0e03";
/** Alguien de un rol sin ningún permiso. */
const INVITADO = "0192f7a4-3b1c-7d2e-8f00-0000002f0f04";
/** Un administrador sin ficha de trabajador. */
const ADMIN = "0192f7a4-3b1c-7d2e-8f00-000000200005";

const SEMILLA = [
	...rolCon("Invitado", []),
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 SELECT '${PEDRO}', ID_Rol, 'pedro@bar.test', 'h', 'Pedro' FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-pedro', '${PEDRO}')`,
	// Ana, como la deja `pedirComoPersona` (entra sin PIN), para poder asignarle tareas antes de entrar.
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
	 SELECT '${ANA}', ID_Rol, '${ANA}@persona.test', 'sin-pin', 'Ana', 1 FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-ana', '${ANA}')`,
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-ana', 'Barrer', '2026-11-14 10:00:00')",
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-pedro', 'Fregar', '2026-11-14 10:00:00')",
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-de-los-dos', 'Reponer', '2026-11-14 10:00:00')",
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-borrable', 'Sobra', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-ana', 't-ana', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-pedro', 't-pedro', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-de-los-dos', 't-ana', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-de-los-dos', 't-pedro', '2026-11-14 10:00:00')",
];

/** El negocio con sus tareas y una Main conectada y lista. */
const conTareas = (nombre: string, prueba: (n: Negocio) => Promise<void>) => conElNegocio(`puertas-tareas-${nombre}`, SEMILLA, prueba);

/** Ana entra en la Handy (ya sembrada, con su ficha). */
const ana = (n: Negocio) => como(n, { idUsuario: ANA, idTrabajador: "t-ana", sembrar: false });

/** El estado de la asignación de una tarea a un trabajador. */
const estado = (n: Negocio, tarea: string, trabajador: string) =>
	valor(n, "SELECT Estado FROM Tarea_Asignaciones WHERE ID_Tarea = ? AND ID_Trabajador = ?;", tarea, trabajador);

// ─── Gestionar las tareas de todos: `tareas.gestionar` ────────────────────────────────────────────

const LEER_TODAS: Ruta[] = [
	["GET", "/v1/tareas/trabajadores"],
	["GET", "/v1/tareas/admin"],
	["GET", "/v1/tareas/papelera"],
	["GET", "/v1/tareas/tarea-ana/asignados"],
	["GET", "/v1/tareas/tarea-ana"],
];

const GESTIONAR: Ruta[] = [
	...LEER_TODAS,
	["POST", "/v1/tareas", { titulo: "Nueva", ids_trabajadores: ["t-pedro"] }],
	["PUT", "/v1/tareas/tarea-ana", { titulo: "Barrer la terraza" }],
	["PUT", "/v1/tareas/tarea-ana/asignaciones", { ids_trabajadores: ["t-ana", "t-pedro"] }],
	["DELETE", "/v1/tareas/tarea-borrable"],
	["POST", "/v1/tareas/tarea-borrable/restaurar"],
	["DELETE", "/v1/tareas/papelera"],
];

describe("SEC-SESION · /v1/tareas: gestionar las de todos pide tareas.gestionar", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado y nada escrito; con él, entra", async () => {
		await conTareas("gestionar", async (n) => {
			const tareas = () => valor(n, "SELECT COUNT(*) FROM Tareas;");
			const titulo = () => valor(n, "SELECT Titulo FROM Tareas WHERE ID_Tarea = 'tarea-ana';");

			expect(await respuestas(sinNadie(n), GESTIONAR)).toEqual(todas(GESTIONAR, 403, "sesion_caducada"));
			// Ana tiene las suyas, pero no gestiona las de nadie.
			expect(await respuestas(await ana(n), GESTIONAR)).toEqual(todas(GESTIONAR, 403, "permiso_denegado"));
			expect([await tareas(), await titulo()]).toEqual([4, "Barrer"]);

			const encargada = await como(n, { idUsuario: ENCARGADA, rol: "Encargado", deviceId: OTRA_HANDY });
			expect(await respuestas(encargada, GESTIONAR)).toEqual(todas(GESTIONAR, 200, null));
			expect([await tareas(), await titulo()]).toEqual([5, "Barrer la terraza"]);
			expect(await estado(n, "tarea-ana", "t-pedro")).toBe("PENDIENTE");
		});
	});

	// RI-28-AUD: finalizar la asignación de otro es gestionar (el gate de `tareas_finalizar_asignacion`
	// en la Main). El cuerpo lleva a quién; quien firma sale de la sesión (`sesionPersonal.test.ts`).
	it("finalizar la asignación de otro: sin sesión, sesion_caducada; sin el permiso, permiso_denegado; con él, entra", async () => {
		await conTareas("finalizar-asignacion", async (n) => {
			const ruta: Ruta[] = [["POST", "/v1/tareas/tarea-pedro/finalizar-asignacion", { id_trabajador: "t-pedro" }]];
			const firmada = () => valor(n, "SELECT Finalizada_Por FROM Tarea_Asignaciones WHERE ID_Tarea = 'tarea-pedro';");

			expect(await respuestas(sinNadie(n), ruta)).toEqual(todas(ruta, 403, "sesion_caducada"));
			expect(await respuestas(await ana(n), ruta)).toEqual(todas(ruta, 403, "permiso_denegado"));
			expect([await estado(n, "tarea-pedro", "t-pedro"), await firmada()]).toEqual(["PENDIENTE", null]);

			const encargada = await como(n, { idUsuario: ENCARGADA, rol: "Encargado", deviceId: OTRA_HANDY });
			expect(await respuestas(encargada, ruta)).toEqual(todas(ruta, 200, null));
			expect([await estado(n, "tarea-pedro", "t-pedro"), await firmada()]).toEqual(["FINALIZADA", ENCARGADA]);

			// A nadie (en blanco), lo dice como la Main.
			const sinQuien = await encargada("POST", "/v1/tareas/tarea-pedro/finalizar-asignacion", { id_trabajador: "  " });
			expect([sinQuien.status, sinQuien.json?.code, sinQuien.json?.message]).toEqual([400, "validation", "Falta el trabajador."]);
			// Ni un null, ni un número, ni sin la clave: la Main no los deserializa. Antes `z.coerce`
			// los convertía en "null", "5" o "undefined" y llegaban a la guarda (404 tarea_no_asignada).
			for (const cuerpoMalo of [{ id_trabajador: null }, { id_trabajador: 5 }, {}]) {
				const r = await encargada("POST", "/v1/tareas/tarea-pedro/finalizar-asignacion", cuerpoMalo);
				expect([r.status, r.json?.code, r.json?.message], JSON.stringify(cuerpoMalo)).toEqual([400, "validation", "Falta el trabajador."]);
			}
			// La de alguien que no la tiene asignada: no se le dice «a ti», que no es el asignado.
			const deNadie = await encargada("POST", "/v1/tareas/tarea-pedro/finalizar-asignacion", { id_trabajador: "t-nadie" });
			expect([deNadie.status, deNadie.json?.code, deNadie.json?.error, deNadie.json?.message]).toEqual([
				404,
				"not_found",
				"asignacion_no_existe",
				"Esa tarea ya no está asignada a ese trabajador. Actualiza la lista.",
			]);
		});
	});

	it("la Main lee lo de gestionar como siempre", async () => {
		await conTareas("gestionar-main", async (n) => {
			expect(await respuestas(laMain(n), LEER_TODAS)).toEqual(todas(LEER_TODAS, 200, null));
		});
	});
});

// ─── Las propias: `tareas.propias`, del trabajador de la sesión ───────────────────────────────────

const PROPIAS: Ruta[] = [
	["GET", "/v1/tareas/mias"],
	["POST", "/v1/tareas/tarea-ana/finalizar", {}],
];

describe("SEC-SESION · /v1/tareas: las propias piden tareas.propias y son las del trabajador de la sesión", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado y nada escrito", async () => {
		await conTareas("propias", async (n) => {
			expect(await respuestas(sinNadie(n), PROPIAS)).toEqual(todas(PROPIAS, 403, "sesion_caducada"));
			const invitado = await como(n, { idUsuario: INVITADO, rol: "Invitado", idTrabajador: "t-invitado", deviceId: OTRA_HANDY });
			expect(await respuestas(invitado, PROPIAS)).toEqual(todas(PROPIAS, 403, "permiso_denegado"));
			expect(await estado(n, "tarea-ana", "t-ana")).toBe("PENDIENTE");
		});
	});

	it("«las mías» son las de la sesión: el trabajador de la query no cuenta", async () => {
		await conTareas("mias", async (n) => {
			const deAna = await ana(n);
			for (const ruta of ["/v1/tareas/mias", "/v1/tareas/mias?trabajador=t-pedro"]) {
				const r = await deAna("GET", ruta);
				expect(r.status, ruta).toBe(200);
				expect(r.json.map((t: any) => t.ID_Tarea).sort(), ruta).toEqual(["tarea-ana", "tarea-de-los-dos"]);
			}
		});
	});

	it("finalizar es la asignación de la sesión: el id del cuerpo no cuenta, y una tarea que no tiene es tarea_no_asignada", async () => {
		await conTareas("finalizar", async (n) => {
			const deAna = await ana(n);

			// La de Pedro, con el id de Pedro en el cuerpo: no es de Ana, y no se toca.
			const ajena = await deAna("POST", "/v1/tareas/tarea-pedro/finalizar", { id_trabajador: "t-pedro" });
			expect([ajena.status, ajena.json?.error]).toEqual([404, "tarea_no_asignada"]);
			expect(await estado(n, "tarea-pedro", "t-pedro")).toBe("PENDIENTE");

			// La compartida, con el id de Pedro: se finaliza la de Ana, no la de Pedro.
			expect((await deAna("POST", "/v1/tareas/tarea-de-los-dos/finalizar", { id_trabajador: "t-pedro" })).status).toBe(200);
			expect([await estado(n, "tarea-de-los-dos", "t-ana"), await estado(n, "tarea-de-los-dos", "t-pedro")]).toEqual([
				"FINALIZADA",
				"PENDIENTE",
			]);

			// Sin cuerpo, como la manda ahora la Handy.
			expect((await deAna("POST", "/v1/tareas/tarea-ana/finalizar")).status).toBe(200);
			expect(await estado(n, "tarea-ana", "t-ana")).toBe("FINALIZADA");
		});
	});

	it("sin ficha de trabajador no tiene ninguna: la lista vacía, y finalizar es tarea_no_asignada", async () => {
		await conTareas("sin-ficha", async (n) => {
			const admin = await como(n, { idUsuario: ADMIN, rol: "Administrador" });
			const mias = await admin("GET", "/v1/tareas/mias");
			expect([mias.status, mias.json]).toEqual([200, []]);
			const finalizar = await admin("POST", "/v1/tareas/tarea-ana/finalizar", { id_trabajador: "t-ana" });
			expect([finalizar.status, finalizar.json?.error]).toEqual([404, "tarea_no_asignada"]);
			expect(await estado(n, "tarea-ana", "t-ana")).toBe("PENDIENTE");
		});
	});

	it("la Main no tiene persona: permiso_denegado, sin escribir nada", async () => {
		await conTareas("propias-main", async (n) => {
			const main = laMain(n);
			expect(
				await respuestas(main, [
					["GET", "/v1/tareas/mias?trabajador=t-ana"],
					["POST", "/v1/tareas/tarea-ana/finalizar", { id_trabajador: "t-ana" }],
				]),
			).toEqual({
				"GET /v1/tareas/mias?trabajador=t-ana": [403, "permiso_denegado"],
				"POST /v1/tareas/tarea-ana/finalizar": [403, "permiso_denegado"],
			});
			expect(await estado(n, "tarea-ana", "t-ana")).toBe("PENDIENTE");
		});
	});
});
