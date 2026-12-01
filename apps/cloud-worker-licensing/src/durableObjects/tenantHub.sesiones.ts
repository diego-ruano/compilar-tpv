// src/durableObjects/tenantHub.sesiones.ts
//
// SEC-SESION · La sesión personal de las Handy, en el SQL del propio DO.
//
// El aparato (JWT y firma) dice qué Handy pregunta; la sesión personal dice QUIÉN está trabajando con
// ella. La abre el login de la Handy en la nube al acertar el PIN (o al tocar el nombre de quien entra
// sin PIN), y con ella la nube decide quién es y qué puede, leyendo el rol y los permisos de la base
// del negocio en cada petición (`middleware/sesionPersonal.ts`). La Main (rol `tpv`) no tiene: su
// login es local.
//
// La fila (`_Sesion_Personal`, una por aparato: el login siguiente pisa la anterior):
//   · `Device_Id`    el aparato del JWT firmado. El token solo no sirve: desde otro aparato no casa.
//   · `Token_Hash`   sha256 (hex) del token que lleva la cabecera `X-Sesion-Personal`; el token no
//                    se guarda nunca.
//   · `ID_Usuario`   la persona.
//   · `Pin_Huella`   sha256 de `Sin_PIN:Password_Hash` del registro con el que entró. Cambiar el PIN,
//                    o quitarle el «entra sin PIN», la cierra.
//   · `Creada_Ms`    cuándo entró: pasadas 12 h, se acaba (tope).
//   · `Usado_Ms`     su última petición: 15 min sin ninguna, se acaba (inactividad). Se apunta como
//                    mucho una vez por minuto, porque las filas escritas se facturan.
//
// Las horas son las del worker (`Date.now()`), nunca las de quien pregunta (`X-Client-Now`) ni un
// `'now'` del SQL, y la tabla no tiene DEFAULT de hora. No lleva claves foráneas: el
// `foreign_key_check` que sigue a cada migración tumbaría la base por una sesión huérfana.
//
// Como las demás tablas propias del DO (`_Main_Vigente`, `_Presupuesto_Escritura`), no es una
// migración: la crea quien escribe la primera fila (`abrirSesionPersonal`), y lo que sólo mira, cierra
// o purga pregunta antes si existe. Así preguntarle a un objeto no le deja nada escrito (replica-y-do-7).
// No se replica, ni va a las copias ni a los volcados (`esTablaDeNegocio` se salta lo que empieza por `_`).
//
// Una sesión que no vale por sí misma (inactiva, pasada de su tope, de un usuario que ya no está
// activo o con el PIN cambiado) se borra al encontrarla. Si lo que no casa es el token (no llega o
// es otro), se rechaza sin tocarla: puede ser la de la persona que ha entrado después en la misma
// Handy, o una cabecera inventada por quien tiene las credenciales del aparato (seguridad-5).
//
// ⚠️ Funciones libres y sin estado (SYNC-16): lo que hay que recordar está en la tabla.

import type { Actor } from "../lib/permisos";
import { sha256HexStr, timingSafeEqualHex } from "../server/utils/crypto";

/** 15 minutos sin ninguna petición y la sesión se acaba. */
export const INACTIVIDAD_MS = 15 * 60_000;
/** Y, en cualquier caso, a las 12 horas de entrar. */
export const TOPE_MS = 12 * 3_600_000;
/** Cada cuánto, como mucho, se apunta su uso. */
const APUNTAR_USO_CADA_MS = 60_000;

/** La forma de un token: 32 bytes en base64url, sin relleno. Lo demás no se busca. */
const FORMA_DEL_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Por qué no vale una sesión: el identificador del rechazo, que la ruta contesta con un 403. */
type MotivoDeSesion = "sesion_caducada" | "usuario_inactivo";

/**
 * El PIN con el que se ha comprobado la sesión, tal como está en `Usuarios` (`Sin_PIN` y `Password_Hash`):
 * el que casa con su huella. La guarda del lote exige que siga siendo ése (seguridad-6 y seguridad-7). No
 * sale del TenantHub: ni va en el actor, ni en la respuesta de `autorizarPersona`, ni se replica.
 */
export type PinComprobado = { sinPin: unknown; passwordHash: unknown };

/**
 * Lo que dice la comprobación: la persona (y, para la guarda del lote, el hash del token y el PIN con el
 * que se ha comprobado), o por qué no.
 */
export type SesionComprobada =
	| { ok: true; actor: Actor; tokenHash: string; pin: PinComprobado }
	| { ok: false; motivo: MotivoDeSesion };

function hayTabla(sql: SqlStorage): boolean {
	return (
		sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_Sesion_Personal';").toArray().length > 0
	);
}

function asegurarTabla(sql: SqlStorage): void {
	sql.exec(`
		CREATE TABLE IF NOT EXISTS _Sesion_Personal (
			Device_Id TEXT NOT NULL PRIMARY KEY,
			Token_Hash TEXT NOT NULL,
			ID_Usuario TEXT NOT NULL,
			Pin_Huella TEXT NOT NULL,
			Creada_Ms INTEGER NOT NULL,
			Usado_Ms INTEGER NOT NULL
		);
	`);
}

/** 32 bytes aleatorios en base64url, sin relleno. */
function nuevoToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * La huella del PIN de un usuario: sha256 de `Sin_PIN:Password_Hash` (seguridad-6). Al entrar se
 * calcula con el MISMO registro que se ha verificado, sin releerlo: un PIN cambiado mientras se
 * verificaba el anterior no puede quedar ligado a la sesión nueva. Con `Sin_PIN` dentro, quitarle a
 * alguien el «entra sin PIN» también cierra las sesiones que abrió tocando su nombre.
 */
export function huellaDelPin(sinPin: unknown, passwordHash: unknown): Promise<string> {
	return sha256HexStr(`${Number(sinPin) === 1 ? 1 : 0}:${String(passwordHash ?? "")}`);
}

/**
 * Abre la sesión personal de `idUsuario` en el aparato `deviceId`, pisando la que tuviera, y devuelve
 * su token: lo único que lo sabe es la respuesta del login. Es lo único que crea la tabla.
 */
export async function abrirSesionPersonal(
	sql: SqlStorage,
	p: { deviceId: string; idUsuario: string; huella: string; ahoraMs: number },
): Promise<string> {
	const token = nuevoToken();
	const tokenHash = await sha256HexStr(token);
	asegurarTabla(sql);
	sql.exec(
		`INSERT INTO _Sesion_Personal (Device_Id, Token_Hash, ID_Usuario, Pin_Huella, Creada_Ms, Usado_Ms)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?5)
		 ON CONFLICT(Device_Id) DO UPDATE SET
			Token_Hash = excluded.Token_Hash,
			ID_Usuario = excluded.ID_Usuario,
			Pin_Huella = excluded.Pin_Huella,
			Creada_Ms = excluded.Creada_Ms,
			Usado_Ms = excluded.Usado_Ms;`,
		p.deviceId,
		tokenHash,
		p.idUsuario,
		p.huella,
		p.ahoraMs,
	);
	return token;
}

type Fila = Record<string, unknown>;

/** La sesión del aparato y su usuario (con su rol y su ficha de trabajador), como están ahora. */
function leerSesion(sql: SqlStorage, deviceId: string): { sesion: Fila | undefined; usuario: Fila | undefined } {
	const sesion = sql
		.exec("SELECT Token_Hash, ID_Usuario, Pin_Huella, Creada_Ms, Usado_Ms FROM _Sesion_Personal WHERE Device_Id = ?1;", deviceId)
		.toArray()[0] as Fila | undefined;
	if (!sesion) return { sesion, usuario: undefined };
	const usuario = sql
		.exec(
			`SELECT u.Estado, u.Archivado_En, u.Requiere_Setup, u.Sin_PIN, u.Password_Hash, r.Nombre_Rol, r.ID_Rol,
			        (SELECT t.ID_Trabajador FROM Trabajadores t WHERE t.ID_Usuario = u.ID_Usuario) AS ID_Trabajador
			   FROM Usuarios u JOIN Roles r ON r.ID_Rol = u.ID_Rol
			  WHERE u.ID_Usuario = ?1;`,
			String(sesion.ID_Usuario ?? ""),
		)
		.toArray()[0] as Fila | undefined;
	return { sesion, usuario };
}

/** Se borra la sesión de ese aparato sólo si sigue siendo la de ese token: la siguiente no se toca. */
function borrarLaSuya(sql: SqlStorage, deviceId: string, tokenHash: string): void {
	sql.exec("DELETE FROM _Sesion_Personal WHERE Device_Id = ?1 AND Token_Hash = ?2;", deviceId, tokenHash);
}

/**
 * ¿Quién trabaja con el aparato `deviceId`, según el `token` de su cabecera? La persona, con su rol y
 * sus permisos de ahora, o por qué no vale:
 *
 *   · sin token, con uno que no tiene su forma, sin sesión en el aparato o con la de otro token:
 *     `sesion_caducada`, y la fila no se toca;
 *   · inactiva, pasada de su tope, de un usuario que ya no existe, con el setup pendiente o con el PIN
 *     cambiado: `sesion_caducada`, y se borra;
 *   · de un usuario desactivado o archivado: `usuario_inactivo` (la pantalla lo dice), y se borra.
 *
 * Si vale, apunta su uso (como mucho una vez por minuto).
 */
export async function comprobarSesionPersonal(
	sql: SqlStorage,
	p: { deviceId: string; token: string | null | undefined; ahoraMs: number },
): Promise<SesionComprobada> {
	const caducada: SesionComprobada = { ok: false, motivo: "sesion_caducada" };
	const token = p.token ?? "";
	if (!p.deviceId || !FORMA_DEL_TOKEN.test(token)) return caducada;
	if (!hayTabla(sql)) return caducada;

	const tokenHash = await sha256HexStr(token);
	// La huella del PIN de ahora pide otra espera: se calcula con lo que hay, y después se vuelve a leer
	// y se decide todo seguido, sin ninguna espera más. Si el PIN ha cambiado mientras tanto, es otra
	// huella. Lo que se borra se borra con su `Token_Hash`: si entretanto ha entrado otra persona, la
	// suya no se toca.
	const antes = leerSesion(sql, p.deviceId);
	if (!antes.sesion || !timingSafeEqualHex(tokenHash, String(antes.sesion.Token_Hash ?? ""))) return caducada;
	const pinAntes = antes.usuario ? `${antes.usuario.Sin_PIN}:${antes.usuario.Password_Hash}` : null;
	const huellaDeAhora = antes.usuario ? await huellaDelPin(antes.usuario.Sin_PIN, antes.usuario.Password_Hash) : null;

	if (!hayTabla(sql)) return caducada;
	const { sesion, usuario } = leerSesion(sql, p.deviceId);
	if (!sesion || !timingSafeEqualHex(tokenHash, String(sesion.Token_Hash ?? ""))) return caducada;
	const usadoMs = Number(sesion.Usado_Ms);
	const vencida =
		!Number.isFinite(usadoMs) ||
		p.ahoraMs - usadoMs > INACTIVIDAD_MS ||
		!(p.ahoraMs - Number(sesion.Creada_Ms) <= TOPE_MS);
	const mismoPin =
		usuario != null &&
		huellaDeAhora !== null &&
		`${usuario.Sin_PIN}:${usuario.Password_Hash}` === pinAntes &&
		timingSafeEqualHex(huellaDeAhora, String(sesion.Pin_Huella ?? ""));

	// Que el usuario ya no esté activo va antes que el tiempo: es lo que la pantalla tiene que decir.
	let motivo: MotivoDeSesion | null = null;
	if (!usuario) motivo = "sesion_caducada";
	else if (usuario.Estado !== "Activo" || usuario.Archivado_En != null) motivo = "usuario_inactivo";
	else if (vencida || Number(usuario.Requiere_Setup ?? 0) !== 0 || !mismoPin) motivo = "sesion_caducada";
	if (motivo) {
		borrarLaSuya(sql, p.deviceId, tokenHash);
		return { ok: false, motivo };
	}

	const permisos = sql
		.exec("SELECT Permiso FROM Roles_Permisos WHERE ID_Rol = ?1 ORDER BY Permiso;", String(usuario!.ID_Rol))
		.toArray()
		.map((f) => String((f as Record<string, unknown>).Permiso));
	if (p.ahoraMs - usadoMs >= APUNTAR_USO_CADA_MS) {
		sql.exec(
			"UPDATE _Sesion_Personal SET Usado_Ms = ?1 WHERE Device_Id = ?2 AND Token_Hash = ?3;",
			p.ahoraMs,
			p.deviceId,
			tokenHash,
		);
	}
	return {
		ok: true,
		tokenHash,
		// El de esta lectura, que es el de `pinAntes`: el que casa con la huella (`mismoPin`).
		pin: { sinPin: usuario!.Sin_PIN ?? null, passwordHash: usuario!.Password_Hash ?? null },
		actor: {
			idUsuario: String(sesion.ID_Usuario ?? ""),
			idTrabajador: usuario!.ID_Trabajador == null ? null : String(usuario!.ID_Trabajador),
			rol: String(usuario!.Nombre_Rol ?? ""),
			permisos,
		},
	};
}

/** El logout: cierra la sesión del aparato si es la de ese token. Sin ella, nada. */
export function cerrarSesionPersonal(sql: SqlStorage, deviceId: string, tokenHash: string): void {
	if (!hayTabla(sql)) return;
	borrarLaSuya(sql, deviceId, tokenHash);
}

/** La baja de un aparato (`revocarDispositivo`): su sesión, sea de quien sea. */
export function cerrarSesionesDelAparato(sql: SqlStorage, deviceId: string): void {
	if (!hayTabla(sql)) return;
	sql.exec("DELETE FROM _Sesion_Personal WHERE Device_Id = ?1;", deviceId);
}

/**
 * Todas, tras volver la base a un instante (`trasVolver`): la vuelta devuelve también las sesiones de
 * entonces, y una que se cerró después reviviría. Todos vuelven a entrar.
 */
export function cerrarTodasLasSesiones(sql: SqlStorage): void {
	if (!hayTabla(sql)) return;
	sql.exec("DELETE FROM _Sesion_Personal;");
}

/**
 * La purga de la alarma diaria (`alarma`): las que ya no valen por el tiempo, que ninguna petición
 * vendrá a borrar. Devuelve cuántas.
 */
export function purgarSesionesCaducadas(sql: SqlStorage, ahoraMs: number): number {
	if (!hayTabla(sql)) return 0;
	// Se cuentan las filas devueltas: `rowsWritten` suma también las entradas del índice.
	return sql
		.exec(
			"DELETE FROM _Sesion_Personal WHERE ?1 - Usado_Ms > ?2 OR ?1 - Creada_Ms > ?3 RETURNING Device_Id;",
			ahoraMs,
			INACTIVIDAD_MS,
			TOPE_MS,
		)
		.toArray().length;
}
