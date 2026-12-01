// src/middleware/sesionPersonal.ts
//
// SEC-SESION · Las marcas de las rutas: quién trabaja con la Handy y qué puede hacer.
//
// Una Handy necesita, además del aparato (JWT y firma, `tenantAuth`), una sesión personal: la abre el
// login en la nube al acertar el PIN (`POST /v1/login/login`) y viaja en la cabecera
// `X-Sesion-Personal`. La nube decide con ella quién es y qué puede, leyendo el rol y los permisos de
// la base del negocio en cada petición (`durableObjects/tenantHub.sesiones.ts`). Los gates de Rust se
// quedan, pero ya no son la única puerta. Para trabajar hace falta también que el enlace del aparato
// esté vigente (`middleware/enlace.ts`).
//
// Cada ruta lleva una marca, delante de leer el cuerpo (`cuerpo()`), como los vetos:
//
//   · `conSesion()`          una persona con su sesión personal válida.
//   · `conPermiso(codigo)`   y con esa capacidad del catálogo (`lib/permisos.ts`, como la Main).
//   · `soloAdministrador()`  y con el rol Administrador.
//   · `sinSesion(motivo)`    la ruta no pide persona (antes del login, del aparato…). A una Handy le
//                            exige el enlace igualmente; `{ sinEnlace: true }` sólo para cerrar la sesión,
//                            la telemetría y los interruptores.
//   · `conSesionFueraDelHub(exigencia)`  como `conSesion` con lo que exija la petición, para una ruta
//                            que se queda en el Worker (borrar una imagen): la persona se le pregunta
//                            al TenantHub por RPC (`autorizarPersona`).
//
// Las tres primeras sólo corren dentro del TenantHub (detrás de `tenantAuth, alHub`): fuera no hay
// sesión que mirar, y rechazan. `sinSesion` vale también en el Worker. La Main (rol `tpv`) pasa por
// todas sin persona; cualquier otro rol, también uno que falte, se trata como una Handy (falla
// cerrado). La persona queda en el contexto (`actor(c)`), y una escritura vuelve a comprobar su sesión
// y lo que exige la ruta dentro del lote (`guardasDeLaSesion`, que añade `apply`).
//
// Los rechazos son 403 con su identificador (`sesion_caducada`, `enlace_caducado`, `usuario_inactivo`,
// `permiso_denegado`), nunca 401: el 401 es del aparato, y el cliente lo trata como «renueva el token».

import type { Context, MiddlewareHandler } from "hono";

import { huellaDelPin, type PinComprobado } from "../durableObjects/tenantHub.sesiones";
import type { PersonaAutorizada } from "../durableObjects/tenantHub.rpc";
import type { SqlScalar, TxStep } from "../durableObjects/tenantHub.types";
import { wireToCode } from "../lib/errorCodes";
import { HubError } from "../lib/errorHttp";
import { hubDe } from "../lib/hub";
import { hubLocal } from "../lib/hubLocal";
import { respuestaNoDisponible } from "../lib/noDisponible";
import { ADMINISTRADOR, cumple, esPermisoConocido, permite, type Actor, type Exigencia } from "../lib/permisos";
import { sesionCaducada } from "../lib/rechazosDeSesion";
import { recortar } from "../lib/texto";
import { capturarError } from "../observability/errors";
import { sha256HexStr } from "../server/utils/crypto";
import { exigirEnlace } from "./enlace";

/** Donde viaja el token de la sesión personal. No entra en la firma del aparato: sin él no sirve. */
const CABECERA = "X-Sesion-Personal";

type Rechazo = "sesion_caducada" | "enlace_caducado" | "usuario_inactivo" | "permiso_denegado";

/** El rechazo como respuesta, como `soloLaMain`: así un router sin `onError` también contesta su 403. */
function rechazar(c: Context, error: Rechazo): Response {
	return c.json({ ok: false, code: wireToCode(error, 403), error }, 403);
}

/**
 * El enlace del aparato (`exigirEnlace`, que relee la fila antes de rechazar), o su rechazo. Lo demás
 * que lance (la base central que no atiende) sube al `onError`, que lo contesta como lo que es.
 */
async function rechazoDelEnlace(c: Context, opciones: { fresco?: boolean } = {}): Promise<Response | null> {
	try {
		await exigirEnlace(c, opciones);
		return null;
	} catch (e) {
		if (e instanceof HubError && e.code === "enlace_caducado") return rechazar(c, "enlace_caducado");
		throw e;
	}
}

/**
 * Deja en el contexto la persona de la sesión, o devuelve el rechazo. La Main pasa sin persona. Con
 * una persona ya identificada por otra marca de la misma cadena, no se vuelve a mirar.
 */
async function identificar(c: Context): Promise<Response | null> {
	if (c.get("rol") === "tpv") return null;
	if (c.get("actor")) return null;
	// El enlace primero: con él caducado, volver a entrar no arregla nada.
	const enlace = await rechazoDelEnlace(c);
	if (enlace) return enlace;
	// Fuera del TenantHub no hay sesión que mirar (`alHub` falta en el router): falla cerrado.
	const local = hubLocal(c.get("tenantId"));
	if (!local) return rechazar(c, "sesion_caducada");
	// Los errores de la base (restaurando, sin aprovisionar, migración fallida) suben como siempre.
	const sesion = await local.sesionPersonal(c.get("deviceId"), c.req.header(CABECERA) ?? null);
	if (!sesion.ok) return rechazar(c, sesion.motivo);
	c.set("actor", sesion.actor);
	c.set("sesionPersonalHash", sesion.tokenHash);
	c.set("sesionPersonalPin", sesion.pin);
	return null;
}

/** Apunta lo que exige la ruta, para que la guarda del lote lo vuelva a mirar. */
function exigir(c: Context, exigencia: Exigencia): void {
	c.set("exigencias", [...((c.get("exigencias") as Exigencia[] | undefined) ?? []), exigencia]);
}

/** Una persona con su sesión personal válida (y, en una Handy, el enlace vigente). */
export function conSesion(): MiddlewareHandler<any> {
	return async (c, next) => {
		const rechazo = await identificar(c);
		if (rechazo) return rechazo;
		await next();
	};
}

/**
 * `conSesion` y, además, la capacidad `codigo` del catálogo (`permite`, el criterio de la Main). Un
 * código que no es del catálogo no se deja ni declarar.
 */
export function conPermiso(codigo: string): MiddlewareHandler<any> {
	if (!esPermisoConocido(codigo)) throw new Error(`conPermiso: ${codigo} no es una capacidad del catálogo`);
	const exigencia: Exigencia = { permiso: codigo };
	return async (c, next) => {
		const rechazo = await identificar(c);
		if (rechazo) return rechazo;
		const persona = c.get("actor") as Actor | undefined;
		if (persona) {
			if (!permite(persona.rol, persona.permisos, codigo)) return rechazar(c, "permiso_denegado");
			exigir(c, exigencia);
		}
		await next();
	};
}

/** `conSesion` y, además, el rol Administrador. */
export function soloAdministrador(): MiddlewareHandler<any> {
	return async (c, next) => {
		const rechazo = await identificar(c);
		if (rechazo) return rechazo;
		const persona = c.get("actor") as Actor | undefined;
		if (persona) {
			if (persona.rol !== ADMINISTRADOR) return rechazar(c, "permiso_denegado");
			exigir(c, { administrador: true });
		}
		await next();
	};
}

/**
 * La ruta no pide persona: lo dice, con su `motivo`, para que se vea que no es un olvido. A una Handy le
 * exige el enlace vigente (no se trabaja ni se mira la plantilla desde casa); `sinEnlace` sólo para
 * cerrar la sesión, la telemetría y los interruptores. La Main pasa siempre. Vale en el Worker y en el
 * TenantHub.
 */
export function sinSesion(motivo: string, opciones: { sinEnlace?: boolean } = {}): MiddlewareHandler<any> {
	if (!recortar(motivo)) throw new Error("sinSesion: falta el motivo");
	return async (c, next) => {
		if (!opciones.sinEnlace) {
			const rechazo = await rechazoDelEnlace(c);
			if (rechazo) return rechazo;
		}
		await next();
	};
}

/**
 * SEC-SESION (9.2) · La marca de una ruta que pide persona y se queda en el Worker, fuera del TenantHub
 * (borrar una imagen: purga la caché del edge, que es del Worker). Como `conSesion`, con lo que exige la
 * ruta para esa petición (`exigencia(c)`: una capacidad del catálogo, ser Administrador, o `null`, sólo
 * la sesión), pero la persona se le pregunta al TenantHub del negocio por RPC (`autorizarPersona`), que
 * contesta el actor o el mismo rechazo que las demás marcas. El enlace del aparato se mira antes, aquí.
 * La Main pasa sin persona; cualquier otro rol, también uno que falte, se trata como una Handy.
 *
 * Si el TenantHub no puede atender, el 503 `external` de siempre (`hub_unavailable`, `hub_overloaded`),
 * nunca un rechazo de la sesión. La persona queda en el contexto (`actor(c)`).
 */
export function conSesionFueraDelHub(exigencia: (c: Context) => Exigencia | null): MiddlewareHandler<any> {
	return async (c, next) => {
		if (c.get("rol") === "tpv") {
			await next();
			return;
		}
		const enlace = await rechazoDelEnlace(c);
		if (enlace) return enlace;
		const pide = exigencia(c);
		const tenantId = c.get("tenantId");
		// Dentro del TenantHub (no debería: la ruta no lleva `alHub`), como las demás marcas, sin RPC.
		if (hubLocal(tenantId)) {
			const rechazo = await identificar(c);
			if (rechazo) return rechazo;
			const persona = c.get("actor") as Actor | undefined;
			if (!persona || (pide && !cumple(persona, pide))) return rechazar(c, "permiso_denegado");
			await next();
			return;
		}
		let r: PersonaAutorizada;
		try {
			r = await hubDe(c.env, tenantId).autorizarPersona(tenantId, c.get("deviceId"), c.req.header(CABECERA) ?? null, pide);
		} catch (e) {
			const fallo = (e ?? {}) as { overloaded?: unknown; retryable?: unknown };
			// Lo que la plataforma no da por pasajero puede ser algo que arreglar: a Sentry.
			if (fallo.overloaded !== true && fallo.retryable !== true) capturarError(e, "sesion.autorizar_persona");
			return respuestaNoDisponible(c, fallo.overloaded === true);
		}
		if (!r.ok) return c.json({ ok: false, code: wireToCode(r.error, r.status), error: r.error }, r.status as 403);
		c.set("actor", r.actor);
		await next();
	};
}

/**
 * SEC-SESION · Para una ruta cuya exigencia depende de lo que llega (guardar la ficha de un producto:
 * los precios, las existencias de un alta), lo que la ruta ha dado por bueno con los permisos de la
 * persona: la guarda del lote (`guardasDeLaSesion`) volverá a mirar también `codigo`, como lo que pide
 * su marca. Sin persona (la Main) no hace nada. Un código que no es del catálogo no se deja pedir.
 */
export function exigirAdemas(c: Context, codigo: string): void {
	if (!esPermisoConocido(codigo)) throw new Error(`exigirAdemas: ${codigo} no es una capacidad del catálogo`);
	if (!c.get("actor")) return;
	exigir(c, { permiso: codigo });
}

/**
 * SEC-SESION · Para el login de una Handy, que le dice hasta cuándo trabaja (`LoginOk.enlace_hasta_ms`,
 * el preaviso de la banda): el enlace de la fila de la base central tal como está AHORA, sin la caché de
 * un minuto de `tenantAuth`. Esa caché sólo se queda vieja cuando el enlace se alarga —al volver a
 * vincularla, que es justo lo que pide la banda—, y entonces el login contestaba la hora de antes: la
 * banda seguía avisando de un plazo que ya no era, toda la sesión, y llevaba a vincularla otra vez.
 *
 * Deja la hora leída en el contexto (`enlaceHastaMs`) y devuelve `null`; si ya no vale, el rechazo
 * `enlace_caducado`. La Main no tiene enlace. Una lectura de la central por login, y sólo tras acertar el
 * PIN: un intento fallido no la cuesta.
 */
export async function releerElEnlace(c: Context): Promise<Response | null> {
	if (c.get("rol") === "tpv") return null;
	return rechazoDelEnlace(c, { fresco: true });
}

/**
 * La persona de la sesión, para una ruta que la necesita (quién abre, quién finaliza, qué permisos
 * tiene). Sin ella es un error de programación —una ruta de la Handy pedida por la Main, o sin su
 * marca—, y se rechaza.
 */
export function actor(c: Context): Actor {
	const persona = c.get("actor") as Actor | undefined;
	if (!persona) throw new HubError("permiso_denegado", 403);
	return persona;
}

/**
 * El login: abre la sesión personal de la persona en el aparato de la petición y devuelve su token.
 * `registro` es el MISMO que se acaba de verificar, sin releerlo (seguridad-6): su huella del PIN
 * (`huellaDelPin`) es la que, si cambia, cierra la sesión. Sólo dentro del TenantHub.
 */
export async function abrirSesionPersonal(
	c: Context,
	registro: { idUsuario: string; sinPin: unknown; passwordHash: unknown },
): Promise<string> {
	const local = hubLocal(c.get("tenantId"));
	if (!local) throw new Error("abrirSesionPersonal: la ruta no se está ejecutando en el TenantHub de su negocio");
	const huella = await huellaDelPin(registro.sinPin, registro.passwordHash);
	return local.abrirSesionPersonal(c.get("deviceId"), registro.idUsuario, huella);
}

/**
 * El logout: cierra la sesión personal del aparato si es la de la cabecera. Sin cabecera, o con la de
 * otra (la persona que ha entrado después), no toca nada. Sólo dentro del TenantHub.
 */
export async function cerrarSesionPersonal(c: Context): Promise<void> {
	const local = hubLocal(c.get("tenantId"));
	if (!local) throw new Error("cerrarSesionPersonal: la ruta no se está ejecutando en el TenantHub de su negocio");
	const token = c.req.header(CABECERA);
	if (!token) return;
	await local.cerrarSesionPersonal(c.get("deviceId"), await sha256HexStr(token));
}

/**
 * Un valor leído de la base, como argumento de una sentencia. Lo que no es un escalar de SQL se pasa
 * como `NULL`, que no casa con lo guardado: la guarda falla cerrada.
 */
function valorSql(v: unknown): SqlScalar {
	if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
	if (typeof v === "bigint") return Number(v);
	return null;
}

/** Lo que exige la ruta, como paso `guard` de la persona `idUsuario`. */
function guardaDeLaExigencia(idUsuario: string, exigencia: Exigencia): TxStep {
	if ("permiso" in exigencia) {
		return {
			kind: "guard",
			sql: `SELECT EXISTS (
				SELECT 1 FROM Usuarios u JOIN Roles r ON r.ID_Rol = u.ID_Rol
				 WHERE u.ID_Usuario = ?1
				   AND (r.Nombre_Rol = ?2
				        OR EXISTS (SELECT 1 FROM Roles_Permisos p WHERE p.ID_Rol = u.ID_Rol AND p.Permiso = ?3))
			);`,
			args: [idUsuario, ADMINISTRADOR, exigencia.permiso],
			error: "permiso_denegado",
			status: 403,
		};
	}
	return {
		kind: "guard",
		sql: `SELECT EXISTS (
			SELECT 1 FROM Usuarios u JOIN Roles r ON r.ID_Rol = u.ID_Rol
			 WHERE u.ID_Usuario = ?1 AND r.Nombre_Rol = ?2
		);`,
		args: [idUsuario, ADMINISTRADOR],
		error: "permiso_denegado",
		status: 403,
	};
}

/**
 * SEC-SESION (seguridad-7) · Lo que `apply` (`lib/rutas.ts`) pone AL PRINCIPIO del lote de una
 * escritura hecha por una persona: entre la marca de la ruta y el lote hay esperas (el cuerpo, el turno
 * del log, la comprobación de la Main), y en ellas pueden entrar el logout de esa persona, el
 * `apply_lote` de la Main que la desactiva o le quita el permiso, o su PIN nuevo. Como manda SYNC-30, lo
 * que decide si la escritura entra se mira dentro del lote, en pasos `guard` que no se replican:
 *
 *   · que la sesión del aparato sigue siendo la de ese token y de esa persona, activa y sin archivar,
 *     y con el MISMO PIN con el que se comprobó (`Sin_PIN` y `Password_Hash`): cambiarle el PIN o
 *     quitarle «entra sin PIN» entre la marca y el lote cierra su sesión, y esta escritura ya no entra
 *     (si no, `sesion_caducada`). En el SQL no hay sha256 para comparar la huella: se compara lo que
 *     casaba con ella;
 *   · y lo que exige la ruta (`conPermiso`: el rol Administrador o la capacidad en `Roles_Permisos`;
 *     `soloAdministrador`: el rol), con `permiso_denegado`.
 *
 * Sin persona (la Main, o una ruta que no la pide) no añade nada. Con persona y sin el hash de su
 * token o sin el PIN comprobado, falla cerrado. Un paso `guard` no se replica, ni se guarda, ni sus
 * argumentos van a la telemetría.
 */
export function guardasDeLaSesion(c: Context): TxStep[] {
	const persona = c.get("actor") as Actor | undefined;
	if (!persona) return [];
	const tokenHash = c.get("sesionPersonalHash") as string | undefined;
	const pin = c.get("sesionPersonalPin") as PinComprobado | undefined;
	if (!tokenHash || !pin) throw sesionCaducada();
	return [
		{
			kind: "guard",
			sql: `SELECT EXISTS (
				SELECT 1 FROM _Sesion_Personal s JOIN Usuarios u ON u.ID_Usuario = s.ID_Usuario
				 WHERE s.Device_Id = ?1 AND s.Token_Hash = ?2 AND s.ID_Usuario = ?3
				   AND u.Estado = 'Activo' AND u.Archivado_En IS NULL AND COALESCE(u.Requiere_Setup, 0) = 0
				   AND u.Sin_PIN IS ?4 AND u.Password_Hash IS ?5
			);`,
			args: [c.get("deviceId"), tokenHash, persona.idUsuario, valorSql(pin.sinPin), valorSql(pin.passwordHash)],
			error: "sesion_caducada",
			status: 403,
		},
		...((c.get("exigencias") as Exigencia[] | undefined) ?? []).map((e) => guardaDeLaExigencia(persona.idUsuario, e)),
	];
}
