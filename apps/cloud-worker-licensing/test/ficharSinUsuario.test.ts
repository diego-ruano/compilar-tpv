// test/ficharSinUsuario.test.ts
//
// FK-FIRMAS · No ficha quien ya no existe o no está activo.
//
// `Fichajes.ID_Usuario` y `Fichaje_Dia.ID_Usuario` van sin FK: el fichaje que la Main escribió sin red
// de alguien que aquí se acaba de borrar tiene que entrar al replicar. Pero la FK también impedía
// fichar aquí a quien se borraba o se retiraba entre la lectura de la ruta y el lote. Eso lo hace ahora
// una guarda de cada comando del fichaje (SYNC-30), que no se replica, con la frase y el código de la
// Main (`exigir_usuario_activo`, en `crates/tpv-infra-sqlite/src/login.rs`), que aquí se lee de su
// fuente.

import { describe, expect, it } from "vitest";

import fuenteDeLaMain from "../../../crates/tpv-infra-sqlite/src/login.rs?raw";

import { crearEsquemaTenant } from "./helpers/esquemaTenant";
import { enElHub } from "./helpers/hub";
import { buildApplyBatch } from "../src/durableObjects/tenantHub.lote";
import { GuardaIncumplida, loteEnBruto } from "../src/durableObjects/tenantHub.sqlite";
import { wireToCode } from "../src/lib/errorCodes";
import {
	punchEntrada,
	punchSalida,
	punchTurnoPartido,
	USUARIO_NO_ENCONTRADO,
} from "../src/domains/login/login.commands";

const DIA = "2099-06-12";

function aplicarLote(hub: any, built: any) {
	loteEnBruto(hub.state.storage, [
		{ sql: "PRAGMA defer_foreign_keys = ON;", args: [] },
		...buildApplyBatch(built.command).middle,
	]);
}

function rechazo(hub: any, built: any): unknown {
	try {
		aplicarLote(hub, built);
		return null;
	} catch (e) {
		return e;
	}
}

/** El esquema del negocio en el SQLite de un DO, con el usuario `u` y lo que le haga `preparar`. */
async function conUsuario(nombre: string, preparar: (sql: any) => void, prueba: (hub: any, sql: any) => void) {
	await enElHub(`fk-firmas-fichar-${nombre}`, async (hub: any) => {
		const sql = hub.state.storage.sql;
		crearEsquemaTenant(sql);
		sql.exec(
			`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
			 SELECT 'u', ID_Rol, 'u@ejemplo.test', 'x', 'Prueba' FROM Roles WHERE Nombre_Rol = 'Camarero';`,
		);
		preparar(sql);
		prueba(hub, sql);
	});
}

const fichajes = (sql: any) =>
	sql.exec("SELECT ID_Fichaje, Parte, Hora_Salida IS NOT NULL AS cerrada FROM Fichajes ORDER BY Parte;").toArray();
const casillas = (sql: any) => sql.exec("SELECT ID_Usuario, Fecha, Turno_Partido FROM Fichaje_Dia;").toArray();

/** Los tres comandos del fichaje, con la casilla del turno partido para que también se vea que no entra. */
const COMANDOS = {
	entrada: () => punchEntrada({ id_usuario: "u", fecha: DIA, parte: 1, turno_partido: true }),
	salida: () => punchSalida({ id_usuario: "u", id_fichaje: "f-1", fecha: DIA, turno_partido: true }),
	soloLaCasilla: () => punchTurnoPartido({ id_usuario: "u", turno_partido: true, fecha: DIA }),
};

const QUITAR = {
	borrado: "DELETE FROM Usuarios WHERE ID_Usuario = 'u';",
	inactivo: "UPDATE Usuarios SET Estado = 'Inactivo' WHERE ID_Usuario = 'u';",
	retirado: "UPDATE Usuarios SET Estado = 'Inactivo', Archivado_En = '2000-01-01 00:00:00' WHERE ID_Usuario = 'u';",
};

const esSinUsuario = (e: unknown) => {
	expect(e).toBeInstanceOf(GuardaIncumplida);
	expect(e).toMatchObject({ status: 404, code: USUARIO_NO_ENCONTRADO, message: USUARIO_NO_ENCONTRADO });
};

describe("FK-FIRMAS · la frase es la de la Main", () => {
	it("está, tal cual, en exigir_usuario_activo, como not_found", () => {
		expect(fuenteDeLaMain).toContain(`AppError::not_found("${USUARIO_NO_ENCONTRADO}")`);
		expect(fuenteDeLaMain).toMatch(/conn\.transaccion\(async \{\s*exigir_usuario_activo\(conn, id_usuario\)\.await\?;/);
		// El 404 de la guarda llega a la Handy con el código de la Main.
		expect(wireToCode(USUARIO_NO_ENCONTRADO, 404)).toBe("not_found");
	});
});

describe("FK-FIRMAS · no ficha quien ya no existe o no está activo", () => {
	for (const [como, quitar] of Object.entries(QUITAR)) {
		for (const [cual, comando] of Object.entries(COMANDOS)) {
			it(`${cual}, ${como}: 404 con la frase de la Main, y no escribe nada`, async () => {
				await conUsuario(
					`${como}-${cual}`,
					(sql) => {
						// Para la salida, una jornada en curso que cerrar: la abrió cuando aún estaba.
						sql.exec(
							`INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Estado)
							 VALUES ('f-1', 'u', ?, 1, datetime('now','localtime'), 'ABIERTO');`,
							DIA,
						);
						sql.exec(quitar);
					},
					(hub, sql) => {
						esSinUsuario(rechazo(hub, comando()));
						expect(fichajes(sql)).toEqual([{ ID_Fichaje: "f-1", Parte: 1, cerrada: 0 }]);
						expect(casillas(sql)).toEqual([]);
					},
				);
			});
		}
	}

	it("activo, ficha como siempre: la entrada, la casilla y la salida", async () => {
		await conUsuario(
			"activo",
			() => {},
			(hub, sql) => {
				aplicarLote(hub, punchEntrada({ id_usuario: "u", fecha: DIA, parte: 1, turno_partido: true }));
				const [abierto] = fichajes(sql);
				expect(abierto).toMatchObject({ Parte: 1, cerrada: 0 });
				expect(casillas(sql)).toEqual([{ ID_Usuario: "u", Fecha: DIA, Turno_Partido: 1 }]);

				aplicarLote(hub, punchSalida({ id_usuario: "u", id_fichaje: abierto.ID_Fichaje, fecha: DIA }));
				expect(fichajes(sql)).toEqual([{ ID_Fichaje: abierto.ID_Fichaje, Parte: 1, cerrada: 1 }]);

				aplicarLote(hub, punchTurnoPartido({ id_usuario: "u", turno_partido: false, fecha: DIA }));
				expect(casillas(sql)).toEqual([{ ID_Usuario: "u", Fecha: DIA, Turno_Partido: 0 }]);
			},
		);
	});

	it("la guarda no se replica: lo que sube no nombra a Usuarios", () => {
		for (const comando of Object.values(COMANDOS)) {
			const lote = buildApplyBatch(comando().command as any);
			expect(lote.middle.some((s: any) => s.guarda?.error === USUARIO_NO_ENCONTRADO)).toBe(true);
			for (const s of lote.replicated) expect(s.sql).not.toMatch(/Usuarios/);
		}
	});
});
