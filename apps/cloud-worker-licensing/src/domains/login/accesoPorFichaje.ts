// src/domains/login/accesoPorFichaje.ts
//
// RI-83 · SEC-SESION: quién puede entrar según lo que ha fichado hoy. Haber fichado la entrada deja
// entrar también después de la salida; la pausa de una jornada partida pide su segunda entrada, y
// entrar nunca ficha. El login de la Handy en la nube lo comprueba antes de abrir la sesión personal,
// igual que la Main (`tpv_domain::login::validar_acceso_por_fichaje`), con la misma frase y el código
// `validation`. Los dos lados recorren la misma tabla de casos, `crates/tpv-domain/src/acceso_fichaje_casos.json`
// (`test/accesoPorFichaje.test.ts`): un criterio nuevo es un caso nuevo ahí.
//
// Va fuera de `login.queries.ts` porque no lee la base: decide con el estado que ya se ha leído.

import type { PunchStatus } from "@tpv/contracts";

/** Lo que cuenta del fichaje de la jornada, con los nombres de la tabla de casos. */
export type EstadoDelFichaje = {
	/** La primera parte tiene su entrada. */
	entrada_1: boolean;
	/** La primera parte tiene su salida. */
	salida_1: boolean;
	/** La jornada está marcada como partida. */
	turno_partido: boolean;
	/** La segunda parte tiene su entrada. */
	entrada_2: boolean;
};

/** El estado de la jornada (`punchStatus`) como lo lee la regla, igual que `acceso_por_fichaje` en la Main. */
export function estadoDelFichaje(estado: PunchStatus): EstadoDelFichaje {
	const primera = estado.partes.find((p) => p.parte === 1);
	const segunda = estado.partes.find((p) => p.parte === 2);
	return {
		entrada_1: primera?.entrada != null,
		salida_1: primera?.salida != null,
		turno_partido: estado.turno_partido === 1,
		entrada_2: segunda?.entrada != null,
	};
}

/** ¿Puede entrar? `null` si sí; si no, la frase con la que se rechaza. */
export function validarAccesoPorFichaje(e: EstadoDelFichaje): string | null {
	if (!e.entrada_1) return "Debes fichar entrada antes de entrar";
	if (e.turno_partido && e.salida_1 && !e.entrada_2) return "Debes fichar la segunda entrada antes de entrar";
	return null;
}
