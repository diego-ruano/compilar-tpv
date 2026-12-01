// test/socketDeLaHandy.test.ts
//
// SEC-SESION · Lo que el TenantHub le manda a una Handy por el WebSocket (seguridad-1, replica-y-do-3).
//
// El socket es del aparato, no de la persona: se abre con las credenciales del aparato, sin sesión
// personal y sin permisos. Por él le llegaban todas las sentencias replicadas del negocio, con sus
// argumentos: los clientes, los pagos y los `Password_Hash` de los PIN (un PIN de 4 cifras se rompe en
// décimas de segundo, LOGIN-04). Y como el enlace para trabajar sólo se miraba al abrirlo, un socket
// abierto antes de que caducara lo seguía recibiendo todo. Se fija aquí:
//
//   · a una Handy le llega de un cambio sólo el aviso (`{type:"change", aviso}`), venga de la Main
//     (`apply_lote`), de otra Handy (REST) o de la redifusión de un reintento (SYNC-03), y nunca las
//     sentencias, el SQL ni un `Password_Hash`; la Main sigue recibiéndolas;
//   · a un socket de una Handy cuyo enlace ha vencido no le llega nada (ni un cambio, ni la presencia
//     de la Main, ni la respuesta a lo que mande): se cierra (4004 `enlace_caducado`) y su salida se
//     contabiliza (`cerrar`);
//   · el upgrade de una Handy sin enlace, o con él vencido, no abre el socket (403 `enlace_caducado`),
//     y el que abre guarda su enlace con la sesión.
//
// Lo del Worker (el ticket y su canje) está en `abrirElSocket.test.ts` y `enlaceDeLaHandy.test.ts`.

import { describe, expect, it } from "vitest";

import { crearEsquemaTenant } from "./helpers/esquemaTenant";
import { enElHub } from "./helpers/hub";
import { centralConLaMain } from "./helpers/mainVigente";
import { clienteLocal } from "../src/durableObjects/tenantHub.sqlite";

const TENANT = "tenant-socket-handy";
const MAIN = "main-socket-handy";
const HORA = 60 * 60 * 1000;

/** El hash de un PIN como lo guarda la Main: lo que no puede llegar nunca a una Handy. */
const HASH_DEL_PIN = "pbkdf2_sha256$100000$c2FsLWRlLXBydWViYQ$aGFzaC1kZWwtcGluLWRlLXBlZHJv";

type Conexion = { cliente: WebSocket; servidor: WebSocket; recibidos: any[]; cierre: { code: number; reason: string } | null };

/** Un socket aceptado por el DO con el attachment que deja un saludo correcto; la Handy, con su enlace. */
function conectar(hub: any, deviceId: string, role: "tpv" | "handy", enlaceHastaMs: number | null = Date.now() + 8 * HORA): Conexion {
	const par = new WebSocketPair();
	hub.state.acceptWebSocket(par[1], [deviceId]);
	par[1].serializeAttachment({
		tenantId: TENANT,
		deviceId,
		role,
		authed: true,
		autenticadaMs: Date.now(),
		pubkeyB64: null,
		challenge: null,
		recovering: false,
		enlaceHastaMs,
	});
	const c: Conexion = { cliente: par[0], servidor: par[1], recibidos: [], cierre: null };
	par[0].accept();
	par[0].addEventListener("message", (ev: MessageEvent) => {
		c.recibidos.push(JSON.parse(String(ev.data)));
	});
	par[0].addEventListener("close", (ev: CloseEvent) => {
		c.cierre = { code: ev.code, reason: ev.reason };
	});
	return c;
}

/** Un hub con su base de verdad, Pedro dado de alta, y una base central de verdad con la Main apuntada. */
async function preparar(hub: any): Promise<any> {
	const sql = hub.state.storage.sql;
	crearEsquemaTenant(sql);
	sql.exec(
		"INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre) VALUES ('u-pedro', (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'pedro@bar.test', 'hash-de-antes', 'Pedro');",
	);
	const db = clienteLocal(hub.state.storage);
	hub.getTenantDb = async () => db;
	hub.emitSyncEvent = () => {};
	await centralConLaMain(hub, TENANT, MAIN);
	return sql;
}

async function esperar(cond: () => boolean, ms = 3_000): Promise<boolean> {
	const limite = Date.now() + ms;
	while (!cond() && Date.now() < limite) await new Promise((r) => setTimeout(r, 10));
	return cond();
}

const unMomento = () => new Promise((r) => setTimeout(r, 100));

const cambios = (c: Conexion) => c.recibidos.filter((m) => m.type === "change");

/** Lo que la Main sube por el socket: un cambio de PIN y un cliente con sus datos. */
function loteDeLaMain(opId: string) {
	return JSON.stringify({
		type: "apply_lote",
		loteId: `lote-${opId}`,
		ops: [
			{
				opId,
				commandName: "cambiar_pin_y_alta_de_cliente",
				command: {
					type: "tenantDb.transaction",
					payload: {
						steps: [
							{ kind: "execute", sql: "UPDATE Usuarios SET Password_Hash = ?1 WHERE ID_Usuario = ?2;", args: [HASH_DEL_PIN, "u-pedro"] },
							{
								kind: "execute",
								sql: "INSERT INTO Clientes (ID_Cliente, Nombre, Telefono, Email) VALUES (?1, ?2, ?3, ?4);",
								args: [`cliente-${opId}`, "Ana García", "600100200", `ana-${opId}@correo.test`],
							},
						],
					},
				},
			},
		],
	});
}

/** El aviso de ese cambio: las dos tablas, y nada de lo que escribe. */
const AVISO_DEL_LOTE = {
	type: "change",
	aviso: { tablas: ["clientes", "usuarios"], comanda: { ids: [], touchedComanda: false, uncertain: false, touchedCatalog: false } },
};

/** Ninguno de los datos del cambio, ni la forma de las sentencias. */
function sinDatosDelNegocio(c: Conexion): void {
	const texto = JSON.stringify(c.recibidos);
	for (const dato of ["Password_Hash", HASH_DEL_PIN, "u-pedro", "Ana García", "600100200", "@correo.test", "statements", "\"sql\"", "args", "opId", "seq"]) {
		expect(texto, dato).not.toContain(dato);
	}
}

describe("a una Handy no le llegan los datos del negocio por el socket", () => {
	it("de lo que sube la Main, sólo el aviso: ni sentencias, ni SQL, ni el hash del PIN", async () => {
		await enElHub("socket-handy-lote", async (hub: any) => {
			await preparar(hub);
			const main = conectar(hub, MAIN, "tpv");
			const handy = conectar(hub, "handy-1", "handy");

			await hub.webSocketMessage(main.servidor, loteDeLaMain("op-pin"));
			expect(await esperar(() => main.recibidos.some((m) => m.type === "apply_lote_ack"))).toBe(true);
			expect(main.recibidos.find((m) => m.type === "apply_lote_ack")).toMatchObject({ ok: true, resultados: [{ ok: true }] });

			expect(await esperar(() => cambios(handy).length === 1)).toBe(true);
			expect(cambios(handy)).toEqual([AVISO_DEL_LOTE]);
			sinDatosDelNegocio(handy);
		});
	});

	it("de lo que escribe otra Handy, la Main recibe las sentencias y las Handy sólo el aviso", async () => {
		await enElHub("socket-handy-rest", async (hub: any) => {
			await preparar(hub);
			const main = conectar(hub, MAIN, "tpv");
			const handy = conectar(hub, "handy-1", "handy");

			const sentencias = [{ sql: "INSERT INTO Clientes (ID_Cliente, Nombre, Telefono, Email) VALUES (?1, ?2, ?3, ?4);", args: ["c-ana", "Ana García", "600100200", "ana@correo.test"] }];
			const r = await hub.aplicar({
				tenantId: TENANT,
				deviceId: "handy-2",
				opId: "op-cliente",
				commandName: "cliente_alta",
				command: { type: "tenantDb.transaction", payload: { steps: sentencias.map((s) => ({ kind: "execute", ...s })) } },
				cloudPayload: { nombre: "Ana García" },
				clientNow: "",
			});
			expect(r).toMatchObject({ ok: true });

			expect(await esperar(() => cambios(main).length === 1 && cambios(handy).length === 1)).toBe(true);
			expect(cambios(main)).toEqual([{ type: "change", opId: "op-cliente", seq: 1, statements: sentencias }]);
			expect(cambios(handy)).toEqual([
				{ type: "change", aviso: { tablas: ["clientes"], comanda: { ids: [], touchedComanda: false, uncertain: false, touchedCatalog: false } } },
			]);
			sinDatosDelNegocio(handy);
		});
	});

	it("la redifusión de un lote repetido (SYNC-03) sigue la misma regla", async () => {
		await enElHub("socket-handy-redifusion", async (hub: any) => {
			await preparar(hub);
			const main = conectar(hub, MAIN, "tpv");
			const handy = conectar(hub, "handy-1", "handy");

			for (const vez of [1, 2]) {
				await hub.webSocketMessage(main.servidor, loteDeLaMain("op-repetida"));
				expect(await esperar(() => main.recibidos.filter((m) => m.type === "apply_lote_ack").length === vez)).toBe(true);
			}
			expect(await esperar(() => cambios(handy).length === 2)).toBe(true);
			expect(cambios(handy)).toEqual([AVISO_DEL_LOTE, AVISO_DEL_LOTE]);
			sinDatosDelNegocio(handy);
		});
	});

	it("una sesión autenticada que no es la Main ni una Handy (un rol que no se sabe) recibe el aviso, no las sentencias", async () => {
		// Falla cerrado: lo que no es `tpv` se trata como una Handy, también para el enlace.
		await enElHub("socket-handy-rol-raro", async (hub: any) => {
			await preparar(hub);
			const main = conectar(hub, MAIN, "tpv");
			const raro = conectar(hub, "raro-1", "handy");
			raro.servidor.serializeAttachment({ ...raro.servidor.deserializeAttachment(), role: "unknown" });

			await hub.webSocketMessage(main.servidor, loteDeLaMain("op-raro"));
			expect(await esperar(() => cambios(raro).length === 1)).toBe(true);
			expect(cambios(raro)).toEqual([AVISO_DEL_LOTE]);
			sinDatosDelNegocio(raro);
		});
	});
});

describe("una Handy con el enlace vencido no recibe nada y se le cierra el socket", () => {
	it("si vence con el socket abierto, el siguiente cambio no le llega y se cierra; a la que lo tiene vigente, sí", async () => {
		await enElHub("socket-handy-vence", async (hub: any) => {
			await preparar(hub);
			const main = conectar(hub, MAIN, "tpv");
			const vigente = conectar(hub, "handy-vigente", "handy");
			const vence = conectar(hub, "handy-vence", "handy");

			// Mientras dura, recibe como cualquiera.
			await hub.webSocketMessage(main.servidor, loteDeLaMain("op-antes"));
			expect(await esperar(() => cambios(vence).length === 1)).toBe(true);

			// Pasan sus horas: la hora a la que acaba queda atrás (sin esperarlas de verdad). Nada en el
			// objeto se entera hasta que tiene algo que mandarle.
			vence.servidor.serializeAttachment({ ...vence.servidor.deserializeAttachment(), enlaceHastaMs: Date.now() - 1 });
			await hub.webSocketMessage(main.servidor, loteDeLaMain("op-despues"));
			expect(await esperar(() => cambios(vigente).length === 2)).toBe(true);
			expect(await esperar(() => vence.cierre !== null)).toBe(true);
			expect(vence.cierre).toEqual({ code: 4004, reason: "enlace_caducado" });
			expect(cambios(vence)).toHaveLength(1);
			// Su salida está contabilizada: fuera, sin autenticar, y a la Main no se le ha dicho nada.
			expect(vence.servidor.deserializeAttachment()).toMatchObject({ authed: false, fuera: true });
			expect(main.recibidos.filter((m) => m.type !== "apply_lote_ack")).toEqual([]);
		});
	});

	it("tampoco la presencia de la Main, ni la respuesta a lo que mande", async () => {
		await enElHub("socket-handy-vencida", async (hub: any) => {
			await preparar(hub);
			const sinEnlace = conectar(hub, "handy-sin-enlace", "handy", null);
			const vencida = conectar(hub, "handy-vencida", "handy", Date.now() - HORA);
			const vigente = conectar(hub, "handy-vigente", "handy");

			// La presencia de la Main va a todos los sockets (`broadcast`).
			const main = conectar(hub, MAIN, "tpv");
			main.servidor.serializeAttachment({ ...main.servidor.deserializeAttachment(), authed: false, challenge: { nonceB64: "n", expiresAtMs: Date.now() + 60_000 } });
			hub.verifyHelloSigned = async () => ({ roleFinal: "tpv", pubkeyB64: "pub" });
			await hub.webSocketMessage(main.servidor, JSON.stringify({ type: "helloSigned", ts: Date.now(), nonceB64: "n", sigB64: "s" }));
			expect(await esperar(() => vigente.recibidos.some((m) => m.type === "main_online"))).toBe(true);

			// Y lo que se le contesta a un socket (`send`): un ping.
			await hub.webSocketMessage(vencida.servidor, JSON.stringify({ type: "ping" }));
			await hub.webSocketMessage(vigente.servidor, JSON.stringify({ type: "ping" }));
			expect(await esperar(() => vigente.recibidos.some((m) => m.type === "pong"))).toBe(true);

			expect(await esperar(() => sinEnlace.cierre !== null && vencida.cierre !== null)).toBe(true);
			await unMomento();
			for (const c of [sinEnlace, vencida]) {
				expect(c.recibidos).toEqual([]);
				expect(c.cierre).toEqual({ code: 4004, reason: "enlace_caducado" });
			}
		});
	});
});

describe("el upgrade de una Handy, con su enlace", () => {
	const upgrade = (hub: any, deviceId: string, rol: "tpv" | "handy", enlace?: string) =>
		hub.fetch(
			new Request("https://hub/ws", {
				headers: {
					Upgrade: "websocket",
					"x-tenant-id": TENANT,
					"x-device-id": deviceId,
					"x-role": rol,
					...(enlace === undefined ? {} : { "x-enlace-hasta-ms": enlace }),
				},
			}),
		);

	it("sin enlace, con él vencido o con uno que no es un número, 403 enlace_caducado y no abre nada", async () => {
		await enElHub("socket-handy-upgrade", async (hub: any) => {
			crearEsquemaTenant(hub.state.storage.sql);
			for (const enlace of [undefined, "", String(Date.now() - 1000), "pronto"]) {
				const res = await upgrade(hub, "handy-1", "handy", enlace);
				expect(res.status, String(enlace)).toBe(403);
				expect(await res.json()).toMatchObject({ ok: false, code: "enlace_caducado", error: "enlace_caducado" });
			}
			expect(hub.state.getWebSockets()).toEqual([]);
		});
	});

	it("con el enlace vigente abre, y lo guarda con la sesión del socket; a la Main no se le mira", async () => {
		await enElHub("socket-handy-upgrade-bueno", async (hub: any) => {
			crearEsquemaTenant(hub.state.storage.sql);
			const hasta = Date.now() + 8 * HORA;
			const res = await upgrade(hub, "handy-1", "handy", String(hasta));
			expect(res.status).toBe(101);
			(res.webSocket as WebSocket).accept();
			expect(hub.state.getWebSockets("handy-1")[0].deserializeAttachment()).toMatchObject({ role: "handy", enlaceHastaMs: hasta });

			const main = await upgrade(hub, MAIN, "tpv");
			expect(main.status).toBe(101);
			(main.webSocket as WebSocket).accept();
		});
	});
});
