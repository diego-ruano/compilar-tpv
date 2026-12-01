// test/puertas.trabajadores.test.ts
//
// SEC-SESION · Las puertas de `/v1/trabajadores`, por la `app` entera: la petición sale firmada por la
// Handy, pasa por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio y allí la marca
// de la ruta mira la sesión personal de verdad, abierta por `POST /v1/login/login`
// (`helpers/puertasDelDominio.ts`). Como los gates de la Main:
//
//   · la plantilla, los roles, los turnos y el cuadrante piden sesión (todos los roles ven su
//     cuadrante; la lista del login es otra ruta, `/v1/login/users`);
//   · la ficha con sus datos, y darla de alta, editarla o eliminarla, el rol Administrador;
//   · los horarios, `horarios.gestionar`;
//   · una Handy sin sesión → 403 `sesion_caducada`; sin lo que pide → 403 `permiso_denegado`, sin
//     escribir nada; con ello, la ruta contesta lo suyo;
//   · editar la ficha de un trabajador edita SU usuario, aunque el cuerpo traiga el de otro.
//
// Los permisos de la sesión (`/permisos`), en `sesionPersonal.test.ts`. Lo que hace cada ruta, con sus
// dobles, en `guardasEnElLote`, `horariosAgrupados` y compañía.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, filas, laMain, respuestas, rolCon, sinNadie, todas, valor, type Ruta } from "./helpers/puertasDelDominio";
import { MENSAJES } from "../src/lib/errorCodes";
import trabajadoresRs from "../../../crates/tpv-application/src/use_cases/trabajadores.rs?raw";

/** Camarera: ni gestiona horarios ni es administradora. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-0000004a0a01";
/** Camarero de la plantilla, cuya ficha se edita. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-0000004b0b02";
/** Otro camarero: su id es el que se cuela en el cuerpo de la edición de Pedro. */
const LUIS = "0192f7a4-3b1c-7d2e-8f00-0000004c0c03";
/** Encargada: horarios, pero no es administradora. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-0000004e0e04";
/** Alguien de un rol sin ningún permiso. */
const INVITADO = "0192f7a4-3b1c-7d2e-8f00-0000004f0f05";
/** La administradora. */
const ADMIN = "0192f7a4-3b1c-7d2e-8f00-000000400006";
/** Otra administradora. */
const OTRA_ADMIN = "0192f7a4-3b1c-7d2e-8f00-000000400007";

/** Lo que contesta la nube al eliminar la propia ficha (`MSG_ELIMINAR_PROPIA_FICHA` en la Main). */
const MSG_ELIMINAR_PROPIA_FICHA = MENSAJES.propia_ficha;

const ROL_CAMARERO = "00000000-0000-7000-8000-000000000002";
const TURNO_MANANA = "00000000-0000-7000-8000-000000000103";

/** Un usuario de la plantilla con su ficha. */
const deLaPlantilla = (id: string, nombre: string, trabajador: string) => [
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 VALUES ('${id}', '${ROL_CAMARERO}', '${nombre.toLowerCase()}@bar.test', 'h', '${nombre}')`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('${trabajador}', '${id}')`,
];

const SEMILLA = [
	...rolCon("Invitado", []),
	...deLaPlantilla(PEDRO, "Pedro", "t-pedro"),
	...deLaPlantilla(LUIS, "Luis", "t-luis"),
	// Sin historia: se borra.
	...deLaPlantilla("u-sobra", "Sobra", "t-sobra"),
];

/** El negocio con su plantilla y una Main conectada y lista. */
const conPlantilla = (nombre: string, prueba: (n: Negocio) => Promise<void>) =>
	conElNegocio(`puertas-trabajadores-${nombre}`, SEMILLA, prueba);

// ─── Lo que se ve: `conSesion` ────────────────────────────────────────────────────────────────────

const VER: Ruta[] = [
	["GET", "/v1/trabajadores"],
	["GET", "/v1/trabajadores/roles"],
	["GET", "/v1/trabajadores/turnos"],
	["GET", `/v1/trabajadores/by-usuario/${PEDRO}`],
	["GET", "/v1/trabajadores/horarios/semana?fecha_lunes=2030-05-13"],
];

describe("SEC-SESION · /v1/trabajadores: la plantilla y el cuadrante piden sólo la sesión", () => {
	it("sin sesión, sesion_caducada; con cualquier persona, también sin permisos, contesta; la Main lee como siempre", async () => {
		await conPlantilla("ver", async (n) => {
			expect(await respuestas(sinNadie(n), VER)).toEqual(todas(VER, 403, "sesion_caducada"));
			const invitado = await como(n, { idUsuario: INVITADO, rol: "Invitado" });
			expect(await respuestas(invitado, VER)).toEqual(todas(VER, 200, null));
			expect((await invitado("GET", `/v1/trabajadores/by-usuario/${PEDRO}`)).json).toBe("t-pedro");
			expect(await respuestas(laMain(n), VER)).toEqual(todas(VER, 200, null));
		});
	});
});

// ─── La ficha: `soloAdministrador` ────────────────────────────────────────────────────────────────

const FICHA: Ruta[] = [
	["GET", "/v1/trabajadores/t-pedro"],
	["POST", "/v1/trabajadores", { id_rol: ROL_CAMARERO, email: "nuevo@bar.test", pin: "1234", nombre: "Nuevo" }],
	[
		"PUT",
		"/v1/trabajadores/t-pedro",
		{ id_trabajador: "t-pedro", id_usuario: PEDRO, id_rol: ROL_CAMARERO, email: "pedro@bar.test", nombre: "Pedro José", estado: "Activo" },
	],
	["DELETE", "/v1/trabajadores/t-sobra"],
];

describe("SEC-SESION · /v1/trabajadores: la ficha es del administrador", () => {
	it("sin sesión, sesion_caducada; sin ser administradora, permiso_denegado y nada escrito; siéndolo, entra", async () => {
		await conPlantilla("ficha", async (n) => {
			const plantilla = () => valor(n, "SELECT COUNT(*) FROM Trabajadores;");
			const nombreDe = (id: string) => valor(n, "SELECT Nombre FROM Usuarios WHERE ID_Usuario = ?;", id);

			expect(await respuestas(sinNadie(n), FICHA)).toEqual(todas(FICHA, 403, "sesion_caducada"));
			// La encargada lo puede casi todo, pero la ficha es del administrador (SEC-01).
			const encargada = await como(n, { idUsuario: ENCARGADA, rol: "Encargado" });
			expect(await respuestas(encargada, FICHA)).toEqual(todas(FICHA, 403, "permiso_denegado"));
			expect([await plantilla(), await nombreDe(PEDRO)]).toEqual([3, "Pedro"]);

			const admin = await como(n, { idUsuario: ADMIN, rol: "Administrador", deviceId: OTRA_HANDY });
			expect(await respuestas(admin, FICHA)).toEqual(todas(FICHA, 200, null));
			// Una más (la nueva) y una menos (la que sobraba, sin historia).
			expect([await plantilla(), await nombreDe(PEDRO)]).toEqual([3, "Pedro José"]);
			expect(await valor(n, "SELECT COUNT(*) FROM Trabajadores WHERE ID_Trabajador = 't-sobra';")).toBe(0);
		});
	});

	// SEC-SESION · Como la Main (`eliminar_trabajador`): nadie elimina su propia ficha, que le cerraría la
	// sesión a mitad. Con otra administradora activa, la guarda del último administrador (RI-62) dejaría
	// pasar el lote: lo para la ruta, con la frase de la Main.
	it("eliminar la propia ficha: 409 propia_ficha y la ficha sigue; otra administradora sí puede", async () => {
		await conPlantilla("propia-ficha", async (n) => {
			const admin = await como(n, { idUsuario: ADMIN, rol: "Administrador", idTrabajador: "t-admin" });
			const otra = await como(n, { idUsuario: OTRA_ADMIN, rol: "Administrador", idTrabajador: "t-otra", deviceId: OTRA_HANDY });
			const fichas = () => filas(n, "SELECT ID_Trabajador AS id FROM Trabajadores WHERE ID_Trabajador IN ('t-admin', 't-otra') ORDER BY 1;");

			for (const [quien, ficha] of [[admin, "t-admin"], [otra, "t-otra"]] as const) {
				const r = await quien("DELETE", `/v1/trabajadores/${ficha}`);
				expect([r.status, r.json?.error, r.json?.message], ficha).toEqual([409, "propia_ficha", MSG_ELIMINAR_PROPIA_FICHA]);
			}
			expect(await fichas()).toEqual([{ id: "t-admin" }, { id: "t-otra" }]);

			expect(await valor(n, "SELECT COUNT(*) FROM Usuarios WHERE Archivado_En IS NOT NULL;")).toBe(0);

			// La de otra persona, sí (tiene historia, su fichaje de hoy: se retira).
			const r = await otra("DELETE", "/v1/trabajadores/t-admin");
			expect([r.status, r.json]).toEqual([200, { retirado: true }]);
			expect(await valor(n, "SELECT Archivado_En IS NOT NULL FROM Usuarios WHERE ID_Usuario = ?;", ADMIN)).toBe(1);
		});
	});

	it("la frase de la propia ficha es la de la Main", () => {
		expect(trabajadoresRs).toContain(`"${MSG_ELIMINAR_PROPIA_FICHA}"`);
	});

	it("editar la ficha de Pedro edita el usuario de Pedro, aunque el cuerpo traiga el de Luis", async () => {
		await conPlantilla("ficha-cruce", async (n) => {
			const admin = await como(n, { idUsuario: ADMIN, rol: "Administrador" });
			const r = await admin("PUT", "/v1/trabajadores/t-pedro", {
				id_trabajador: "t-pedro",
				id_usuario: LUIS,
				id_rol: ROL_CAMARERO,
				email: "pedro.nuevo@bar.test",
				nombre: "Pedro José",
				estado: "Inactivo",
			});
			expect(r.status).toBe(200);
			const usuarios = await filas(
				n,
				"SELECT ID_Usuario AS id, Nombre AS nombre, Email AS email, Estado AS estado FROM Usuarios WHERE ID_Usuario IN (?, ?) ORDER BY Nombre;",
				PEDRO,
				LUIS,
			);
			expect(usuarios).toEqual([
				{ id: LUIS, nombre: "Luis", email: "luis@bar.test", estado: "Activo" },
				{ id: PEDRO, nombre: "Pedro José", email: "pedro.nuevo@bar.test", estado: "Inactivo" },
			]);
		});
	});
});

// ─── Los horarios: `horarios.gestionar` ───────────────────────────────────────────────────────────

const HORARIOS: Ruta[] = [
	[
		"POST",
		"/v1/trabajadores/horarios/guardar",
		{ id_trabajador: "t-pedro", fecha: "2030-05-13", id_turno: TURNO_MANANA, area: "Sala", tramos: [{ hora_inicio: "10:00", hora_fin: "14:00" }] },
	],
	["POST", "/v1/trabajadores/horarios/libre", { id_trabajador: "t-pedro", fecha: "2030-05-14" }],
	["DELETE", "/v1/trabajadores/horarios/asignaciones/a-que-no-esta"],
	["POST", "/v1/trabajadores/horarios/copy-semana", { from_monday: "2030-05-13", to_monday: "2030-05-20" }],
	["POST", "/v1/trabajadores/horarios/predeterminado-desde-semana", { fecha_lunes: "2030-05-13" }],
];

describe("SEC-SESION · /v1/trabajadores: los horarios piden horarios.gestionar", () => {
	it("sin sesión, sesion_caducada; sin el permiso, permiso_denegado y nada escrito; con él, entra", async () => {
		await conPlantilla("horarios", async (n) => {
			const asignaciones = () => valor(n, "SELECT COUNT(*) FROM Asignacion_Turnos WHERE ID_Trabajador = 't-pedro';");

			expect(await respuestas(sinNadie(n), HORARIOS)).toEqual(todas(HORARIOS, 403, "sesion_caducada"));
			const ana = await como(n, { idUsuario: ANA, rol: "Camarero", idTrabajador: "t-ana" });
			expect(await respuestas(ana, HORARIOS)).toEqual(todas(HORARIOS, 403, "permiso_denegado"));
			expect(await asignaciones()).toBe(0);

			const encargada = await como(n, { idUsuario: ENCARGADA, rol: "Encargado", deviceId: OTRA_HANDY });
			expect(await respuestas(encargada, HORARIOS)).toEqual(todas(HORARIOS, 200, null));
			// El turno del lunes, el libre del martes y su copia a la semana siguiente.
			expect(await asignaciones()).toBe(4);
		});
	});
});
