// src/domains/reservas_web/main.routes.ts
//
// Reservas desde la web (docs/estudios/reservas-web.md): lo que pide la Main. Todo por `tenantAuth`
// y sólo la Main (la configuración y la entrega son suyas), salvo `/avisos`, que también manda la
// Handy cuando cambia una reserva web.
//
//   POST /v1/reservas-web/clave → { ok, clave, codigo }: la clave pública del negocio (la crea si
//   no tiene) y la línea que se pega en su web.
//   POST /v1/reservas-web/pendientes → { ok, peticiones, hay_mas }: lo que la agenda tiene para la
//   Main (altas y cancelaciones), que pasa a entregado.
//   POST /v1/reservas-web/recogidas { resultados } → { ok, apuntadas }: cómo le ha ido con cada una.
//   POST /v1/reservas-web/avisos { id_aviso, id_reserva, tipo, … } → { ok, enviado }: el correo al
//   cliente por un cambio del restaurante (§5.7). 404 si la reserva aún no está en la nube: quien
//   lo manda lo repite más tarde.
//
// La Main pide las pendientes al conectar, al terminar una recuperación y cuando el `TenantHub` le
// manda `{"type":"reservas_web"}` (docs/estudios/reservas-web.md §5.4).

import { Hono } from "hono";

import type { Env } from "../../env";
import { soloLaMainVigente, tenantAuth, type TenantVars } from "../../middleware/tenant";
import { conPermiso } from "../../middleware/sesionPersonal";
import { alHub } from "../../lib/enElHub";
import { agendaDe } from "../../durableObjects/agendaWeb";
import { cuerpo } from "../../lib/validacion";
import { recortar } from "../../lib/texto";
import { capturarError } from "../../observability/errors";
import { getDb } from "../../server/db";
import { laCentralNoAtiende } from "../../server/central/sinLaCentral";
import { claveActivaDelNegocio, claveDelNegocio, codigoParaLaWeb, origenDelWidget } from "./claves";
import { enlaceDeCancelar, enviarCorreoReservaWeb, negocioDelCorreo } from "./correos";
import { avisoReservaWebSchema, recogidasSchema } from "./reservasWeb.schemas";
import { codigoDeReserva } from "../../durableObjects/agendaWeb.motor";
import { tenantQuery } from "../../lib/tenantClient";
import { sha256HexStr } from "../../server/utils/crypto";

type Ctx = { Bindings: Env; Variables: TenantVars };

export const reservasWebMainRoutes = new Hono<Ctx>();

reservasWebMainRoutes.use("*", tenantAuth);
// DO-04: `/avisos` es la única de estas rutas que lee la base del negocio (la reserva y los datos
// del negocio), así que se ejecuta dentro de su TenantHub: un viaje (`lib/enElHub.ts`). Desde allí
// pide el enlace a la agenda, lee la clave en la base central y manda el correo, igual que lo hacía
// el Worker. Las demás sólo tocan la base central y la agenda, y se quedan en el Worker.
reservasWebMainRoutes.use("/avisos", alHub);

reservasWebMainRoutes.post("/clave", soloLaMainVigente("forbidden_not_tpv", 403), async (c) => {
	const clave = await claveDelNegocio(getDb(c.env), c.get("tenantId"), Date.now());
	const codigo = codigoParaLaWeb(origenDelWidget(c.env, c.req.url), clave);
	return c.json({ ok: true, clave, codigo });
});

reservasWebMainRoutes.post("/pendientes", soloLaMainVigente("forbidden_not_tpv", 403), async (c) => {
	const tenantId = c.get("tenantId");
	return c.json(await agendaDe(c.env, tenantId).pendientes({ tenantId }));
});

reservasWebMainRoutes.post(
	"/recogidas",
	soloLaMainVigente("forbidden_not_tpv", 403),
	cuerpo(recogidasSchema),
	async (c) => {
		const tenantId = c.get("tenantId");
		const { resultados } = c.req.valid("json");
		return c.json(await agendaDe(c.env, tenantId).recogidas({ tenantId, resultados }));
	},
);

/**
 * El correo al cliente de una reserva web que el restaurante ha cambiado o cancelado. A quién lo
 * dice la nube, no el cuerpo: el cliente de esa reserva, y sólo si es una reserva web (acotado a
 * quién, como los pedidos con FABLE-C). Idempotente por `id_aviso`: repetirlo no manda otro.
 *
 * SEC-SESION: lo manda la Main desde su cola (sin persona) y la Handy al guardar o cancelar una
 * reserva, con la sesión de quien lo hace y su permiso, el de esas acciones: `reservas.gestionar`.
 */
reservasWebMainRoutes.post("/avisos", conPermiso("reservas.gestionar"), cuerpo(avisoReservaWebSchema), async (c) => {
	const tenantId = c.get("tenantId");
	const aviso = c.req.valid("json");
	const leido = await tenantQuery(c, async (db) => {
		const rs = await db.execute({
			sql: `SELECT R.Origen AS origen, R.Estado AS estado, R.Dia_YMD AS dia, R.Hora AS hora, R.Comensales AS personas,
			             M.Numero_Mesa AS mesa, C.ID_Cliente AS id_cliente, NULLIF(TRIM(C.Email), '') AS email
			      FROM Reservas R
			      LEFT JOIN Clientes C ON C.ID_Cliente = R.ID_Cliente
			      LEFT JOIN Mesas M ON M.ID_Mesa = R.ID_Mesa
			      WHERE R.ID_Reserva = ?1;`,
			args: [aviso.id_reserva],
		});
		const r: any = rs.rows?.[0];
		return r
			? {
					origen: String(r.origen),
					estado: String(r.estado),
					datos: { dia: String(r.dia), hora: String(r.hora), personas: Number(r.personas), mesa: typeof r.mesa === "string" ? r.mesa : null },
					idCliente: typeof r.id_cliente === "string" ? r.id_cliente : null,
					email: typeof r.email === "string" ? r.email : null,
					negocio: await negocioDelCorreo(db),
				}
			: null;
	});
	// Aún no ha subido (la Main lo hizo sin conexión, o su outbox va detrás): se repite más tarde.
	if (!leido) return c.json({ ok: false, error: "reserva_inexistente" }, 404);
	if (leido.origen !== "WEB") return c.json({ ok: false, error: "reserva_no_web" }, 409);
	// La nube aún tiene otro cliente en esa reserva (la Main lo cambió y no ha subido): escribirle al
	// de aquí sería contarle a otra persona la reserva. Se repite cuando esté al día.
	if (leido.idCliente !== aviso.id_cliente) return c.json({ ok: false, error: "reserva_no_al_dia" }, 404);
	// Lo mismo con su correo: si en la Main se corrigió y aún no ha subido, se escribiría al de antes.
	const huella = leido.email ? await sha256HexStr(recortar(leido.email).toLowerCase()) : null;
	if (huella !== aviso.huella_correo) return c.json({ ok: false, error: "reserva_no_al_dia" }, 404);
	// Sin correo no hay a quién decírselo: hecho.
	if (!leido.email) return c.json({ ok: true, enviado: false });

	let enlace: string | undefined;
	if (aviso.tipo === "modificada") {
		// Un cambio de una reserva que ya no está por venir (cancelada, sentada, terminada) está
		// superado: «así queda ahora» le haría creer al cliente que sigue en pie. Se descarta (409).
		if (leido.estado !== "PROXIMA") return c.json({ ok: false, error: "aviso_superado" }, 409);
		// La nube no tiene la reserva como dice el aviso: o el cambio aún no ha subido, o después hubo
		// otro (una Handy) cuyo correo ya salió. En los dos casos, esperar: si es lo primero, saldrá
		// cuando suba; si es lo segundo, la Main lo verá superado al ver su copia y lo descartará.
		const d = leido.datos;
		if (d.dia !== aviso.dia_ymd || d.hora !== aviso.hora || d.personas !== aviso.personas || d.mesa !== aviso.mesa) {
			return c.json({ ok: false, error: "reserva_no_al_dia" }, 404);
		}
		// Un enlace de cancelar nuevo para este correo, que valga hasta la hora nueva. Y si el cliente
		// ya la canceló desde el suyo (la Main aún no lo tiene), también está superado. Sin la agenda no
		// se sabe: se repite más tarde, que el cambio ya está hecho.
		let agenda;
		try {
			agenda = await agendaDe(c.env, tenantId).enlaceParaUnCambio({
				tenantId,
				id_reserva: aviso.id_reserva,
				dia: aviso.dia_ymd,
				hora: aviso.hora,
			});
		} catch (e: any) {
			console.warn("[reservas-web] la agenda no responde para el aviso:", String(e?.message || e));
			return c.json({ ok: false, error: "agenda_no_disponible" }, 503);
		}
		if (agenda.canceladaPorElCliente) return c.json({ ok: false, error: "aviso_superado" }, 409);
		// La clave del negocio, para el enlace. Si la central no puede atender, sube a su 503
		// (`server/central/sinLaCentral.ts`) y se repite más tarde, como sin la agenda: seguir sería
		// mandar el correo sin enlace como si el negocio no tuviera clave, y ese aviso ya no vuelve a
		// salir. Cualquier otro fallo de la lectura va a Sentry, y el correo sale sin el enlace.
		let clave: string | null = null;
		try {
			clave = await claveActivaDelNegocio(getDb(c.env), tenantId);
		} catch (e) {
			if (laCentralNoAtiende(e)) throw e;
			capturarError(e, "reservas_web.aviso.clave");
		}
		if (clave && agenda.token) enlace = enlaceDeCancelar(origenDelWidget(c.env, c.req.url), clave, agenda.token);
	}

	const r = await enviarCorreoReservaWeb(c.env, {
		tenantId,
		id: `rw:aviso:${aviso.id_aviso}`,
		tipo: aviso.tipo === "modificada" ? "modificada" : "cancelada_restaurante",
		para: leido.email,
		negocio: leido.negocio,
		reserva: {
			dia: aviso.dia_ymd,
			hora: aviso.hora,
			personas: aviso.personas,
			mesa: aviso.mesa,
			codigo: codigoDeReserva(aviso.id_reserva),
		},
		enlace,
		dispositivo: c.get("deviceId"),
	});
	if (r === "tope") return c.json({ ok: false, error: "email_limite_diario" }, 429);
	// Lo que tiene no es una dirección (RESERVA-CORREOS): como sin correo, no hay a quién decírselo, y
	// repetirlo no lo arreglaría.
	if (r === "invalido") return c.json({ ok: true, enviado: false });
	// Lo intenta otra vez quien lo manda: no ha salido, o está saliendo por otro lado y aún no se sabe.
	if (r === "fallido") return c.json({ ok: false, error: "correo_no_enviado" }, 502);
	if (r === "en_curso") return c.json({ ok: false, error: "correo_en_curso" }, 503);
	return c.json({ ok: true, enviado: true });
});
