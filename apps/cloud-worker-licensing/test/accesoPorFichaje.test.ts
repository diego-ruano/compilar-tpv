// test/accesoPorFichaje.test.ts
//
// RI-83 · SEC-SESION: quién puede entrar según lo que ha fichado hoy, igual que la Main. Los dos lados
// recorren la misma tabla, `crates/tpv-domain/src/acceso_fichaje_casos.json` (la de Rust la recorre
// `tpv_domain::login::tests_acceso_por_fichaje`), caso a caso y con la frase exacta del rechazo. Que el
// login de la Handy lo aplique con la hora del worker lo prueba `sesionPersonal.test.ts`.

import { describe, expect, it } from "vitest";

import tabla from "../../../crates/tpv-domain/src/acceso_fichaje_casos.json";
import { estadoDelFichaje, validarAccesoPorFichaje } from "../src/domains/login/accesoPorFichaje";

describe("RI-83 · el acceso por fichaje cuadra con la tabla compartida", () => {
	it("trae las dieciséis combinaciones, sin repetir ninguna", () => {
		const vistas = new Set(tabla.casos.map((c) => [c.entrada_1, c.salida_1, c.turno_partido, c.entrada_2].join(",")));
		expect(vistas.size).toBe(tabla.casos.length);
		expect(vistas.size).toBe(16);
	});

	for (const caso of tabla.casos) {
		it(caso.nombre, () => {
			expect(validarAccesoPorFichaje(caso)).toBe(caso.error);
		});
	}

	it("lee el estado de la jornada como la Main: cada parte por su número y el turno partido a 1", () => {
		expect(
			estadoDelFichaje({
				fecha: "2026-06-15",
				jornada_anterior: false,
				turno_partido: 1,
				partes: [
					{ parte: 2, entrada: "2026-06-15 18:00:00", salida: null, estado: "ABIERTO" },
					{ parte: 1, entrada: "2026-06-15 09:00:00", salida: "2026-06-15 13:00:00", estado: "CERRADO" },
				],
			}),
		).toEqual({ entrada_1: true, salida_1: true, turno_partido: true, entrada_2: true });
		expect(estadoDelFichaje({ fecha: "2026-06-15", jornada_anterior: false, turno_partido: 0, partes: [] })).toEqual({
			entrada_1: false,
			salida_1: false,
			turno_partido: false,
			entrada_2: false,
		});
	});
});
