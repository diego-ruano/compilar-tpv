// test/fichajePartido.test.ts
//
// SEC-SESION (9.8) · La casilla del turno partido va en el lote del fichaje (o sola, sin fichaje), con
// la guarda de que una segunda parte registrada no se oculta quitándola. Aquí, el lote contra el
// SQLite de un DO con el esquema del negocio, como lo aplica el motor (guardas incluidas). La ruta de
// punta a punta, con el PIN y su freno, está en `ficharDosVeces.test.ts`.

import { describe, expect, it } from "vitest";

import fuenteDelDominio from "../../../crates/tpv-domain/src/login.rs?raw";

import { crearEsquemaTenant } from "./helpers/esquemaTenant";
import { enElHub } from "./helpers/hub";
import {
	FRASES_FICHAJE,
	punchEntrada,
	punchSalida,
	punchTurnoPartido,
	USUARIO_NO_ENCONTRADO,
} from "../src/domains/login/login.commands";
import { buildApplyBatch } from "../src/durableObjects/tenantHub.lote";
import { GuardaIncumplida, loteEnBruto } from "../src/durableObjects/tenantHub.sqlite";

const DIA = "2099-10-08";

function aplicarLote(hub: any, built: any) {
	loteEnBruto(hub.state.storage, [
		{ sql: "PRAGMA defer_foreign_keys = ON;", args: [] },
		...buildApplyBatch(built.command).middle,
	]);
}

/** Un usuario con el esquema del negocio y, para cada parte, su entrada y su salida (`null`, abierta). */
async function conJornada(
	nombre: string,
	partes: Array<[parte: 1 | 2, salida: string | null]>,
	partido: 0 | 1 | null,
	prueba: (hub: any, sql: any) => void,
) {
	await enElHub(`ri83-fichaje-partido-${nombre}`, async (hub: any) => {
		const sql = hub.state.storage.sql;
		crearEsquemaTenant(sql);
		sql.exec(
			`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
			 SELECT 'u', ID_Rol, 'u@ejemplo.test', 'x', 'Prueba' FROM Roles WHERE Nombre_Rol = 'Camarero';`,
		);
		if (partido !== null) {
			sql.exec(`INSERT INTO Fichaje_Dia (ID_Usuario, Fecha, Turno_Partido) VALUES ('u', ?, ?);`, DIA, partido);
		}
		for (const [parte, salida] of partes) {
			sql.exec(
				`INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Hora_Salida, Estado)
				 VALUES (?, 'u', ?, ?, ? || ' 09:00:00', ?, ?);`,
				`f-${parte}`,
				DIA,
				parte,
				DIA,
				salida === null ? null : `${DIA} ${salida}`,
				salida === null ? "ABIERTO" : "CERRADO",
			);
		}
		prueba(hub, sql);
	});
}

const casilla = (sql: any): number | null =>
	(sql.exec("SELECT Turno_Partido AS partido FROM Fichaje_Dia WHERE ID_Usuario = 'u' AND Fecha = ?;", DIA).toArray()[0] as any)
		?.partido ?? null;
const partes = (sql: any) =>
	sql.exec("SELECT Parte, Hora_Salida IS NOT NULL AS cerrada FROM Fichajes ORDER BY Parte;").toArray();

function rechazo(hub: any, built: any): unknown {
	try {
		aplicarLote(hub, built);
		return null;
	} catch (e) {
		return e;
	}
}

const esQuitarConSegundaParte = (e: unknown) => {
	expect(e).toBeInstanceOf(GuardaIncumplida);
	expect(e).toMatchObject({ status: 409, message: FRASES_FICHAJE.partidoConSegundaParte });
};

describe("SEC-SESION (9.8) · la casilla del turno partido", () => {
	it("la frase es la de la Main (`validar_cambio_turno_partido`)", () => {
		expect(fuenteDelDominio).toContain(`"${FRASES_FICHAJE.partidoConSegundaParte}"`);
	});

	it("sola, sin fichaje: se marca y se quita mientras no haya segunda parte", async () => {
		await conJornada("sola", [[1, "13:00:00"]], null, (hub, sql) => {
			aplicarLote(hub, punchTurnoPartido({ id_usuario: "u", turno_partido: true, fecha: DIA }));
			expect(casilla(sql)).toBe(1);
			aplicarLote(hub, punchTurnoPartido({ id_usuario: "u", turno_partido: false, fecha: DIA }));
			expect(casilla(sql)).toBe(0);
		});
	});

	for (const [caso, salida] of [["abierta", null], ["cerrada", "21:00:00"]] as const) {
		it(`con la segunda parte ${caso}, quitarla sola no se puede`, async () => {
			await conJornada(`sola-${caso}`, [[1, "13:00:00"], [2, salida]], 1, (hub, sql) => {
				esQuitarConSegundaParte(rechazo(hub, punchTurnoPartido({ id_usuario: "u", turno_partido: false, fecha: DIA })));
				expect(casilla(sql)).toBe(1);
				// Volver a marcarla, sí: no cambia nada.
				aplicarLote(hub, punchTurnoPartido({ id_usuario: "u", turno_partido: true, fecha: DIA }));
				expect(casilla(sql)).toBe(1);
			});
		});
	}

	it("marcarla al fichar la segunda entrada entra: la casilla va delante de las guardas", async () => {
		await conJornada("segunda-entrada", [[1, "13:00:00"]], null, (hub, sql) => {
			// Sin la casilla en el lote, la guarda de siempre.
			expect(rechazo(hub, punchEntrada({ id_usuario: "u", fecha: DIA, parte: 2 }))).toMatchObject({
				status: 409,
				message: FRASES_FICHAJE.sinPartido,
			});
			aplicarLote(hub, punchEntrada({ id_usuario: "u", fecha: DIA, parte: 2, turno_partido: true }));
			expect(casilla(sql)).toBe(1);
			expect(partes(sql)).toEqual([
				{ Parte: 1, cerrada: 1 },
				{ Parte: 2, cerrada: 0 },
			]);
		});
	});

	it("la salida de la segunda parte que pide quitarla no entra, ni la casilla ni la salida", async () => {
		await enElHub("ri83-fichaje-partido-salida", async (hub: any) => {
			const sql = hub.state.storage.sql;
			crearEsquemaTenant(sql);
			sql.exec(
				`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
				 SELECT 'u', ID_Rol, 'u@ejemplo.test', 'x', 'Prueba' FROM Roles WHERE Nombre_Rol = 'Camarero';`,
			);
			// La segunda parte en curso de verdad (la guarda de la salida mira las últimas horas).
			sql.exec(`INSERT INTO Fichaje_Dia (ID_Usuario, Fecha, Turno_Partido) VALUES ('u', date('now','localtime'), 1);`);
			sql.exec(
				`INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Hora_Salida, Estado) VALUES
				 ('f-1', 'u', date('now','localtime'), 1, datetime('now','localtime','-6 hours'), datetime('now','localtime','-4 hours'), 'CERRADO'),
				 ('f-2', 'u', date('now','localtime'), 2, datetime('now','localtime','-2 hours'), NULL, 'ABIERTO');`,
			);
			const fecha = sql.exec("SELECT date('now','localtime') AS d;").one().d as string;

			esQuitarConSegundaParte(
				rechazo(hub, punchSalida({ id_usuario: "u", id_fichaje: "f-2", fecha, turno_partido: false })),
			);
			expect(sql.exec("SELECT Turno_Partido AS p FROM Fichaje_Dia;").one().p).toBe(1);
			expect(partes(sql)).toEqual([
				{ Parte: 1, cerrada: 1 },
				{ Parte: 2, cerrada: 0 },
			]);
		});
	});

	it("un fichaje que no entra deshace también la casilla que llevaba", async () => {
		// La primera parte sigue abierta: otra entrada es «Tienes un fichaje abierto».
		await conJornada("deshace", [[1, null]], 0, (hub, sql) => {
			expect(rechazo(hub, punchEntrada({ id_usuario: "u", fecha: DIA, parte: 2, turno_partido: true }))).toMatchObject({
				status: 409,
				message: FRASES_FICHAJE.abierto,
			});
			expect(casilla(sql)).toBe(0);
		});
	});

	it("lo que se replica lleva la condición: la Main no la quita si allí hay segunda parte", () => {
		const { replicated, middle } = buildApplyBatch(
			punchTurnoPartido({ id_usuario: "u", turno_partido: false, fecha: DIA }).command as any,
		);
		expect(replicated).toHaveLength(1);
		expect(replicated[0].sql).toMatch(/INSERT INTO Fichaje_Dia/);
		expect(replicated[0].sql).toMatch(/NOT EXISTS/);
		// Las guardas deciden en el lote y no viajan: la de quien ficha (FK-FIRMAS) y la de la casilla.
		expect(middle.filter((s: any) => s.guarda).map((s: any) => s.guarda.error)).toEqual([
			USUARIO_NO_ENCONTRADO,
			FRASES_FICHAJE.partidoConSegundaParte,
		]);
	});

	it("la petición que firma el reintento lleva la casilla sólo si viene", () => {
		expect(punchEntrada({ id_usuario: "u", fecha: DIA, parte: 1 }).cloudPayload).toEqual({ id_usuario: "u", tipo: "entrada" });
		expect(punchEntrada({ id_usuario: "u", fecha: DIA, parte: 1, turno_partido: true }).cloudPayload).toEqual({
			id_usuario: "u",
			tipo: "entrada",
			turno_partido: true,
		});
		expect(punchTurnoPartido({ id_usuario: "u", turno_partido: false, fecha: DIA }).cloudPayload).toEqual({
			id_usuario: "u",
			turno_partido: false,
		});
	});
});
