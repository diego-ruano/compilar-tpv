// test/tareaNoAsignada.test.ts
//
// INC-20261030-010: finalizar desde la Handy una tarea que no está asignada a quien la finaliza no
// cambia ninguna fila, y `POST /v1/tareas/:id/finalizar` la daba por buena: la pantalla se cerraba
// como si se hubiera hecho. Ahora lo comprueba la guarda del comando (SEC-SESION: dentro del lote, no
// leyendo antes, SYNC-30), como la Main (`tests_finalizar` en `tareas.rs`), y lo rechaza con
// `tarea_no_asignada`. Por la ruta, con la sesión de verdad: `puertas.tareas.test.ts`.

import { describe, expect, it } from "vitest";

import { crearEsquemaTenant } from "./helpers/esquemaTenant";
import { enElHub } from "./helpers/hub";
import { MENSAJES } from "../src/lib/errorCodes";
import { finalizarAsignacion, marcarFinalizada } from "../src/domains/tareas/tareas.commands";

const ADMIN = "00000000-0000-7000-8000-000000000001";

/** ¿Deja la guarda de `marcarFinalizada` que `idTrabajador` finalice `idTarea`? */
function laGuardaDeja(sql: any, idTarea: string, idTrabajador: string): boolean {
	const guarda = (marcarFinalizada(idTarea, { id_trabajador: idTrabajador }, null).command as any).payload.steps.find(
		(p: any) => p.kind === "guard" && p.error === "tarea_no_asignada",
	);
	expect(guarda?.status).toBe(404);
	return Number(Object.values(sql.exec(guarda.sql, ...guarda.args).toArray()[0] ?? {})[0]) !== 0;
}

describe("finalizar una tarea exige tenerla asignada", () => {
	it("sólo cuenta la asignación de ese trabajador a esa tarea", async () => {
		await enElHub("tarea-no-asignada", async (hub: any) => {
			const sql = hub.state.storage.sql;
			crearEsquemaTenant(sql);
			sql.exec(
				`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Estado)
				 VALUES ('u1', ?, 'u1@bar.test', 'x', 'Ana', 'Activo'), ('u2', ?, 'u2@bar.test', 'x', 'Luis', 'Activo');`,
				ADMIN,
				ADMIN,
			);
			sql.exec("INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('ana', 'u1'), ('luis', 'u2');");
			sql.exec("INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea', 'Limpiar', '2026-10-30 10:00:00');");
			sql.exec("INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea', 'ana', '2026-10-30 10:00:00');");

			expect(laGuardaDeja(sql, "tarea", "ana")).toBe(true);
			expect(laGuardaDeja(sql, "tarea", "luis")).toBe(false);
			expect(laGuardaDeja(sql, "otra", "ana")).toBe(false);
			// Sin ficha de trabajador (la ruta pasa el vacío): ninguna.
			expect(laGuardaDeja(sql, "tarea", "")).toBe(false);
		});
	});

	it("el rechazo dice lo mismo que la Main", () => {
		// El texto de `MSG_TAREA_NO_ASIGNADA` en `crates/tpv-infra-sqlite/src/tareas.rs`.
		expect(MENSAJES.tarea_no_asignada).toBe("Esa tarea ya no está asignada a ti. Actualiza la lista.");
		// RI-28-AUD: el de `MSG_TAREA_YA_FINALIZADA`.
		expect(MENSAJES.tarea_ya_finalizada).toBe("Esa tarea ya está finalizada.");
		// RI-28-AUD: el de `MSG_ASIGNACION_NO_EXISTE`, la de otro (no «a ti»).
		expect(MENSAJES.asignacion_no_existe).toBe("Esa tarea ya no está asignada a ese trabajador. Actualiza la lista.");
	});

	// RI-28-AUD (revisión): quien finaliza la de otro no es el asignado; su guarda de existencia no le
	// dice «asignada a ti». La propia sigue con `tarea_no_asignada`.
	it("la guarda de existencia de la de otro tiene su propio texto; la propia, el de siempre", () => {
		const guarda = (cmd: any) => cmd.command.payload.steps.find((p: any) => p.kind === "guard" && p.status === 404);
		expect(guarda(marcarFinalizada("t", { id_trabajador: "a" }, null)).error).toBe("tarea_no_asignada");
		expect(guarda(finalizarAsignacion("t", { id_trabajador: "a" }, null)).error).toBe("asignacion_no_existe");
	});
});
