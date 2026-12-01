// src/shared/stores/useEnlaceHandy.ts
//
// SEC-SESION (9.14) · Hasta cuándo trabaja esta Handy: el enlace que le dio la vinculación, tal como lo
// dijo la nube en el último login (`LoginOk.enlace_hasta_ms`). Con él, la banda de `AvisoEnlace`
// avisa antes de que caduque, para que alguien la vuelva a vincular en la Main sin parar el servicio.
//
// Es del aparato, no de quien entró: sigue al cerrar la sesión (el login también lo avisa) y deja de
// valer con otro vínculo. Por eso se apunta con la generación del servicio de la Handy, que cambia al
// vincularla de nuevo (o al cambiar de modo): el vínculo nuevo trae su plazo en el siguiente login.

import { create } from "zustand";

import { useMainPresence } from "./useMainPresence";

type EnlaceHandy = {
	/** Epoch ms en que deja de trabajar; `null` si la nube no lo ha dicho (la Main no tiene enlace). */
	hastaMs: number | null;
	/** La generación del servicio de la Handy en la que se leyó. */
	generacion: number | null;
};

export const useEnlaceHandy = create<EnlaceHandy>(() => ({ hastaMs: null, generacion: null }));

/** Apunta el enlace que trae un login, con el vínculo de ahora. */
export function apuntarEnlace(hastaMs: number | null | undefined): void {
	useEnlaceHandy.setState({ hastaMs: hastaMs ?? null, generacion: useMainPresence.getState().generacion });
}

/** El plazo del enlace si es del vínculo de `generacion`; de otro vínculo, o sin saberlo, `null`. */
export function enlaceDelVinculo(enlace: EnlaceHandy, generacion: number): number | null {
	return enlace.generacion === generacion ? enlace.hastaMs : null;
}
