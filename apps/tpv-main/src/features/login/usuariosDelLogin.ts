// src/features/login/usuariosDelLogin.ts
//
// SEC-SESION · La última lista de usuarios que ha leído el login, con el modo y el vínculo en que se
// leyó. Volver al login —cerrar sesión, la inactividad, una sesión que la nube da por caducada— monta
// la pantalla de nuevo: con la lista de antes ya pintada, y releída detrás, no parpadea un «Cargando
// usuarios...» (la regla de no sustituir lo que hay por «Cargando» al releer).
//
// La de otro modo o de otro vínculo no se enseña: la Handy vinculada de nuevo puede ser de otro negocio.
// Y se olvida en cada cambio de contexto (`limpiarSesionLocal`: vincular de nuevo, desvincular, activar
// en otro equipo; y cambiar de modo, `useModoDispositivo`): en la Main la generación del vínculo no se
// mueve nunca, y restablecer el equipo y activarlo con otro negocio enseñaba la plantilla del anterior.

import type { UserListItem } from "@tpv/contracts";

import type { ModeStateValue } from "../../shared/stores/useMode";

type Lista = { modo: ModeStateValue; generacion: number; usuarios: UserListItem[] };

let anterior: Lista | null = null;
/** Cuántas veces se ha olvidado: una lectura que salió antes de un cambio de contexto no se apunta. */
let olvidos = 0;

/** La lista de antes, si es de este modo y de este vínculo (generación del servicio de la Handy). */
export function usuariosDeAntes(modo: ModeStateValue, generacion: number): UserListItem[] | null {
	return anterior && anterior.modo === modo && anterior.generacion === generacion ? anterior.usuarios : null;
}

/**
 * Antes de leer la lista, con el modo y el vínculo de ahora: devuelve con qué apuntarla cuando llegue.
 * Si entretanto el equipo cambia de contexto, lo que llegue era del de antes y no se apunta.
 */
export function apuntarUsuariosAlLlegar(modo: ModeStateValue, generacion: number): (usuarios: UserListItem[]) => void {
	const desde = olvidos;
	return (usuarios) => {
		if (olvidos === desde) anterior = { modo, generacion, usuarios };
	};
}

/** El equipo ha cambiado de contexto (o un test pinta el login con otra lista): la de antes ya no vale. */
export function olvidarUsuariosDelLogin(): void {
	anterior = null;
	olvidos += 1;
}
