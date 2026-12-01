// src/domains/notificaciones/notificaciones.permisos.ts
//
// SEC-SESION (seguridad-8) · Qué avisos puede crear y resolver una Handy, y con qué permiso.
//
// Crear (`POST /v1/notificaciones`) y resolver (`POST /v1/notificaciones/resolver`) piden una persona
// con su sesión (`conSesion()`), pero qué se crea o qué se resuelve lo dice el cuerpo: el tipo, la
// clave. Así que el permiso se decide aquí, con el cuerpo ya leído, y es el mismo que exige en la Main
// la acción que emite ese aviso. Una Handy sólo emite avisos como efecto de una acción suya:
//
//   · `reserva_nueva`      al guardar una reserva nueva            (`reservas_save`, reservas.gestionar)
//   · `pedido_pendiente`   al crear un pedido a un proveedor       (`pedidos_proveedor_crear`, pedidos.gestionar)
//   · `tarea_asignada`     al crear una tarea o reasignarla        (`tareas_create_tarea`,
//                                                                   `tareas_set_asignaciones_tarea`, tareas.gestionar)
//   · `tarea_modificada`   al editar una tarea                     (`tareas_update_tarea`, tareas.gestionar)
//
// y sólo resuelve uno: el `pedido_pendiente:<id>` de un pedido que deja de estar en borrador
// (`pedidos_proveedor_cambiar_estado`, pedidos.gestionar). Lo sacan `crates/tpv-application/src/
// use_cases/{reservas,pedidos_proveedor,tareas}.rs`. Los demás (la licencia, el reloj, la caja, el
// stock negativo, los intentos de PIN, las reservas web, la bajada atascada, el descuadre…) los
// emiten y resuelven los jobs y los comandos de la Main, y a una Handy se le rechazan: si no, cualquiera
// con sesión fabricaría avisos «del sistema» o silenciaría los de verdad.
//
// Por lo mismo, de cada aviso se mira también lo que la Main pone fijo al emitirlo: la severidad, el
// título, a quién va, la acción, que no caduca y, donde no lleva un dato, el cuerpo y el payload. Si no,
// con el permiso de las reservas se mandaba un `reserva_nueva` rojo, para todos, titulado como un aviso
// de la licencia. Sólo queda libre lo que lleva el dato de la acción: el cuerpo de una reserva (quién y
// cuándo) o de una tarea (su título), el payload de una reserva (cuál y de qué día) y la persona a la que
// va una tarea. Una Handy de verdad manda exactamente eso (los mismos casos de uso); lo que no case es
// `permiso_denegado`.
//
// La clave de deduplicación también se mira: con la de otro aviso activo, crear lo reescribe (RI-12),
// así que un tipo sólo lleva la clave con la que lo emite la Main, y uno sin clave, ninguna.
//
// La Main (rol `tpv`) crea y resuelve lo suyo sin persona, como siempre.

import type { Context } from "hono";

import { wireToCode } from "../../lib/errorCodes";
import { permite } from "../../lib/permisos";
import { actor, exigirAdemas } from "../../middleware/sesionPersonal";
import type { NotificacionNormalizada } from "./notificaciones.commands";

/** El rol Administrador: a quien van los avisos de los administradores (`ADMIN_ROL_ID` en `tpv_domain`). */
export const ID_ROL_ADMINISTRADOR = "00000000-0000-7000-8000-000000000001";

/**
 * Un aviso que puede crear una Handy: con qué permiso, y lo que la Main pone fijo al emitirlo. Lo que
 * no se dice (`cuerpo` ausente, el valor de un destino `usuario`) es el dato de la acción.
 */
type AvisoDeLaHandy = {
	permiso: string;
	/** El prefijo de su clave de deduplicación (con algo detrás); `null`, sin clave. */
	clave: string | null;
	severidad: string;
	titulo: string;
	/** El cuerpo fijo; sin él, el que lleve el dato (quién y cuándo reserva, el título de la tarea). */
	cuerpo?: string;
	/** A quién va: al rol de los administradores, o a una persona (la que tiene la tarea). */
	destino: { tipo: "rol"; valor: string } | { tipo: "usuario" };
	accion: string;
	/** El payload: el de una reserva (`payload_del_aviso`: cuál y de qué día), o ninguno. */
	payload: "reserva" | null;
};

/** Los avisos que crea una Handy, por su tipo. */
export const AVISOS_DE_LA_HANDY: Readonly<Record<string, AvisoDeLaHandy>> = {
	reserva_nueva: {
		permiso: "reservas.gestionar",
		clave: null,
		severidad: "info",
		titulo: "Nueva reserva",
		destino: { tipo: "rol", valor: ID_ROL_ADMINISTRADOR },
		accion: "ver_reservas",
		payload: "reserva",
	},
	pedido_pendiente: {
		permiso: "pedidos.gestionar",
		clave: "pedido_pendiente:",
		severidad: "aviso",
		titulo: "Pedido pendiente de aprobar",
		cuerpo: "Hay un pedido de proveedor en borrador esperando revisión.",
		destino: { tipo: "rol", valor: ID_ROL_ADMINISTRADOR },
		accion: "ver_pedidos",
		payload: null,
	},
	tarea_asignada: {
		permiso: "tareas.gestionar",
		clave: null,
		severidad: "info",
		titulo: "Nueva tarea asignada",
		destino: { tipo: "usuario" },
		accion: "ver_tareas",
		payload: null,
	},
	tarea_modificada: {
		permiso: "tareas.gestionar",
		clave: null,
		severidad: "info",
		titulo: "Tu tarea fue modificada",
		destino: { tipo: "usuario" },
		accion: "ver_tareas",
		payload: null,
	},
};

/** Los avisos que resuelve una Handy, por el prefijo de su clave. */
export const RESUELVE_LA_HANDY: readonly { prefijo: string; permiso: string }[] = [
	{ prefijo: "pedido_pendiente:", permiso: "pedidos.gestionar" },
];

/** El payload de un aviso de reserva: un objeto con exactamente `id_reserva` y `dia_ymd`, de texto. */
function esPayloadDeReserva(payload: string | null): boolean {
	if (payload === null) return false;
	let valor: unknown;
	try {
		valor = JSON.parse(payload);
	} catch {
		return false;
	}
	if (valor === null || typeof valor !== "object" || Array.isArray(valor)) return false;
	const claves = Object.keys(valor).sort();
	return (
		claves.length === 2 &&
		claves[0] === "dia_ymd" &&
		claves[1] === "id_reserva" &&
		Object.values(valor).every((v) => typeof v === "string")
	);
}

/**
 * El permiso para crear este aviso (ya normalizado), o `null` si una Handy no puede crearlo: un tipo
 * que no es de la tabla, otra clave, o algo distinto de lo que la Main pone fijo.
 */
export function permisoParaCrear(nueva: NotificacionNormalizada): string | null {
	const aviso = Object.hasOwn(AVISOS_DE_LA_HANDY, nueva.tipo) ? AVISOS_DE_LA_HANDY[nueva.tipo] : undefined;
	if (!aviso) return null;
	const clave = nueva.clave_dedupe;
	const suClave =
		aviso.clave === null
			? clave === null
			: clave !== null && clave.length > aviso.clave.length && clave.startsWith(aviso.clave);
	const suDestino =
		aviso.destino.tipo === "rol"
			? nueva.destino_tipo === "rol" && nueva.destino_valor === aviso.destino.valor
			: nueva.destino_tipo === "usuario" && nueva.destino_valor !== null;
	const comoLaMain =
		suClave &&
		suDestino &&
		nueva.severidad === aviso.severidad &&
		nueva.titulo === aviso.titulo &&
		(aviso.cuerpo === undefined || nueva.cuerpo === aviso.cuerpo) &&
		nueva.accion === aviso.accion &&
		(aviso.payload === "reserva" ? esPayloadDeReserva(nueva.payload) : nueva.payload === null) &&
		nueva.expira_en === null;
	return comoLaMain ? aviso.permiso : null;
}

/** El permiso para resolver los avisos con esa clave, o `null` si una Handy no puede resolverlos. */
export function permisoParaResolver(clave: string): string | null {
	const regla = RESUELVE_LA_HANDY.find((r) => clave.startsWith(r.prefijo) && clave.length > r.prefijo.length);
	return regla?.permiso ?? null;
}

/**
 * Si la persona de la sesión puede hacer lo que pide `permiso` (`null`: nada que una Handy pueda
 * hacer): con el mismo criterio que `conPermiso` (`permite`), y apuntado para que la guarda del lote lo
 * vuelva a mirar (`exigirAdemas`). Devuelve el rechazo, o `null` si sigue. La Main pasa siempre.
 */
export function exigirPermisoDelAviso(c: Context, permiso: string | null): Response | null {
	if (c.get("rol") === "tpv") return null;
	const persona = actor(c);
	if (permiso === null || !permite(persona.rol, persona.permisos, permiso)) {
		return c.json({ ok: false, code: wireToCode("permiso_denegado", 403), error: "permiso_denegado" }, 403);
	}
	exigirAdemas(c, permiso);
	return null;
}
