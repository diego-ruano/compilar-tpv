// test/horasEnlace.test.ts
//
// SEC-SESION · Las horas que trabaja una Handy desde que se vincula, en la webview, contra la tabla que
// comparten las tres implementaciones (`crates/tpv-domain/src/validacion_casos.json`):
// `horas_enlace_validas` en la Main, el schema del worker y `leerHorasEnlace` aquí. Si alguna cambia
// de criterio, esto se pone rojo hasta que se igualen.

import { describe, expect, it } from "vitest";

import casosJson from "../../../crates/tpv-domain/src/validacion_casos.json?raw";
import { horasEnlaceEnRango, leerHorasEnlace, MSG_HORAS_ENLACE } from "../src/shared/lib/horasEnlace";

type Caso = { nombre: string; cambios: { horas_enlace_handy?: unknown }; acepta: boolean; mensaje?: string };
const tabla = JSON.parse(casosJson) as Record<string, { casos: Caso[] }>;

const casos = (tabla.negocio?.casos ?? []).filter((c) => typeof c.cambios.horas_enlace_handy === "number");

describe("las horas del enlace de la webview cuadran con la tabla compartida", () => {
	it("la tabla trae casos de las horas, aceptados y rechazados", () => {
		expect(casos.some((c) => c.acepta)).toBe(true);
		expect(casos.some((c) => !c.acepta)).toBe(true);
	});

	it.each(casos.map((c) => [c.nombre, c.cambios.horas_enlace_handy as number, c.acepta, c.mensaje] as const))(
		"%s",
		(_nombre, horas, acepta, mensaje) => {
			expect(horasEnlaceEnRango(horas)).toBe(acepta);
			// Y lo mismo tecleado en el campo.
			expect(leerHorasEnlace(String(horas)) !== null).toBe(acepta);
			// Lo que dice al rechazarlo es el mismo texto que la Main y el worker.
			if (!acepta) expect(mensaje).toBe(MSG_HORAS_ENLACE);
		},
	);

	it("lo tecleado que no es un número entero no vale", () => {
		for (const t of ["", " ", "ocho", "8h", "8,5", "1e2"]) expect(leerHorasEnlace(t), t).toBeNull();
		expect(leerHorasEnlace(" 12 ")).toBe(12);
		expect(leerHorasEnlace("08")).toBe(8);
	});
});
