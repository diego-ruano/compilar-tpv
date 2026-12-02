// src/app/arranque/enlaceHandy.ts
//
// SEC-SESION (9.14) · Qué dice la banda que avisa de que el enlace de la Handy va a caducar, y desde
// cuándo. Sin React, para probarlo con el reloj que se quiera (`test/arranque.test.ts`).
//
// Una Handy trabaja las horas que el negocio tiene puestas desde que se vincula (8 por defecto); pasado
// ese plazo, la nube no la deja trabajar ni fichar hasta que la vuelvan a vincular desde la Main, y eso
// lo tiene que hacer un administrador. Sin preaviso, la Handy se paraba a mitad de servicio y nadie lo
// tenía preparado.

/** Desde cuánto antes de que caduque el enlace se avisa. */
export const PREAVISO_ENLACE_MS = 30 * 60_000;

/** `HH:MM` en la hora de este aparato. */
export function horaLocal(ms: number): string {
	const d = new Date(ms);
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * «Ahora» en la hora de la nube, que es la que pone `hastaMs` y la que decide cuándo deja de trabajar
 * la Handy. Un móvil personal puede llevar la hora mal puesta: sin corregirla, con 45 minutos de
 * retraso la banda no saldría antes del corte. `desfaseMs` es lo que hay que sumarle a la hora del
 * aparato para tener la de la nube (RELOJ-01, `reloj_desfase`, lo mismo que lee `AvisoReloj`); sin
 * medida, la del aparato tal cual.
 */
export function ahoraEnLaNube(ahoraMs: number, desfaseMs: number | null | undefined): number {
	return desfaseMs == null || !Number.isFinite(desfaseMs) ? ahoraMs : ahoraMs + desfaseMs;
}

/**
 * Lo que dice la banda, o `null` si todavía no toca (falta más de media hora) o no se sabe hasta
 * cuándo trabaja. Pasada la hora se sigue diciendo lo mismo hasta que la nube lo rechace, y entonces
 * lo que se ve es la espera con «Vincular de nuevo». `ahoraMs` es el de la nube (`ahoraEnLaNube`).
 */
export function textoAvisoEnlace(hastaMs: number | null, ahoraMs: number): string | null {
	if (hastaMs === null || hastaMs - ahoraMs > PREAVISO_ENLACE_MS) return null;
	return `Esta Handy deja de trabajar a las ${horaLocal(hastaMs)}. Pide en la Main que la vuelvan a vincular.`;
}
