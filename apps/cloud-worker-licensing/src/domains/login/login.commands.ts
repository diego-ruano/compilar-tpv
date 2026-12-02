// src/domains/login/login.commands.ts

import { nuevoId } from "../../lib/ids";
import type { ApplyCommand } from "../../lib/hub";
import { INICIO_MAS_ANTIGUO } from "./login.queries";

export type BuiltCommand = {
	commandName: string;
	command: ApplyCommand;
	cloudPayload: any;
};

// REV-06: y aquí estaba `completeInitialSetup`, el comando que aquella ruta aplicaba. El setup
// inicial lo escribe la Main en su SQLite y sube por el outbox, que es el camino de verdad.

// La hora del fichaje no viaja en el cuerpo de la petición: se escribe `datetime('now','localtime')`
// y la resuelve el Durable Object al aplicar, con el reloj local del equipo que ficha (CFG-04). La
// fecha la calcula la ruta con ese mismo reloj (REV-03), para que las dos digan lo mismo.
//
// TRA-INC-04: si una entrada o una salida toca lo deciden las guardas de cada comando, dentro del
// lote (SYNC-30), y no una lectura de la ruta antes de `apply`: entre las dos puede fichar el mismo
// trabajador en otra Handy o en la Main, y el reintento de un fichaje que ya entró se encontraba a
// sí mismo («Tienes un fichaje abierto», «No hay fichaje abierto»). Las frases son las de la Main
// (`exec_punch`, en `tpv-infra-sqlite/src/login.rs`), con un 409 (AUD-47).

/** Las frases con las que se rechaza un fichaje: las mismas que la Main. */
export const FRASES_FICHAJE = {
	abierto: "Tienes un fichaje abierto. Ficha salida antes de fichar entrada.",
	parteUnoAbierta: "La Parte 1 no está cerrada. Ficha salida primero.",
	partidoCompleto: "Ya has completado el turno partido hoy.",
	sinPartido: "Hoy no tienes turno partido. Ya has fichado el día.",
	// Lo que la ruta leyó ya no es lo que hay: otro equipo ha fichado entre medias.
	cambiado: "El fichaje ha cambiado en otro equipo. Vuelve a intentarlo.",
	salidaYaFichada: "La salida ya está fichada.",
	sinAbierto: "No hay fichaje abierto para cerrar (primero ficha entrada).",
	// SEC-SESION (9.8): la de `validar_cambio_turno_partido` (`tpv-domain/src/login.rs`).
	partidoConSegundaParte: "No puedes quitar el turno partido: ya hay un segundo tramo registrado",
} as const;

/** La jornada en curso de `?1` (RI-05: `INICIO_MAS_ANTIGUO`), como `getOpenPunch`. */
const EN_CURSO = `SELECT 1 FROM Fichajes
	WHERE ID_Usuario = ?1 AND Estado = 'ABIERTO' AND Hora_Entrada IS NOT NULL
		AND Hora_Salida IS NULL AND Hora_Entrada >= ${INICIO_MAS_ANTIGUO}`;

/** Una jornada de `?1` de las mismas horas que ya tiene la salida puesta. */
const CERRADA_HACE_POCO = `SELECT 1 FROM Fichajes
	WHERE ID_Usuario = ?1 AND Hora_Salida IS NOT NULL AND Hora_Entrada >= ${INICIO_MAS_ANTIGUO}`;

/** ¿El turno partido de `?1` el día `?2`? */
const PARTIDO = `COALESCE((SELECT Turno_Partido FROM Fichaje_Dia WHERE ID_Usuario = ?1 AND Fecha = ?2), 0)`;
const PARTE = (n: 1 | 2) => `SELECT 1 FROM Fichajes WHERE ID_Usuario = ?1 AND Fecha = ?2 AND Parte = ${n}`;

function guarda(sql: string, args: unknown[], frase: string) {
	return { kind: "guard", sql, args, error: frase, status: 409 };
}

/** Lo que dice la Main (`exigir_usuario_activo`) de quien no existe o no está activo: un 404. */
export const USUARIO_NO_ENCONTRADO = "Usuario no encontrado o inactivo";

/**
 * FK-FIRMAS · Quien ficha existe y está activo, dentro del lote y delante de todo lo demás, como en la
 * Main (`exigir_usuario_activo`, en `tpv-infra-sqlite/src/login.rs`). `Fichajes.ID_Usuario` y
 * `Fichaje_Dia.ID_Usuario` van sin FK (el fichaje que la Main escribió sin red de alguien que aquí se
 * acaba de borrar tiene que entrar al replicar), así que la red que hacía la FK al fichar aquí es esta
 * guarda: entre la lectura de la ruta y el lote, otra escritura ha podido borrarlo o retirarlo
 * (retirado es `Estado = 'Inactivo'`). Una guarda no se replica: como condición de la sentencia, la
 * Main la volvería a evaluar con sus datos y tiraría el fichaje sin decir nada.
 */
function guardaDelUsuario(usuario: string) {
	return {
		kind: "guard",
		sql: "SELECT EXISTS (SELECT 1 FROM Usuarios WHERE ID_Usuario = ?1 AND Estado = 'Activo');",
		args: [usuario],
		error: USUARIO_NO_ENCONTRADO,
		status: 404,
	};
}

/**
 * SEC-SESION (9.8) · La casilla del turno partido del día `fecha` (el `$ref` del paso `value` del
 * comando), en el lote del fichaje y DELANTE de sus guardas: marcar «Partido» al fichar la segunda
 * entrada entra, y no choca con «Hoy no tienes turno partido». Sin `partido` (`null`), nada.
 *
 * Quitarla con una segunda parte registrada no se puede: lo dice la guarda, con la frase de la Main,
 * y el lote entero se deshace, el fichaje incluido. La sentencia lleva la misma condición, como la de
 * la Main (`escribir_turno_partido`): lo que se replica lo aplica la Main con sus datos, y allí puede
 * haber una segunda parte que aquí todavía no está.
 */
function pasosDelTurnoPartido(usuario: string, partido: boolean | null): any[] {
	if (partido === null) return [];
	const args = [usuario, { $ref: "fecha" }, partido ? 1 : 0];
	return [
		guarda(`SELECT ?3 = 1 OR NOT EXISTS (${PARTE(2)});`, args, FRASES_FICHAJE.partidoConSegundaParte),
		{
			kind: "execute",
			sql: `
				INSERT INTO Fichaje_Dia (ID_Usuario, Fecha, Turno_Partido)
				SELECT ?1, ?2, ?3
				WHERE ?3 = 1 OR NOT EXISTS (${PARTE(2)})
				ON CONFLICT(ID_Usuario, Fecha) DO UPDATE SET
					Turno_Partido = excluded.Turno_Partido;
			`,
			args,
		},
	];
}

/**
 * La petición tal cual, sin lo que la ruta lee de la base: es lo que firma el reintento como el mismo,
 * y el de una entrada que ya entró leería otra parte. `turno_partido` sólo si viene, para que la de un
 * fichaje sin casilla siga siendo la de siempre.
 */
function laPeticion(usuario: string, tipo: "entrada" | "salida" | null, partido: boolean | null) {
	return {
		id_usuario: usuario,
		...(tipo === null ? {} : { tipo }),
		...(partido === null ? {} : { turno_partido: partido }),
	};
}

/**
 * SEC-SESION (9.8) · Sólo la casilla del turno partido, sin fichaje: cuando ya no queda ninguno que la
 * lleve (desmarcarla tras la salida de la primera parte). `fecha` es la de la jornada en curso o, sin
 * ella, la de hoy de quien ficha; va en un paso `value`, así que el reintento con la misma clave
 * recupera el día que se escribió aunque haya pasado la medianoche.
 */
export function punchTurnoPartido(input: {
	id_usuario: string;
	turno_partido: boolean;
	fecha: string;
}): BuiltCommand {
	const { id_usuario: usuario, turno_partido: partido, fecha } = input;
	return {
		commandName: "punch",
		command: {
			type: "tenantDb.transaction",
			payload: {
				steps: [
					{ kind: "value", saveAs: "fecha", sql: "SELECT ?1;", args: [fecha] },
					guardaDelUsuario(usuario),
					...pasosDelTurnoPartido(usuario, partido),
				],
			},
		},
		cloudPayload: laPeticion(usuario, null, partido),
	};
}

export function punchEntrada(input: {
	id_usuario: string;
	fecha: string;
	parte: number;
	/** SEC-SESION (9.8): la casilla del turno partido de hoy, en el mismo lote; `null`, sin tocarla. */
	turno_partido?: boolean | null;
}): BuiltCommand {
	const { id_usuario: usuario, fecha, parte } = input;
	const partido = input.turno_partido ?? null;
	// TRAB-07: el UUID se genera aqui, en un paso `value`, y entra en el INSERT. `ID_Fichaje` es
	// TEXT PRIMARY KEY sin DEFAULT y en SQLite una PK de texto ADMITE NULL: omitirla no daba error,
	// creaba el fichaje sin clave y luego la salida (WHERE ID_Fichaje = ?) no casaba ninguna fila,
	// asi que la jornada no cerraba nunca. Es el patron de docs/arquitectura/sincronizacion.md para toda TEXT PRIMARY KEY.
	const steps: any[] = [
		{ kind: "value", saveAs: "id_fichaje", sql: "SELECT ?1;", args: [nuevoId()] },
		// El día de la jornada, con el resultado: el reintento lo recupera aunque llegue pasada la
		// medianoche, y la ruta devuelve el estado de ESE día.
		{ kind: "value", saveAs: "fecha", sql: "SELECT ?1;", args: [fecha] },
		guardaDelUsuario(usuario),
		// SEC-SESION (9.8): la casilla antes que las guardas, que ya la ven como queda.
		...pasosDelTurnoPartido(usuario, partido),
		// En el orden en que lo mira la Main. RI-05: el abierto que bloquea puede ser de ayer.
		guarda(`SELECT NOT EXISTS (${EN_CURSO});`, [usuario], FRASES_FICHAJE.abierto),
		guarda(
			`SELECT NOT EXISTS (${PARTE(1)} AND Hora_Salida IS NULL);`,
			[usuario, fecha],
			FRASES_FICHAJE.parteUnoAbierta,
		),
		guarda(
			`SELECT NOT (${PARTIDO} = 1 AND EXISTS (${PARTE(2)}));`,
			[usuario, fecha],
			FRASES_FICHAJE.partidoCompleto,
		),
		guarda(
			`SELECT NOT (${PARTIDO} = 0 AND EXISTS (${PARTE(1)}));`,
			[usuario, fecha],
			FRASES_FICHAJE.sinPartido,
		),
		// La parte que eligió la ruta sigue siendo la que toca.
		guarda(
			`SELECT ?3 = CASE WHEN EXISTS (${PARTE(1)}) THEN 2 ELSE 1 END;`,
			[usuario, fecha, parte],
			FRASES_FICHAJE.cambiado,
		),
		{
			kind: "execute",
			sql: `
				INSERT INTO Fichajes (
					ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Hora_Salida, Estado, Cerrado_Automatico
				)
				VALUES (?1, ?2, ?3, ?4, datetime('now','localtime'), NULL, 'ABIERTO', 0);
			`,
			args: [{ $ref: "id_fichaje" }, usuario, { $ref: "fecha" }, parte],
		},
	];

	return {
		commandName: "punch",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: laPeticion(usuario, "entrada", partido),
	};
}

/**
 * La salida de la jornada en curso, `id_fichaje`, que la ruta ha leído (`null` si no había ninguna:
 * el lote lo dice con su frase, o el gate contesta lo guardado si es el reintento de una que ya
 * entró). `fecha` es la de esa jornada, la que se devuelve, y la de la casilla del turno partido si
 * viene (SEC-SESION 9.8; sin jornada en curso, la de hoy, y el lote no entra).
 */
export function punchSalida(input: {
	id_usuario: string;
	id_fichaje: string | null;
	fecha: string;
	turno_partido?: boolean | null;
}): BuiltCommand {
	const { id_usuario: usuario, id_fichaje: fichaje, fecha } = input;
	const partido = input.turno_partido ?? null;
	const steps: any[] = [
		{ kind: "value", saveAs: "fecha", sql: "SELECT ?1;", args: [fecha] },
		guardaDelUsuario(usuario),
		// SEC-SESION (9.8): la casilla antes que las guardas, como en la Main.
		...pasosDelTurnoPartido(usuario, partido),
		// Sin jornada en curso: si la salida la acaba de fichar otro equipo, se dice eso, y no que
		// fiche primero la entrada.
		guarda(
			`SELECT EXISTS (${EN_CURSO}) OR NOT EXISTS (${CERRADA_HACE_POCO});`,
			[usuario],
			FRASES_FICHAJE.salidaYaFichada,
		),
		guarda(`SELECT EXISTS (${EN_CURSO});`, [usuario], FRASES_FICHAJE.sinAbierto),
		// La que leyó la ruta sigue abierta.
		guarda(
			`SELECT EXISTS (SELECT 1 FROM Fichajes WHERE ID_Fichaje = ?1 AND ID_Usuario = ?2 AND Hora_Salida IS NULL);`,
			[fichaje ?? "", usuario],
			FRASES_FICHAJE.salidaYaFichada,
		),
		{
			kind: "execute",
			// Con `Hora_Salida IS NULL` también en la sentencia: quien la aplica después (la Main) no
			// pisa una salida que ya tenga.
			sql: `
				UPDATE Fichajes
				SET Hora_Salida = datetime('now','localtime'),
					Estado = 'CERRADO',
					Cerrado_Automatico = 0,
					Cierre_Motivo = NULL,
					Incidencia = NULL
				WHERE ID_Fichaje = ?1 AND Hora_Salida IS NULL;
			`,
			args: [fichaje ?? ""],
		},
	];
	return {
		commandName: "punch",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: laPeticion(usuario, "salida", partido),
	};
}
