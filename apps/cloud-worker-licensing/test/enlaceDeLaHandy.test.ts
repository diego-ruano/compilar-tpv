// test/enlaceDeLaHandy.test.ts
//
// SEC-SESION · El enlace para trabajar de una Handy, por la `app` entera y con una base central de
// verdad (`helpers/negocioFirmado.ts`): las peticiones salen firmadas como las del cliente Rust.
//
// Cada Handy trabaja N horas desde que se vincula (`devices.enlace_hasta_ms`); pasado el plazo no
// trabaja hasta que la vuelvan a vincular en la Main. Se fija aquí:
//
//   · el ticket del socket se le niega con el enlace vencido o sin él (403 `enlace_caducado`, nunca un
//     401: el aparato vale, y renovar su token no arregla nada), y a la Main no se le mira;
//   · el enlace viaja con la fila del dispositivo y su caché de un minuto (`resolverDevice`), pero lo
//     que se va a rechazar se relee sin ella: re-vincular vale al momento, y que venza se nota en el
//     acto aunque la fila esté guardada (lo guardado es la hora, no un «sí»);
//   · el login le dice a la Handy hasta cuándo trabaja (para avisar antes de que venza), leído de la
//     fila sin la caché: recién vuelta a vincular, el plazo nuevo;
//   · la Main crea el código de vinculación con las horas del enlace (`{ horas_enlace }`, de 1 a 720;
//     sin ellas, sin cuerpo o con `null`, 8), que el alta de la Handy aplica (`emparejamiento.test.ts`).

import { env as entorno } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	HANDY,
	MAIN,
	conNegocioFirmado,
	enLaBaseDe,
	ficharEntrada,
	pedirComo,
	pedirFirmado,
	peticionFirmada,
	type Negocio,
} from "./helpers/negocioFirmado";
import { app } from "../src/app";
import { firmarSesion } from "../src/lib/sesion";
import { olvidarLicenciasCacheadas } from "../src/lib/licenciaEnUso";

const env = entorno as any;
const deps = { firmarSesion, olvidarLicenciasCacheadas };
const HORA = 60 * 60 * 1000;

/**
 * Para los relojes de mentira, las 08:00 de Madrid de un día que todavía no ha llegado: la alarma de la
 * copia diaria del objeto se arma con ese reloj, y en uno ya pasado saltaría en el acto.
 */
const INICIO = Date.parse("2027-06-15T06:00:00Z");

afterEach(() => {
	vi.useRealTimers();
});

const pedirTicket = (n: Parameters<typeof pedirComo>[2], deviceId: string) => pedirComo(deps, app, n, deviceId, "POST", "/v1/ws/ticket", {});

/** La Handy se vuelve a vincular: su fila de la central, como la deja el alta (`recogerTokenDeLaHandyConEnlace`). */
const revincular = (n: Parameters<typeof pedirComo>[2], hastaMs: number) =>
	n.enCentral(`UPDATE devices SET enlace_hasta_ms = ? WHERE device_id = ?;`, hastaMs, HANDY);

describe("el ticket del socket de una Handy, con su enlace", () => {
	it("con el enlace vencido, 403 enlace_caducado; vuelta a vincular, vale al momento, sin esperar la caché", async () => {
		await conNegocioFirmado(
			deps,
			"enlace-ticket-vencido",
			async (n) => {
				const vencido = await pedirTicket(n, HANDY);
				expect(vencido.status).toBe(403);
				expect(vencido.json).toMatchObject({ ok: false, code: "enlace_caducado", error: "enlace_caducado" });
				expect(vencido.json.ticket).toBeUndefined();

				// La fila de la Handy está guardada (con el enlace vencido) desde la petición de arriba.
				await revincular(n, Date.now() + 8 * HORA);
				const otraVez = await pedirTicket(n, HANDY);
				expect(otraVez.status).toBe(200);
				expect(otraVez.json).toMatchObject({ ok: true, ticket: expect.any(String) });
			},
			{ enlaceDeLaHandy: Date.now() - HORA },
		);
	});

	it("sin enlace (vinculada antes de que lo hubiera), tampoco", async () => {
		await conNegocioFirmado(
			deps,
			"enlace-ticket-sin",
			async (n) => {
				const r = await pedirTicket(n, HANDY);
				expect([r.status, r.json.code]).toEqual([403, "enlace_caducado"]);
			},
			{ enlaceDeLaHandy: null },
		);
	});

	it("el enlace que vence con la fila guardada se nota en el acto", async () => {
		// Con el reloj quieto, montar el negocio no gasta el plazo (con uno real, bajo carga, el primer
		// ticket ya llegaba tarde). La fila se guarda con el primer ticket y vive un minuto: el enlace
		// vence a mitad.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(INICIO);
		await conNegocioFirmado(
			deps,
			"enlace-ticket-vence",
			async (n) => {
				expect((await pedirTicket(n, HANDY)).status).toBe(200);
				vi.setSystemTime(INICIO + 30_001);
				const vencido = await pedirTicket(n, HANDY);
				expect([vencido.status, vencido.json.code]).toEqual([403, "enlace_caducado"]);
			},
			{ enlaceDeLaHandy: INICIO + 30_000 },
		);
	});

	it("a la Main no se le mira: no tiene enlace", async () => {
		await conNegocioFirmado(deps, "enlace-ticket-main", async (n) => {
			expect((await n.enCentral(`SELECT enlace_hasta_ms FROM devices WHERE role = 'tpv';`))[0].enlace_hasta_ms).toBeNull();
			const r = await pedirFirmado(deps, app, n, "/v1/ws/ticket");
			expect(r.status).toBe(200);
		});
	});
});

describe("el login le dice a la Handy hasta cuándo trabaja", () => {
	it("el enlace de su fila; a la Main, nada", async () => {
		const hasta = Date.now() + 5 * HORA;
		await conNegocioFirmado(
			deps,
			"enlace-login",
			async (n) => {
				await enLaBaseDe(n, (sql) => {
					sql.exec(
						"INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN) VALUES ('u-ada', (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ada@bar.test', 'h', 'Ada', 1);",
					);
					// RI-83: el login sólo entra con la entrada de hoy fichada.
					ficharEntrada(sql, "u-ada");
				});
				const handy = await pedirComo(deps, app, n, HANDY, "POST", "/v1/login/login", { id_usuario: "u-ada", pin: "" });
				expect(handy.status).toBe(200);
				expect(handy.json).toMatchObject({ id_usuario: "u-ada", enlace_hasta_ms: hasta });

				const main = await pedirFirmado(deps, app, n, "/v1/login/login", { cuerpo: { id_usuario: "u-ada", pin: "" } });
				expect(main.status).toBe(200);
				expect(await main.json()).toMatchObject({ id_usuario: "u-ada", enlace_hasta_ms: null });
			},
			{ enlaceDeLaHandy: hasta },
		);
	});

	// La banda de preaviso pide volver a vincularla ANTES de que venza. Con la fila en la caché del Worker
	// (de hace menos de un minuto, con el enlace de antes todavía en el futuro), el login contestaba la
	// hora vieja: la banda seguía diciendo «a las 21:00» toda la sesión, y llevaba a vincularla otra vez.
	it("vuelta a vincular antes de que venza, con la fila en la caché: el login dice ya el plazo nuevo", async () => {
		const antes = Date.now() + HORA;
		await conNegocioFirmado(
			deps,
			"enlace-login-revincular",
			async (n) => {
				await enLaBaseDe(n, (sql) => {
					sql.exec(
						"INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN) VALUES ('u-ada', (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ada@bar.test', 'h', 'Ada', 1);",
					);
					ficharEntrada(sql, "u-ada");
				});
				// La pantalla de entrar lee la lista: la fila de la Handy queda en la caché con el enlace de antes.
				expect((await pedirComo(deps, app, n, HANDY, "GET", "/v1/login/users")).status).toBe(200);
				const nuevo = Date.now() + 8 * HORA;
				await revincular(n, nuevo);

				const login = await pedirComo(deps, app, n, HANDY, "POST", "/v1/login/login", { id_usuario: "u-ada", pin: "" });
				expect(login.status).toBe(200);
				expect(login.json.enlace_hasta_ms).toBe(nuevo);
			},
			{ enlaceDeLaHandy: antes },
		);
	});

	it("si al entrar ya no está vinculada (la fila dice otra cosa que la caché), no se abre la sesión", async () => {
		await conNegocioFirmado(
			deps,
			"enlace-login-ya-no",
			async (n) => {
				await enLaBaseDe(n, (sql) => {
					sql.exec(
						"INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN) VALUES ('u-ada', (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ada@bar.test', 'h', 'Ada', 1);",
					);
					ficharEntrada(sql, "u-ada");
				});
				expect((await pedirComo(deps, app, n, HANDY, "GET", "/v1/login/users")).status).toBe(200);
				await revincular(n, Date.now() - 1);

				const login = await pedirComo(deps, app, n, HANDY, "POST", "/v1/login/login", { id_usuario: "u-ada", pin: "" });
				expect([login.status, login.json.code]).toEqual([403, "enlace_caducado"]);
				expect(login.json.sesion_personal).toBeUndefined();
				await enLaBaseDe(n, (sql) => {
					const hay = sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_Sesion_Personal';").toArray().length > 0;
					expect(hay ? sql.exec("SELECT COUNT(*) AS n FROM _Sesion_Personal;").one().n : 0).toBe(0);
				});
			},
			{ enlaceDeLaHandy: Date.now() + HORA },
		);
	});
});

describe("la Main crea el código de vinculación con las horas del enlace", () => {
	const codigo = async (res: Response) => String(((await res.json()) as any).pairCode);

	/** `/v1/pair/create` firmado por la Main con el cuerpo tal cual, o sin él (no el `{}` de `pedirFirmado`). */
	const crearSinMas = async (n: Negocio, opciones: Parameters<typeof peticionFirmada>[5]) =>
		app.request(await peticionFirmada(deps, n, MAIN, "POST", "/v1/pair/create", opciones), undefined, {
			...env,
			...n.entorno,
		});

	it("guarda las que manda; sin ellas, o con null, 8", async () => {
		await conNegocioFirmado(deps, "enlace-pair-create", async (n) => {
			const horasDe = async (res: Response) => {
				expect(res.status).toBe(200);
				const pairCode = await codigo(res);
				return (await n.enCentral(`SELECT horas_enlace FROM pair_requests WHERE pair_code = ?;`, pairCode))[0].horas_enlace;
			};
			expect(await horasDe(await pedirFirmado(deps, app, n, "/v1/pair/create", { cuerpo: { horas_enlace: 12 } }))).toBe(12);
			expect(await horasDe(await pedirFirmado(deps, app, n, "/v1/pair/create", { cuerpo: {} }))).toBe(8);
			expect(await horasDe(await pedirFirmado(deps, app, n, "/v1/pair/create", { cuerpo: { horas_enlace: null } }))).toBe(8);
			// Sin cuerpo (ni `Content-Type`) y con el cuerpo `null`, también las 8 de siempre.
			expect(await horasDe(await crearSinMas(n, {}))).toBe(8);
			expect(await horasDe(await crearSinMas(n, { cuerpo: null }))).toBe(8);
		});
	});

	it("lo que no es JSON, o está mal formado, se sigue rechazando", async () => {
		await conNegocioFirmado(deps, "enlace-pair-create-roto", async (n) => {
			const roto = await crearSinMas(n, {
				bytes: new TextEncoder().encode("{horas"),
				cabeceras: { "content-type": "application/json" },
			});
			expect(roto.status).toBe(400);
			expect(await roto.json()).toMatchObject({ error: "validation_error" });
			const texto = await crearSinMas(n, { bytes: new TextEncoder().encode("12"), cabeceras: { "content-type": "text/plain" } });
			expect(texto.status).toBe(400);
			expect(await texto.json()).toMatchObject({ error: "validation_error" });
			expect((await n.enCentral(`SELECT COUNT(*) AS n FROM pair_requests;`))[0].n).toBe(0);
		});
	});

	it("fuera de 1 a 720, no crea nada y lo dice con la frase de la configuración", async () => {
		await conNegocioFirmado(deps, "enlace-pair-create-malo", async (n) => {
			for (const horas of [0, 721, 7.5]) {
				const res = await pedirFirmado(deps, app, n, "/v1/pair/create", { cuerpo: { horas_enlace: horas } });
				expect(res.status, String(horas)).toBe(400);
				expect(await res.json()).toMatchObject({ code: "validation", message: "Las horas del enlace van de 1 a 720." });
			}
			expect((await n.enCentral(`SELECT COUNT(*) AS n FROM pair_requests;`))[0].n).toBe(0);
		});
	});
});
