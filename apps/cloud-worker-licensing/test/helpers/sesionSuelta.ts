// test/helpers/sesionSuelta.ts
//
// SEC-SESION · El doble de `middleware/sesionPersonal.ts` para un test que monta un router suelto.
//
// Las marcas de verdad miran la sesión personal en el TenantHub (`hubLocal`) y el enlace del aparato
// en la base central; un router suelto no tiene ni lo uno ni lo otro (su `tenantAuth` de mentira no
// pone rol ni enlace), y sin `app.onError` un rechazo que lanzara saldría como un 500. Este doble deja
// pasar con la persona que fije el test (por defecto, un Administrador) y con el enlace vigente, salvo
// que el test diga otra cosa; así se prueba lo que hace la ruta, no la sesión:
//
//     vi.mock("../src/middleware/sesionPersonal", () => import("./helpers/sesionSuelta"));
//     import { fijarPersona, fijarEnlace, restablecerSesionSuelta } from "./helpers/sesionSuelta";
//
// Exporta lo mismo que el módulo de verdad. Las guardas del lote (`guardasDeLaSesion`) no añaden nada:
// el lote lo aplica el doble del motor de cada test. Lo de verdad, con la sesión y el enlace, se prueba
// por la `app` entera (`sesionPersonal.test.ts`, `enlaceDeLaHandy.test.ts`).

import type { Context, MiddlewareHandler } from "hono";

import type { TxStep } from "../../src/durableObjects/tenantHub.types";
import { wireToCode } from "../../src/lib/errorCodes";
import { HubError } from "../../src/lib/errorHttp";
import { ADMINISTRADOR, cumple, permite, type Actor, type Exigencia } from "../../src/lib/permisos";

/** La persona que pone el doble si el test no fija otra. */
export const PERSONA_DE_PRUEBA: Actor = {
	idUsuario: "usuario-de-prueba",
	idTrabajador: null,
	rol: ADMINISTRADOR,
	permisos: [],
};

/** El token que «abre» el login con el doble puesto. */
export const TOKEN_DE_PRUEBA = "token-de-la-sesion-suelta";

let persona: Actor | null = PERSONA_DE_PRUEBA;
let enlaceVigente = true;

/** La persona con la que pasan las marcas; `null`, sin sesión (`sesion_caducada`). */
export function fijarPersona(p: Actor | null): void {
	persona = p;
}

/** Si el enlace del aparato está vigente; si no, las marcas que lo piden contestan `enlace_caducado`. */
export function fijarEnlace(vigente: boolean): void {
	enlaceVigente = vigente;
}

/** Vuelve a lo de por defecto: un Administrador y el enlace vigente. */
export function restablecerSesionSuelta(): void {
	persona = PERSONA_DE_PRUEBA;
	enlaceVigente = true;
}

function rechazar(c: Context, error: string): Response {
	return c.json({ ok: false, code: wireToCode(error, 403), error }, 403);
}

/** La Main pasa sin persona; lo demás, con la que haya fijado el test. */
function identificar(c: Context): Response | null {
	if (c.get("rol") === "tpv") return null;
	if (!enlaceVigente) return rechazar(c, "enlace_caducado");
	if (!persona) return rechazar(c, "sesion_caducada");
	c.set("actor", persona);
	return null;
}

export function conSesion(): MiddlewareHandler<any> {
	return async (c, next) => {
		const rechazo = identificar(c);
		if (rechazo) return rechazo;
		await next();
	};
}

export function conPermiso(codigo: string): MiddlewareHandler<any> {
	return async (c, next) => {
		const rechazo = identificar(c);
		if (rechazo) return rechazo;
		const a = c.get("actor") as Actor | undefined;
		if (a && !permite(a.rol, a.permisos, codigo)) return rechazar(c, "permiso_denegado");
		await next();
	};
}

export function soloAdministrador(): MiddlewareHandler<any> {
	return async (c, next) => {
		const rechazo = identificar(c);
		if (rechazo) return rechazo;
		const a = c.get("actor") as Actor | undefined;
		if (a && a.rol !== ADMINISTRADOR) return rechazar(c, "permiso_denegado");
		await next();
	};
}

export function sinSesion(_motivo: string, opciones: { sinEnlace?: boolean } = {}): MiddlewareHandler<any> {
	return async (c, next) => {
		if (!opciones.sinEnlace && c.get("rol") !== "tpv" && !enlaceVigente) return rechazar(c, "enlace_caducado");
		await next();
	};
}

/** Como `conSesion`, con lo que exija la ruta para esa petición (sin el RPC al TenantHub). */
export function conSesionFueraDelHub(exigencia: (c: Context) => Exigencia | null): MiddlewareHandler<any> {
	return async (c, next) => {
		const rechazo = identificar(c);
		if (rechazo) return rechazo;
		const a = c.get("actor") as Actor | undefined;
		const pide = exigencia(c);
		if (a && pide && !cumple(a, pide)) return rechazar(c, "permiso_denegado");
		await next();
	};
}

/** Lo que vuelve a mirar la guarda del lote; el doble no añade guardas (`guardasDeLaSesion`). */
export function exigirAdemas(_c: Context, _codigo: string): void {}

/** El enlace que el login le dice a la Handy: el del contexto, o su rechazo si el test lo da por vencido. */
export async function releerElEnlace(c: Context): Promise<Response | null> {
	if (c.get("rol") === "tpv" || enlaceVigente) return null;
	return rechazar(c, "enlace_caducado");
}

export function actor(c: Context): Actor {
	const a = c.get("actor") as Actor | undefined;
	if (!a) throw new HubError("permiso_denegado", 403);
	return a;
}

export async function abrirSesionPersonal(
	_c: Context,
	_registro: { idUsuario: string; sinPin: unknown; passwordHash: unknown },
): Promise<string> {
	return TOKEN_DE_PRUEBA;
}

export async function cerrarSesionPersonal(_c: Context): Promise<void> {}

export function guardasDeLaSesion(_c: Context): TxStep[] {
	return [];
}
