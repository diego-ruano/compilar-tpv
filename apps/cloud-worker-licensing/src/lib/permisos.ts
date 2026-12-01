// src/lib/permisos.ts
//
// SEC-SESION · Qué puede hacer la persona de una sesión personal de la Handy, con el mismo criterio que
// la Main (`tpv_domain::permisos::permite`): los roles conceden capacidades del catálogo, el
// Administrador las tiene todas, y una capacidad que no está en el catálogo no la tiene nadie, tampoco
// el Administrador (falla cerrado ante un código mal escrito).
//
// El catálogo es el de la Main, leído de su tabla compartida (`crates/tpv-domain/src/permisos_catalogo.json`):
// un test de Rust comprueba que dice lo mismo que `CATALOGO`, y `test/permisosComoLaMain.test.ts`,
// que aquí se decide igual.

import catalogo from "../../../../crates/tpv-domain/src/permisos_catalogo.json";

/** El rol que tiene todas las capacidades del catálogo (`tpv_domain::permisos::ADMIN`). */
export const ADMINISTRADOR = "Administrador";

const CONOCIDOS: ReadonlySet<string> = new Set(catalogo.map((p) => p.codigo));

/**
 * La persona de una sesión personal de la Handy, leída de la base del negocio al comprobar su sesión
 * (`durableObjects/tenantHub.sesiones.ts`). Nunca sale de lo que manda el cliente.
 */
export type Actor = {
	idUsuario: string;
	idTrabajador: string | null;
	/** `Roles.Nombre_Rol` del usuario. */
	rol: string;
	/** Lo que su rol tiene concedido en `Roles_Permisos`. */
	permisos: string[];
};

/**
 * Lo que una ruta exige a la persona además de la sesión: una capacidad del catálogo (`conPermiso`) o
 * ser Administrador (`soloAdministrador`). La vuelve a mirar la guarda del lote (`guardasDeLaSesion`).
 */
export type Exigencia = { permiso: string } | { administrador: true };

/** ¿Es una capacidad del catálogo? */
export function esPermisoConocido(codigo: string): boolean {
	return CONOCIDOS.has(codigo);
}

/** `tpv_domain::permisos::permite`: el rol, lo que tiene concedido y la capacidad que se pide. */
export function permite(rol: string, concedidos: readonly string[], permiso: string): boolean {
	return CONOCIDOS.has(permiso) && (rol === ADMINISTRADOR || concedidos.includes(permiso));
}

/** ¿Cumple la persona lo que exige la ruta? */
export function cumple(actor: Actor, exigencia: Exigencia): boolean {
	return "permiso" in exigencia ? permite(actor.rol, actor.permisos, exigencia.permiso) : actor.rol === ADMINISTRADOR;
}
