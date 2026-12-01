// src/shared/lib/horasEnlace.ts
//
// SEC-SESION · Las horas que trabaja una Handy desde que se vincula (`Business_Settings.Horas_Enlace_Handy`):
// un número entero de 1 a 720 (un mes), 8 si el negocio no elige otro. El mismo criterio que
// `horas_enlace_validas` en la Main y el schema del worker; los tres leen sus casos de
// `crates/tpv-domain/src/validacion_casos.json` (`test/horasEnlace.test.ts`).
//
// Lo que no vale se dice en el campo y no se manda: recortarlo al rango sería guardar unas horas que
// nadie ha escrito.

/** Mismo texto que `MSG_HORAS_ENLACE` en la Main y en el worker. */
export const MSG_HORAS_ENLACE = "Las horas del enlace van de 1 a 720.";

const HORAS_ENLACE_MAX = 720;

export function horasEnlaceEnRango(n: number): boolean {
	return Number.isInteger(n) && n >= 1 && n <= HORAS_ENLACE_MAX;
}

/** Lo tecleado en el campo de las horas. `null` si no son unas horas válidas. */
export function leerHorasEnlace(texto: string): number | null {
	const t = texto.trim();
	if (!/^\d+$/.test(t)) return null;
	const n = Number(t);
	return horasEnlaceEnRango(n) ? n : null;
}
