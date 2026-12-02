// src/domains/login/login.routes.ts

import { Hono } from "hono";

import { parseClientNow } from "../../durableObjects/tenantHub.tiempo";
import type { Env } from "../../env";
import { enSegundoPlano } from "../../lib/enSegundoPlano";
import { diaDeInstante } from "../../lib/fechas";
import { HubError } from "../../lib/hub";
import { conLaHoraDeQuienPregunta, tenantQuery } from "../../lib/tenantClient";
import { soloLaMain, tenantAuth, type TenantVars } from "../../middleware/tenant";
import { abrirSesionPersonal, cerrarSesionPersonal, releerElEnlace, sinSesion } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";
import { getDb } from "../../server/db";
import { horaDelNegocio } from "../reservas_web/horaDelNegocio";

import { estadoDelFichaje, validarAccesoPorFichaje } from "./accesoPorFichaje";
import * as cmd from "./login.commands";
import { verifyPin } from "./login.crypto";
import * as q from "./login.queries";
import * as S from "./login.schemas";
import { solicitarCodigoPin, verificarCodigoPin } from "./recuperarPin";
import {
	confirmarCambioCorreo,
	estadoCorreoRecuperacion,
	solicitarCambioCorreo,
	usarCorreoDeLaCompra,
} from "./correoRecuperacion";
import { badRequest } from "../../server/utils/response";
import { cuerpo } from "../../lib/validacion";
import { apply, parseId } from "../../lib/rutas";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const loginRoutes = new Hono<Ctx>();

loginRoutes.use("*", tenantAuth, alHub);

// Verifica el PIN; si es incorrecto (o el hash esta mal formado) devuelve un 401 con el
// mensaje, en vez de dejar que el throw caiga al onError como 500 internal_error.
async function ensurePin(
	c: any,
	pin: string,
	hash: string,
): Promise<Response | null> {
	try {
		await verifyPin(pin, hash);
		return null;
	} catch (e: any) {
		return c.json({ error: String(e?.message || "PIN incorrecto") }, 401);
	}
}

// SEC-SESION: lo que la Handy pide antes de entrar no pide persona (`sinSesion`), pero sí el enlace
// del aparato (seguridad-4): con él caducado, desde casa no se ve la plantilla ni quién ha fichado.

loginRoutes.get("/users", sinSesion("la pantalla de entrar elige quién entra antes del login"), async (c) =>
	c.json(await tenantQuery(c, (db) => q.listLoginUsers(db))),
);

/**
 * ¿Entra sin PIN (`Usuarios.Sin_PIN = 1`)? Entonces ni se comprueba el PIN ni se mira el freno: no
 * hay secreto que adivinar, y un bloqueo que le quedara de antes le dejaría fuera. Igual en la Main
 * (`comprobar_pin` de `tpv-infra-sqlite/src/login.rs`).
 */
function entraSinPin(record: any): boolean {
	return Number(record?.sin_pin) === 1;
}

/**
 * AUD-24: un usuario que en la nube aún tiene el setup inicial pendiente no entra ni ficha en la
 * Handy. Su PIN aquí es todavía el de la siembra (`sembrarAdminInicial`), que es público: el
 * que se elige en la Main sube por el outbox, con `Requiere_Setup = 0`, y puede tardar (la Main sin
 * red, o con la réplica apagada) mientras ya hay una Handy vinculada. Se mira antes que el PIN y
 * que el freno: no hay nada que verificar contra el PIN de la siembra.
 */
function setupPendiente(c: any, record: any): Response | null {
	if (Number(record?.requiere_setup) !== 1) return null;
	return c.json({ error: "setup_inicial_pendiente" }, 409);
}

/**
 * RI-83 en la nube (SEC-SESION): ¿puede entrar con lo que ha fichado hoy? `null` si sí; si no, la frase
 * de la Main (`accesoPorFichaje.ts`).
 *
 * «Hoy» es el del negocio con el reloj del worker (seguridad-3), no el de `X-Client-Now`: con ésa, una
 * Handy que dijera que aún es ayer entraría con el fichaje de ayer. Se lee como el estado que enseña la
 * pantalla de entrar (`punchStatus`: la jornada en curso, o la de hoy), y la hora fijada a mano va por
 * encima de la de quien pregunta (`conLaHoraDeQuienPregunta`, la de la agenda de reservas web).
 */
async function accesoPorFichaje(c: any, idUsuario: string): Promise<string | null> {
	const estado = await tenantQuery(c, async (db) =>
		q.punchStatus(conLaHoraDeQuienPregunta(db, await horaDelNegocio(db, Date.now())), idUsuario),
	);
	return validarAccesoPorFichaje(estadoDelFichaje(estado));
}

// SEC-SESION: el enlace del aparato se mira en la marca, antes de buscar al usuario y de gastar un
// intento del freno: con él caducado no hay nada que probar.
loginRoutes.post("/login", sinSesion("el login es lo que abre la sesión personal"), cuerpo(S.loginUserSchema), async (c) => {
	const datos = c.req.valid("json");
	const record = await tenantQuery(c, (db) =>
		q.getLoginRecord(db, datos.id_usuario),
	);
	if (!record) return c.json({ error: "Usuario no encontrado" }, 404);
	const pendiente = setupPendiente(c, record);
	if (pendiente) return pendiente;
	if (!entraSinPin(record)) {
		// LOGIN-01: bloqueo por intentos fallidos (anti brute-force). AUD-05: el intento se reserva
		// ANTES de verificar el PIN; sin reserva no se verifica nada.
		const reserva = await tenantQuery(c, (db) =>
			q.reservarIntento(db, datos.id_usuario),
		);
		if (!reserva.concedido) {
			return c.json({ error: `Demasiados intentos fallidos. Prueba de nuevo en ${reserva.segundos} s.` }, 429);
		}
		const badPin = await ensurePin(c, datos.pin, String(record.password_hash));
		// El fallo ya está contado: es el intento reservado.
		if (badPin) return badPin;
		await tenantQuery(c, (db) => q.throttleReset(db, datos.id_usuario, reserva.bloqueadoHastaMs));
	}
	// RI-83, después del PIN como en la Main: sin haber fichado hoy no se entra, y la Handy no lo puede
	// saltar mintiendo con la hora. El mismo código y la misma frase que la Main.
	const sinFichar = await accesoPorFichaje(c, datos.id_usuario);
	if (sinFichar) return c.json({ ok: false, code: "validation", error: sinFichar, message: sinFichar }, 400);
	const ok = await tenantQuery(c, (db) =>
		q.loginOk(db, datos.id_usuario),
	);
	if (!ok) return c.json(null);
	// SEC-SESION: hasta cuándo trabaja esta Handy, de su fila de la central SIN la caché de un minuto
	// (`releerElEnlace`): recién vuelta a vincular, la caché todavía diría el plazo de antes.
	const enlace = await releerElEnlace(c);
	if (enlace) return enlace;
	// SEC-SESION: la sesión personal de la Handy, con la huella del registro que se acaba de verificar
	// (no se relee). La Main no tiene: su login es local.
	const sesion = c.get("rol") === "handy"
		? {
			token: await abrirSesionPersonal(c, {
				idUsuario: ok.id_usuario,
				sinPin: record.sin_pin,
				passwordHash: record.password_hash,
			}),
		}
		: null;
	// Y hasta cuándo trabaja, la hora recién leída, para que avise antes de que venza. La Main no tiene
	// enlace.
	return c.json({
		...ok,
		enlace_hasta_ms: c.get("rol") === "tpv" ? null : (c.get("enlaceHastaMs") ?? null),
		...(sesion ? { sesion_personal: sesion } : {}),
	});
});

// SEC-SESION (seguridad-5): cierra la sesión personal del aparato si es la de la cabecera; la de quien
// haya entrado después no se toca. Contesta 200 aunque no hubiera ninguna. No pide el enlace: cerrar
// la sesión tiene que poder hacerse siempre.
loginRoutes.post("/logout", sinSesion("cerrar la sesión personal", { sinEnlace: true }), async (c) => {
	await cerrarSesionPersonal(c);
	return c.json({ ok: true });
});

loginRoutes.get("/:id/punch-status", sinSesion("la pantalla de entrar enseña el fichaje antes del login"), async (c) => {
	const id = parseId(c.req.param("id"));
	if (id == null) return badRequest(c, "id_usuario_invalido");
	return c.json(await tenantQuery(c, (db) => q.punchStatus(db, id)));
});

/** El día de la hora local de quien pide, o el `missing_client_now` del DO si no la manda bien. */
function diaDeQuienPide(c: any): string {
	const ahora = parseClientNow(c.req.header("X-Client-Now"));
	const dia = ahora === null ? null : diaDeInstante(ahora);
	if (dia === null) throw new HubError("missing_client_now", 400);
	return dia;
}

// SEC-SESION (9.8): aquí estaba `POST /turno-partido`, que cambiaba la casilla del turno partido sin
// PIN, con el usuario del cuerpo: cualquier aparato se la marcaba a cualquiera. Va en `/punch`, con el
// PIN, su freno y el enlace, y sola (sin `tipo`) cuando ya no queda fichaje que la lleve.

/**
 * La casilla de un fichaje que no trae `tipo`. El schema no deja pasar uno sin fichaje ni casilla; si
 * llegara, se rechaza en vez de escribir una casilla que nadie ha pedido.
 */
function casillaPedida(partido: boolean | null): boolean {
	if (partido === null) throw new HubError("validation_error", 400);
	return partido;
}

// REV-06: aquí vivía `POST /complete-initial-setup`, que elegía el PIN inicial DESDE la nube
// verificando el PIN anterior. Se ha retirado, y su ausencia es la corrección:
//   · Verificaba un PIN **sin el bloqueo por intentos de LOGIN-01**, que sí tienen `/login` y
//     `/punch`. Un PIN son cuatro cifras: diez mil combinaciones, ningún freno, y al acertar se le
//     cambiaban PIN y correo a cualquier usuario activo, administrador incluido. Hacía falta una
//     Handy vinculada (`tenantAuth` exige device-proof), que es exactamente a quien SEC-01 dice
//     proteger contra esto.
//   · Y tampoco miraba `Requiere_Setup`, que en la Main es el ÚNICO cerrojo (allí el PIN ni se
//     comprueba: en el primer arranque no hay ninguno que confirmar). O sea que las dos
//     implementaciones del mismo comando tenían el cerrojo cambiado: cada una la mitad de la otra.
//   · No cubría ningún caso real. El setup lo hace la Main contra su SQLite y el resultado sube
//     por el outbox; la Handy no entra nunca a este flujo, porque una Main con el setup pendiente
//     no pasa de su propia pantalla de setup y por tanto no llega a Configuración ni puede
//     vincular ninguna Handy.
// Es la misma decisión que `cobro_solo_en_main`, `soloLaMainEscribeCaja` y `fiscalSoloMain`: quien
// tiene autoridad sobre esa fila es la Main, así que la nube no ofrece un segundo camino hacia ella.
// Lo vigila `test/pinSiempreConFreno.test.ts`, que además exige el freno a toda ruta que mire un PIN.
//
// AUD-24: y aquí estaba `POST /sync-initial-setup`, la subida directa a la base del negocio del PIN
// que eligiera la Main en su setup. No miraba `Requiere_Setup`: firmada como la Main, cambiaba en la
// nube el PIN de cualquier usuario, también el del administrador con el setup hecho, sin pasar por el
// motor del hub, y la Main no se enteraba. Sobraba: el `UPDATE` del setup local sube por el outbox
// como cualquier escritura de la Main, y la Main ya no la llamaba. Se ha retirado; lo vigilan el
// mismo test y `test/setupInicialPendiente.test.ts`. Mientras ese `UPDATE` no llega,
// `setupPendiente` no deja entrar ni fichar en la Handy con el PIN de la siembra.

// ── Recuperar el PIN de un administrador (LOGIN-07) ─────────────────────────────────────────
// Sólo desde la Main: el PIN que se recupera vive en su base local, y que la petición vaya firmada
// con la clave de ESE equipo es la mitad de la prueba (la otra mitad es el buzón). La lógica y sus
// porqués están en `recuperarPin.ts`.

// Es el MIDDLEWARE compartido y no una comprobacion dentro del handler: tiene que decidir antes de
// que `cuerpo(...)` --que tambien es middleware-- lea y valide el cuerpo, o una Handy se llevaria un
// 400 describiendole el schema en vez de su 403 (ARQ-06). El `message` ya no se escribe aqui: sale
// de `MENSAJES` por `completarErrores`, que es donde viven las frases.
const soloLaMainRecupera = soloLaMain("recuperacion_solo_en_main", 403);

/** Para los avisos por correo, que no pueden retener la respuesta. */
function diferirEn(c: any): (p: Promise<unknown>) => void {
	return (promesa) => enSegundoPlano(c, promesa);
}

loginRoutes.post(
	"/recuperar-pin/solicitar",
	soloLaMainRecupera,
	cuerpo(S.solicitarCodigoPinSchema),
	async (c) => {
		const datos = c.req.valid("json");

		const db = getDb(c.env);

		const r = await solicitarCodigoPin(db, c.env, {
			tenantId: c.get("tenantId"),
			deviceId: c.get("deviceId"),
			licHash: c.get("licHash"),
			idUsuario: datos.id_usuario,
			ahora: Date.now(),
		});
		return c.json(r.body, r.status);
	},
);

loginRoutes.post(
	"/recuperar-pin/verificar",
	soloLaMainRecupera,
	cuerpo(S.verificarCodigoPinSchema),
	async (c) => {
		const datos = c.req.valid("json");

		const db = getDb(c.env);

		const r = await verificarCodigoPin(
			db,
			c.env,
			{
				tenantId: c.get("tenantId"),
				deviceId: c.get("deviceId"),
				licHash: c.get("licHash"),
				idUsuario: datos.id_usuario,
				codigo: datos.codigo,
				ahora: Date.now(),
			},
			diferirEn(c),
		);
		return c.json(r.body, r.status);
	},
);

// ── Correo de recuperación (LOGIN-08) ───────────────────────────────────────────────────────
// A dónde llegan los códigos de recuperar el PIN. Que quien lo cambia sea administrador lo exige la
// Main (sesión); aquí cuenta el código enviado al correo nuevo y el aviso al anterior. Ver
// `correoRecuperacion.ts`.

function contextoCorreo(c: any) {
	return {
		tenantId: c.get("tenantId") as string,
		deviceId: c.get("deviceId") as string,
		licHash: c.get("licHash") as string,
		ahora: Date.now(),
	};
}

loginRoutes.post("/correo-recuperacion/estado", soloLaMainRecupera, async (c) => {
	const db = getDb(c.env);

	const r = await estadoCorreoRecuperacion(db, contextoCorreo(c));
	return c.json(r.body, r.status);
});

loginRoutes.post(
	"/correo-recuperacion/solicitar",
	soloLaMainRecupera,
	cuerpo(S.solicitarCambioCorreoSchema),
	async (c) => {
		const datos = c.req.valid("json");

		const db = getDb(c.env);

		const r = await solicitarCambioCorreo(db, c.env, { ...contextoCorreo(c), correo: datos.correo });
		return c.json(r.body, r.status);
	},
);

loginRoutes.post(
	"/correo-recuperacion/confirmar",
	soloLaMainRecupera,
	cuerpo(S.confirmarCambioCorreoSchema),
	async (c) => {
		const datos = c.req.valid("json");

		const db = getDb(c.env);

		const r = await confirmarCambioCorreo(
			db,
			c.env,
			{ ...contextoCorreo(c), codigo: datos.codigo },
			diferirEn(c),
		);
		return c.json(r.body, r.status);
	},
);

loginRoutes.post("/correo-recuperacion/usar-el-de-la-compra", soloLaMainRecupera, async (c) => {
	const db = getDb(c.env);

	const r = await usarCorreoDeLaCompra(db, c.env, contextoCorreo(c), diferirEn(c));
	return c.json(r.body, r.status);
});

// SEC-SESION: fichar es antes de entrar y no pide persona, pero sí el enlace: no se ficha desde casa.
loginRoutes.post("/punch", sinSesion("fichar es antes de entrar; lo protege el PIN con su freno"), cuerpo(S.punchSchema), async (c) => {
	const datos = c.req.valid("json");
	const record = await tenantQuery(c, (db) =>
		q.getLoginRecord(db, datos.id_usuario),
	);
	// La frase de la Main (`punch`), la misma que la de la guarda del lote (FK-FIRMAS), que cubre a
	// quien se borra o se retira entre esta lectura y el lote.
	if (!record) return c.json({ error: cmd.USUARIO_NO_ENCONTRADO }, 404);
	const pendiente = setupPendiente(c, record);
	if (pendiente) return pendiente;
	if (!entraSinPin(record)) {
		// LOGIN-01: el fichaje también verifica PIN → mismo throttle anti brute-force, con el
		// intento reservado antes de verificar (AUD-05).
		const reserva = await tenantQuery(c, (db) =>
			q.reservarIntento(db, datos.id_usuario),
		);
		if (!reserva.concedido) {
			return c.json({ error: `Demasiados intentos fallidos. Prueba de nuevo en ${reserva.segundos} s.` }, 429);
		}
		const badPin = await ensurePin(c, datos.pin, String(record.password_hash));
		// El fallo ya está contado: es el intento reservado.
		if (badPin) return badPin;
		await tenantQuery(c, (db) => q.throttleReset(db, datos.id_usuario, reserva.bloqueadoHastaMs));
	}

	// La fecha del fichaje. Sale de una consulta (`date('now','localtime')`) que `tenantQuery`
	// resuelve con la hora local de quien ficha (REV-03), que es la MISMA con la que el Durable
	// Object fija la `Hora_Entrada` de la fila. Antes la ponía la base, que corre en UTC: a las 00:30
	// se guardaba un fichaje fechado ayer con una hora de hoy — una fila que se contradice a sí
	// misma y que viaja así a la Main, al registro de jornada.
	//
	// TRAB-02, el control horario ha de ser VERAZ: por eso la petición ya **no lleva** fecha ni hora
	// — las llevó, y nadie las leía. Un valor del cuerpo es cualquier cosa; `X-Client-Now` es el
	// reloj del equipo que ficha, el mismo que en la Main escribe el fichaje, y llega con su
	// guardia de deriva.
	//
	// RI-05: la fecha del estado que se devuelve es la de la jornada fichada. Una entrada abre la de
	// hoy; una salida cierra la jornada en curso, que en un turno de noche empezó ayer.
	//
	// TRA-INC-04: lo que se lee aquí sólo construye el comando (qué parte, qué fichaje). Si el
	// fichaje toca lo deciden sus guardas dentro del lote (SYNC-30), con la frase de la Main; y el
	// reintento de uno que ya entró contesta lo guardado, con el día que se guardó.
	//
	// SEC-SESION (9.8): la casilla del turno partido (`turno_partido`) va en el mismo lote, delante de
	// esas guardas y en el día del fichaje: hoy en una entrada; en una salida, el de la jornada en curso.
	// Sin `tipo` es sólo la casilla, en el día de la jornada en curso o, sin ella, el de hoy de quien
	// ficha (`X-Client-Now`): sin esa hora no se cae al reloj de la base, que es UTC (cerca de la
	// medianoche, el día anterior), y se rechaza como el DO rechaza una escritura que pide «ahora» sin
	// ella (SYNC-04). Que no se pueda quitar con una segunda parte lo dice la guarda del lote, con la
	// frase de la Main; el reintento de una que ya entró contesta lo guardado, sin mirarla.
	const partido = datos.turno_partido;
	const leida = datos.tipo === "entrada"
		? await tenantQuery(c, async (db) => {
			const dia = await q.hoy(db);
			return { fecha: dia, parte: await q.parteSiguiente(db, datos.id_usuario, dia), abierto: null };
		})
		: await tenantQuery(c, async (db) => {
			const abierto = await q.getOpenPunch(db, datos.id_usuario);
			const dia = abierto?.fecha ?? (datos.tipo === null ? diaDeQuienPide(c) : await q.hoy(db));
			return { fecha: dia, parte: 0, abierto };
		});
	const r = await apply(
		c,
		datos.tipo === "entrada"
			? cmd.punchEntrada({
				id_usuario: datos.id_usuario,
				fecha: leida.fecha,
				parte: leida.parte,
				turno_partido: partido,
			})
			: datos.tipo === "salida"
				? cmd.punchSalida({
					id_usuario: datos.id_usuario,
					id_fichaje: leida.abierto?.id_fichaje ?? null,
					fecha: leida.fecha,
					turno_partido: partido,
				})
				: cmd.punchTurnoPartido({
					id_usuario: datos.id_usuario,
					turno_partido: casillaPedida(partido),
					fecha: leida.fecha,
				}),
	);
	const fecha = typeof r?.fecha === "string" ? r.fecha : leida.fecha;

	return c.json(
		await tenantQuery(c, (db) =>
			q.punchStatusForDate(db, datos.id_usuario, fecha),
		),
	);
});
