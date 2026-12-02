// test/sesionPersonal.test.ts
//
// SEC-SESION · La sesión personal de la Handy, por la `app` entera y con una base central de verdad
// (`helpers/negocioFirmado.ts`): las peticiones salen firmadas como las del cliente Rust, pasan por
// `tenantAuth` en el Worker, `alHub` las lleva al TenantHub con todas sus cabeceras y la ruta decide
// dentro, con la sesión en el SQL del DO (`tenantHub.sesiones.ts`). Se fija (seguridad-9):
//
//   · el login abre la sesión (sólo a una Handy) y lo que se guarda es el hash del token;
//   · el token de una Handy no vale firmado por otra;
//   · cerrar sesión con el token anterior, o con una cabecera inventada, no cierra la de quien ha
//     entrado después; sin cabecera o con otro token, se rechaza sin tocarla;
//   · cambiar el PIN, quitar «entra sin PIN», desactivar, archivar o dejar el setup pendiente cierra la
//     sesión; cambiar el rol cambia lo que puede en la siguiente petición;
//   · 15 minutos sin usarla o 12 horas desde que se abrió, con el reloj del worker;
//   · con el enlace del aparato pasado, `enlace_caducado` en el login, el fichaje y la lista de quién
//     entra (antes de gastar un intento), y al volver a vincularlo vale sin esperar la caché;
//   · RI-83 en la nube se decide con la hora del worker, no con la de `X-Client-Now`;
//   · la Main desplazada sigue vetada, también en las rutas con sesión;
//   · lo que exige la marca se vuelve a mirar dentro del lote: una sesión cerrada, un permiso quitado
//     o un PIN cambiado entre la marca y el lote no escribe (seguridad-7);
//   · la huella del PIN es la del registro verificado: si cambia mientras se entra, la sesión nace
//     muerta (seguridad-6);
//   · la persona de otro RPC del Worker (`autorizarPersona`) y la baja del aparato;
//   · RI-28-AUD: quien abre la comanda, añade la línea o finaliza la tarea es la persona de la sesión,
//     aunque el cuerpo traiga el id de otra (9.17(2)); y lo que firmó cuenta como su historia (9.13).

import { env as entorno } from "cloudflare:test";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	HANDY,
	MAIN,
	OTRA_HANDY,
	conNegocioFirmado,
	enLaBaseDe,
	ficharEntrada,
	pedirComo,
	pedirComoPersona,
	pedirConSesion,
	pedirFirmado,
	type Negocio,
} from "./helpers/negocioFirmado";
import { enElHub } from "./helpers/hub";
import { como, conElNegocio, filas, valor } from "./helpers/puertasDelDominio";
import { montarMainEnElHub } from "./helpers/mainEnElHub";
import { crearEsquemaTenant } from "./helpers/esquemaTenant";
import { app } from "../src/app";
import { firmarSesion } from "../src/lib/sesion";
import { olvidarLicenciasCacheadas } from "../src/lib/licenciaEnUso";
import { dentroDelHub, type HubLocal } from "../src/lib/hubLocal";
import { apply } from "../src/lib/rutas";
import { MENSAJES } from "../src/lib/errorCodes";
import { conPermiso, conSesion, soloAdministrador, sinSesion } from "../src/middleware/sesionPersonal";
import {
	INACTIVIDAD_MS,
	TOPE_MS,
	abrirSesionPersonal,
	cerrarSesionPersonal,
	cerrarSesionesDelAparato,
	cerrarTodasLasSesiones,
	comprobarSesionPersonal,
	huellaDelPin,
	purgarSesionesCaducadas,
} from "../src/durableObjects/tenantHub.sesiones";
import { sha256HexStr } from "../src/server/utils/crypto";
import { hashPin } from "../src/domains/login/login.crypto";

/**
 * Lo que pasa en el login entre verificar el PIN y abrir la sesión (dentro de `loginOk`, que va entre
 * las dos): un test lo fija para provocar ahí un cambio. Se usa una vez y se quita.
 */
const enElLogin = vi.hoisted(() => ({ antesDeAbrir: null as null | (() => void) }));
vi.mock("../src/domains/login/login.queries", async (original) => {
	const real = await original<typeof import("../src/domains/login/login.queries")>();
	return {
		...real,
		loginOk: async (...args: Parameters<typeof real.loginOk>) => {
			const ok = await real.loginOk(...args);
			const provocar = enElLogin.antesDeAbrir;
			enElLogin.antesDeAbrir = null;
			provocar?.();
			return ok;
		},
	};
});

const env = entorno as any;
const deps = { firmarSesion, olvidarLicenciasCacheadas };

const PERMISOS = "/v1/trabajadores/permisos";
const MIN = 60_000;
const HORA = 60 * MIN;

const ANA = "0192f7a4-3b1c-7d2e-8f00-00000000a0a0";
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-00000000b0b0";
const ROL_ENCARGADO = "00000000-0000-7000-8000-000000000005";

/** Las sesiones del negocio, como están en el SQL de su TenantHub (sin tabla: ninguna). */
function sesionesDe(n: Negocio): Promise<Record<string, unknown>[]> {
	return enElHub(n.tenantId, (hub: any) => {
		const sql = hub.state.storage.sql;
		const hay = sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_Sesion_Personal';").toArray().length > 0;
		return hay ? sql.exec("SELECT * FROM _Sesion_Personal ORDER BY Device_Id;").toArray() : [];
	});
}

/** Un token con la forma de uno de verdad, que no es el de nadie. */
const TOKEN_INVENTADO = "A".repeat(43);

afterEach(() => {
	vi.useRealTimers();
});

describe("el login abre la sesión personal de la Handy", () => {
	it("la persona y sus permisos salen de la sesión; se guarda el hash del token, y la Main no tiene", async () => {
		await conNegocioFirmado(deps, "sesion-abre", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA, idTrabajador: "t-ana" });
			expect(ana.login).toMatchObject({ id_usuario: ANA, id_trabajador: "t-ana", rol: "Camarero", enlace_hasta_ms: expect.any(Number) });
			expect(ana.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

			const permisos = await ana.pedir("GET", PERMISOS);
			expect(permisos.status).toBe(200);
			// Un viaje: la cabecera llega al TenantHub con la petición (`alHub`).
			expect(permisos.viajes).toBe(1);
			expect(permisos.json).toMatchObject({ rol: "Camarero", permisos: expect.arrayContaining(["servicio.vender"]) });

			const filas = await sesionesDe(n);
			expect(filas).toHaveLength(1);
			expect(filas[0]).toMatchObject({ Device_Id: HANDY, ID_Usuario: ANA, Token_Hash: await sha256HexStr(ana.token) });
			expect(Object.values(filas[0])).not.toContain(ana.token);

			// La Main entra (su login es local; si usa éste, no se le abre nada) y no tiene persona.
			const main = await pedirFirmado(deps, app, n, "/v1/login/login", { cuerpo: { id_usuario: ANA, pin: "" } });
			expect(main.status).toBe(200);
			expect(await main.json()).not.toHaveProperty("sesion_personal");
			expect(await sesionesDe(n)).toHaveLength(1);
			const deLaMain = await pedirComo(deps, app, n, MAIN, "GET", PERMISOS);
			expect([deLaMain.status, deLaMain.json.code]).toEqual([403, "permiso_denegado"]);
		});
	});

	it("sin cabecera, con otra o con una inventada, sesion_caducada; y la sesión sigue ahí", async () => {
		await conNegocioFirmado(deps, "sesion-sin-cabecera", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			for (const token of [null, "", "x", TOKEN_INVENTADO, `${ana.token}A`]) {
				const r = await ana.pedir("GET", PERMISOS, undefined, { token });
				expect([r.status, r.json.code, r.json.message], String(token)).toEqual([403, "sesion_caducada", MENSAJES.sesion_caducada]);
			}
			expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
		});
	});

	it("el token de una Handy no vale firmado por otra", async () => {
		await conNegocioFirmado(
			deps,
			"sesion-otra-handy",
			async (n) => {
				const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
				const desdeOtra = await ana.pedir("GET", PERMISOS, undefined, { deviceId: OTRA_HANDY });
				expect([desdeOtra.status, desdeOtra.json.code]).toEqual([403, "sesion_caducada"]);
				// Ni la Main, que pasa sin persona, la usa como suya.
				const desdeLaMain = await ana.pedir("GET", PERMISOS, undefined, { deviceId: MAIN });
				expect([desdeLaMain.status, desdeLaMain.json.code]).toEqual([403, "permiso_denegado"]);
				expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
			},
			{ otraHandy: true },
		);
	});
});

describe("cerrar la sesión no echa a quien ha entrado después (seguridad-5)", () => {
	it("el logout con el token anterior, o con uno inventado, no cierra la sesión nueva", async () => {
		await conNegocioFirmado(deps, "sesion-logout", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			// Pedro entra en la misma Handy: la sesión del aparato es la suya.
			const pedro = await pedirComoPersona(deps, app, n, { idUsuario: PEDRO });
			expect((await ana.pedir("GET", PERMISOS)).json.code).toBe("sesion_caducada");
			const dePedro = await sesionesDe(n);
			expect(dePedro).toMatchObject([{ ID_Usuario: PEDRO }]);

			// El logout de Ana llega tarde; luego, uno con un token inventado y otro sin cabecera.
			for (const token of [ana.token, TOKEN_INVENTADO, null]) {
				const r = await pedirConSesion(deps, app, n, HANDY, token, "POST", "/v1/login/logout", {});
				expect([r.status, r.json], String(token)).toEqual([200, { ok: true }]);
			}
			expect(await sesionesDe(n)).toEqual(dePedro);
			expect((await pedro.pedir("GET", PERMISOS)).json).toMatchObject({ rol: "Camarero" });

			// El suyo, sí; y repetirlo contesta lo mismo.
			for (let i = 0; i < 2; i++) {
				expect((await pedro.pedir("POST", "/v1/login/logout", {})).json).toEqual({ ok: true });
			}
			expect(await sesionesDe(n)).toEqual([]);
			expect((await pedro.pedir("GET", PERMISOS)).json.code).toBe("sesion_caducada");
		});
	});

	it("una cabecera que no casa no borra la sesión; una sesión que no vale por sí misma, sí", async () => {
		await conNegocioFirmado(deps, "sesion-no-borra", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			await ana.pedir("GET", PERMISOS, undefined, { token: TOKEN_INVENTADO });
			expect(await sesionesDe(n)).toHaveLength(1);
			await enLaBaseDe(n, (sql) => sql.exec("UPDATE Usuarios SET Estado = 'Inactivo' WHERE ID_Usuario = ?;", ANA));
			expect((await ana.pedir("GET", PERMISOS)).json.code).toBe("usuario_inactivo");
			expect(await sesionesDe(n)).toEqual([]);
		});
	});
});

describe("lo que cierra la sesión de una persona", () => {
	const casos: { que: string; cambio: string; args?: unknown[]; code: string }[] = [
		{ que: "cambiarle el PIN", cambio: "UPDATE Usuarios SET Password_Hash = 'otro-pin' WHERE ID_Usuario = ?1;", code: "sesion_caducada" },
		{ que: "quitarle «entra sin PIN»", cambio: "UPDATE Usuarios SET Sin_PIN = 0 WHERE ID_Usuario = ?1;", code: "sesion_caducada" },
		{ que: "desactivarla", cambio: "UPDATE Usuarios SET Estado = 'Inactivo' WHERE ID_Usuario = ?1;", code: "usuario_inactivo" },
		{
			que: "archivarla",
			cambio: "UPDATE Usuarios SET Estado = 'Inactivo', Archivado_En = '2026-01-01 10:00:00' WHERE ID_Usuario = ?1;",
			code: "usuario_inactivo",
		},
		{ que: "archivarla aunque siga «Activo»", cambio: "UPDATE Usuarios SET Archivado_En = '2026-01-01 10:00:00' WHERE ID_Usuario = ?1;", code: "usuario_inactivo" },
		{ que: "dejarle el setup pendiente", cambio: "UPDATE Usuarios SET Requiere_Setup = 1 WHERE ID_Usuario = ?1;", code: "sesion_caducada" },
	];

	for (const caso of casos) {
		it(`${caso.que}: la siguiente petición da ${caso.code}, y la sesión se borra`, async () => {
			await conNegocioFirmado(deps, `sesion-cierra-${casos.indexOf(caso)}`, async (n) => {
				const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
				expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
				await enLaBaseDe(n, (sql) => sql.exec(caso.cambio, ANA));
				const r = await ana.pedir("GET", PERMISOS);
				expect([r.status, r.json.code, r.json.message]).toEqual([403, caso.code, MENSAJES[caso.code]]);
				expect(await sesionesDe(n)).toEqual([]);
			});
		});
	}

	it("la huella lleva «entra sin PIN»: el mismo hash sin él es otra", async () => {
		await conNegocioFirmado(deps, "sesion-huella-sin-pin", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			const [fila] = await sesionesDe(n);
			expect(fila.Pin_Huella).toBe(await huellaDelPin(1, "sin-pin"));
			expect(fila.Pin_Huella).not.toBe(await huellaDelPin(0, "sin-pin"));
			// Reescribir el mismo PIN no la cierra: lo que cuenta es lo que hay, no que se haya tocado.
			await enLaBaseDe(n, (sql) => sql.exec("UPDATE Usuarios SET Password_Hash = 'sin-pin' WHERE ID_Usuario = ?;", ANA));
			expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
		});
	});

	// seguridad-6: la huella sale del registro que se ha VERIFICADO, sin releerlo. Si el PIN cambia entre
	// verificarlo y abrir la sesión, la sesión queda ligada al de antes y la siguiente petición la cierra;
	// releyéndolo, quedaría ligada al PIN nuevo, que quien entraba no ha tecleado.
	it("con un PIN de verdad que cambia mientras se entra, la sesión que se abre no vale y se borra", async () => {
		await conNegocioFirmado(deps, "sesion-huella-pin", async (n, hub) => {
			const [deAntes, nuevo] = [await hashPin("1234"), await hashPin("5678")];
			await enLaBaseDe(n, (sql) => {
				sql.exec(
					`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
					 VALUES (?, (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ana@bar.test', ?, 'Ana', 0);`,
					ANA,
					deAntes,
				);
				ficharEntrada(sql, ANA);
			});
			// Entre verificar el 1234 y abrir la sesión, un administrador le pone el 5678.
			enElLogin.antesDeAbrir = () =>
				hub.state.storage.sql.exec("UPDATE Usuarios SET Password_Hash = ? WHERE ID_Usuario = ?;", nuevo, ANA);
			const login = await pedirConSesion(deps, app, n, HANDY, null, "POST", "/v1/login/login", { id_usuario: ANA, pin: "1234" });
			expect(login.status).toBe(200);
			expect(enElLogin.antesDeAbrir, "el cambio se ha provocado dentro del login").toBeNull();
			const token = String(login.json.sesion_personal.token);

			const [fila] = await sesionesDe(n);
			expect(fila.Pin_Huella).toBe(await huellaDelPin(0, deAntes));
			expect(fila.Pin_Huella).not.toBe(await huellaDelPin(0, nuevo));

			const r = await pedirConSesion(deps, app, n, HANDY, token, "GET", PERMISOS);
			expect([r.status, r.json.code]).toEqual([403, "sesion_caducada"]);
			expect(await sesionesDe(n)).toEqual([]);
		});
	});

	it("cerrar sesión: la siguiente petición da sesion_caducada", async () => {
		await conNegocioFirmado(deps, "sesion-cierra-logout", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			expect((await ana.pedir("POST", "/v1/login/logout", {})).status).toBe(200);
			expect((await ana.pedir("GET", PERMISOS)).json.code).toBe("sesion_caducada");
		});
	});

	it("cambiarle el rol cambia lo que puede en la siguiente petición: se lee en cada una", async () => {
		await conNegocioFirmado(deps, "sesion-rol", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			expect((await ana.pedir("GET", PERMISOS)).json.permisos).not.toContain("stock.ajustar");
			await enLaBaseDe(n, (sql) => sql.exec("UPDATE Usuarios SET ID_Rol = ? WHERE ID_Usuario = ?;", ROL_ENCARGADO, ANA));
			expect((await ana.pedir("GET", PERMISOS)).json).toMatchObject({
				rol: "Encargado",
				permisos: expect.arrayContaining(["stock.ajustar"]),
			});
		});
	});
});

/**
 * Los relojes de mentira van a un día de verano que todavía no ha llegado: la alarma de la copia diaria
 * del objeto se arma con ese reloj, y en uno ya pasado saltaría en el acto, y su purga se llevaría las
 * sesiones del test a mitad (la que no se ha usado en 15 minutos de mentira, como debe).
 */
const DIA = "2027-06-15";
const AYER = "2027-06-14";

describe("la sesión caduca con el reloj del worker", () => {
	/** Las 08:00 en Madrid. */
	const INICIO = Date.parse(`${DIA}T06:00:00Z`);

	it("15 minutos sin ninguna petición; su uso se apunta como mucho una vez por minuto", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(INICIO);
		await conNegocioFirmado(deps, "sesion-inactividad", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			const usado = async () => Number((await sesionesDe(n))[0]?.Usado_Ms);
			expect(await usado()).toBe(INICIO);

			vi.setSystemTime(INICIO + 14 * MIN);
			expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
			expect(await usado()).toBe(INICIO + 14 * MIN);
			// Medio minuto después vale, pero no se vuelve a apuntar.
			vi.setSystemTime(INICIO + 14 * MIN + 30_000);
			expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
			expect(await usado()).toBe(INICIO + 14 * MIN);

			// Quince minutos justos desde el último uso apuntado: todavía vale.
			vi.setSystemTime(INICIO + 14 * MIN + INACTIVIDAD_MS);
			expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
			const ultimo = await usado();
			vi.setSystemTime(ultimo + INACTIVIDAD_MS + 1);
			const r = await ana.pedir("GET", PERMISOS);
			expect([r.status, r.json.code]).toEqual([403, "sesion_caducada"]);
			expect(await sesionesDe(n)).toEqual([]);
		}, { enlaceDeLaHandy: INICIO + 24 * HORA });
	});

	it("12 horas desde que se abrió, aunque se use", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(INICIO);
		await conNegocioFirmado(deps, "sesion-tope", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			// Usada hace un minuto, siempre: sólo cuenta el tope.
			const usadaHaceUnMinuto = () =>
				enLaBaseDe(n, (sql) => sql.exec("UPDATE _Sesion_Personal SET Usado_Ms = ?;", Date.now() - MIN));

			vi.setSystemTime(INICIO + TOPE_MS);
			await usadaHaceUnMinuto();
			expect((await ana.pedir("GET", PERMISOS)).json).toMatchObject({ rol: "Camarero" });
			vi.setSystemTime(INICIO + TOPE_MS + 1);
			await usadaHaceUnMinuto();
			expect((await ana.pedir("GET", PERMISOS)).json.code).toBe("sesion_caducada");
		}, { enlaceDeLaHandy: INICIO + 24 * HORA });
	});
});

describe("RI-83 en la nube, con la hora del worker (seguridad-3)", () => {
	/** Las 09:00 en Madrid. */
	const AHORA = Date.parse(`${DIA}T07:00:00Z`);

	it("con X-Client-Now de ayer y el fichaje sólo de ayer, no entra", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(AHORA);
		await conNegocioFirmado(deps, "sesion-ri83-ayer", async (n) => {
			await enLaBaseDe(n, (sql) => {
				sql.exec(
					`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
					 VALUES (?, (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ana@bar.test', 'h', 'Ana', 1);`,
					ANA,
				);
				sql.exec(
					`INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Hora_Salida, Estado)
					 VALUES ('f-ayer', ?, ?, 1, ?, ?, 'CERRADO');`,
					ANA,
					AYER,
					`${AYER} 18:00:00`,
					`${AYER} 23:00:00`,
				);
			});
			const deAyer = { "X-Client-Now": `${AYER} 22:00:00` };

			// Con la hora de quien pregunta, la pantalla ve la jornada de ayer con su entrada…
			const estado = await pedirConSesion(deps, app, n, HANDY, null, "GET", `/v1/login/${ANA}/punch-status`, undefined, deAyer);
			expect(estado.json).toMatchObject({ fecha: AYER, partes: [{ parte: 1 }] });

			// …pero el login decide con la del worker: hoy no ha fichado.
			const login = await pedirConSesion(deps, app, n, HANDY, null, "POST", "/v1/login/login", { id_usuario: ANA, pin: "" }, deAyer);
			expect([login.status, login.json.code, login.json.message]).toEqual([400, "validation", "Debes fichar entrada antes de entrar"]);
			expect(await sesionesDe(n)).toEqual([]);

			// Con la entrada de hoy, sí.
			await enLaBaseDe(n, (sql) => ficharEntrada(sql, ANA));
			const otraVez = await pedirConSesion(deps, app, n, HANDY, null, "POST", "/v1/login/login", { id_usuario: ANA, pin: "" }, deAyer);
			expect(otraVez.status).toBe(200);
			expect(otraVez.json.sesion_personal.token).toEqual(expect.any(String));
		});
	});

	it("sin fichar, o en la pausa de una jornada partida, no entra; con la frase de la Main", async () => {
		await conNegocioFirmado(deps, "sesion-ri83-reglas", async (n) => {
			await expect(pedirComoPersona(deps, app, n, { idUsuario: ANA, fichar: false })).rejects.toThrow(
				/400 .*Debes fichar entrada antes de entrar/,
			);
			await enLaBaseDe(n, (sql) => {
				ficharEntrada(sql, ANA);
				sql.exec("UPDATE Fichajes SET Hora_Salida = Hora_Entrada, Estado = 'CERRADO' WHERE ID_Usuario = ?;", ANA);
				sql.exec(
					"INSERT INTO Fichaje_Dia (ID_Usuario, Fecha, Turno_Partido) SELECT ID_Usuario, Fecha, 1 FROM Fichajes WHERE ID_Usuario = ?;",
					ANA,
				);
			});
			await expect(pedirComoPersona(deps, app, n, { idUsuario: ANA, sembrar: false })).rejects.toThrow(
				/400 .*Debes fichar la segunda entrada antes de entrar/,
			);
			expect(await sesionesDe(n)).toEqual([]);
		});
	});
});

describe("el enlace del aparato, también antes del login", () => {
	it("pasado: enlace_caducado en la lista, el estado del fichaje, el login y el fichaje, sin gastar intentos; re-vinculada vale al momento", async () => {
		await conNegocioFirmado(
			deps,
			"sesion-enlace",
			async (n) => {
				// Con PIN, para ver que no se gasta ningún intento del freno.
				await enLaBaseDe(n, (sql) =>
					sql.exec(
						`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
						 VALUES (?, (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ana@bar.test', 'pbkdf2$no-es-un-hash', 'Ana');`,
						ANA,
					),
				);
				const rutas: [string, string, unknown?][] = [
					["GET", "/v1/login/users"],
					["GET", `/v1/login/${ANA}/punch-status`],
					["POST", "/v1/login/login", { id_usuario: ANA, pin: "1234" }],
					["POST", "/v1/login/punch", { id_usuario: ANA, pin: "1234", tipo: "entrada" }],
					["POST", "/v1/ws/ticket", {}],
					["GET", PERMISOS],
				];
				for (const [metodo, ruta, cuerpo] of rutas) {
					const r = await pedirComo(deps, app, n, HANDY, metodo, ruta, cuerpo);
					expect([r.status, r.json.code, r.json.message], ruta).toEqual([403, "enlace_caducado", MENSAJES.enlace_caducado]);
				}
				await enLaBaseDe(n, (sql) => {
					expect(sql.exec("SELECT COUNT(*) AS n FROM Intentos_Login;").one().n).toBe(0);
					expect(sql.exec("SELECT COUNT(*) AS n FROM Fichajes;").one().n).toBe(0);
				});
				// Cerrar sesión no lo pide.
				expect((await pedirComo(deps, app, n, HANDY, "POST", "/v1/login/logout", {})).status).toBe(200);

				// Vuelta a vincular: vale al momento, aunque la fila esté en la caché del Worker.
				await n.enCentral("UPDATE devices SET enlace_hasta_ms = ? WHERE device_id = ?;", Date.now() + 8 * HORA, HANDY);
				expect((await pedirComo(deps, app, n, HANDY, "GET", "/v1/login/users")).status).toBe(200);
			},
			{ enlaceDeLaHandy: Date.now() - HORA },
		);
	});

	it("con la sesión abierta, el enlace que vence la para; re-vinculada, la misma sesión sigue", async () => {
		// Con el reloj quieto, montar el negocio no gasta el plazo: con uno real, bajo carga, el login ya
		// llegaba con el enlace vencido y el test no probaba lo que dice.
		const inicio = Date.parse(`${DIA}T06:00:00Z`);
		const hasta = inicio + 30_000;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(inicio);
		await conNegocioFirmado(
			deps,
			"sesion-enlace-vence",
			async (n) => {
				const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA });
				expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
				// Vence con la fila en la caché del Worker (vive un minuto): lo guardado es la hora, y se
				// nota en el acto.
				vi.setSystemTime(hasta + 1);
				const vencido = await ana.pedir("GET", PERMISOS);
				expect([vencido.status, vencido.json.code]).toEqual([403, "enlace_caducado"]);
				// La sesión no se ha tocado: vuelta a vincular, sigue (sin esperar la caché).
				expect(await sesionesDe(n)).toHaveLength(1);
				await n.enCentral("UPDATE devices SET enlace_hasta_ms = ? WHERE device_id = ?;", Date.now() + 8 * HORA, HANDY);
				expect((await ana.pedir("GET", PERMISOS)).status).toBe(200);
			},
			{ enlaceDeLaHandy: hasta },
		);
	});
});

describe("la Main desplazada sigue vetada (AUD-02), también donde se pide sesión", () => {
	it("tras el traslado, device_replaced antes de mirar ninguna sesión", async () => {
		await conNegocioFirmado(deps, "sesion-main-desplazada", async (n) => {
			expect((await pedirComo(deps, app, n, MAIN, "GET", "/v1/login/users")).status).toBe(200);
			await n.enCentral("UPDATE licenses SET main_device_id = ?, updated_at_ms = ? WHERE tenant_id = ?;", "la-main-nueva", Date.now(), n.tenantId);
			await env.TenantHub.get(env.TenantHub.idFromName(n.tenantId)).releerMain(n.tenantId);
			for (const ruta of ["/v1/login/users", PERMISOS]) {
				const r = await pedirComo(deps, app, n, MAIN, "GET", ruta);
				expect([r.status, r.json.error], ruta).toEqual([403, "device_replaced"]);
			}
		});
	});
});

describe("RPC y baja del aparato", () => {
	it("autorizarPersona contesta la persona, o el rechazo de los middlewares", async () => {
		await conNegocioFirmado(deps, "sesion-rpc", async (n) => {
			const ana = await pedirComoPersona(deps, app, n, { idUsuario: ANA, idTrabajador: "t-ana" });
			const hub = env.TenantHub.get(env.TenantHub.idFromName(n.tenantId));
			expect(await hub.autorizarPersona(n.tenantId, HANDY, ana.token, null)).toMatchObject({
				ok: true,
				actor: { idUsuario: ANA, idTrabajador: "t-ana", rol: "Camarero" },
			});
			expect(await hub.autorizarPersona(n.tenantId, HANDY, ana.token, { permiso: "servicio.vender" })).toMatchObject({ ok: true });
			for (const exigencia of [{ permiso: "caja.cerrar" }, { administrador: true }, { permiso: "no.existe" }]) {
				expect(await hub.autorizarPersona(n.tenantId, HANDY, ana.token, exigencia)).toEqual({
					ok: false,
					error: "permiso_denegado",
					status: 403,
				});
			}
			for (const [deviceId, token] of [[OTRA_HANDY, ana.token], [HANDY, TOKEN_INVENTADO], [HANDY, null]] as const) {
				expect(await hub.autorizarPersona(n.tenantId, deviceId, token, null)).toEqual({ ok: false, error: "sesion_caducada", status: 403 });
			}
		});
	});

	it("la alarma diaria purga las que ya no valen por el tiempo, y deja las demás", async () => {
		await conNegocioFirmado(
			deps,
			"sesion-alarma",
			async (n) => {
				await pedirComoPersona(deps, app, n, { idUsuario: ANA });
				await pedirComoPersona(deps, app, n, { idUsuario: PEDRO, deviceId: OTRA_HANDY });
				await enLaBaseDe(n, (sql) =>
					sql.exec("UPDATE _Sesion_Personal SET Usado_Ms = ? WHERE Device_Id = ?;", Date.now() - INACTIVIDAD_MS - 1, HANDY),
				);
				await enElHub(n.tenantId, (hub: any) => hub.alarma());
				expect((await sesionesDe(n)).map((f) => f.ID_Usuario)).toEqual([PEDRO]);
			},
			{ otraHandy: true },
		);
	});

	it("la baja del aparato cierra su sesión", async () => {
		await conNegocioFirmado(deps, "sesion-baja", async (n) => {
			await pedirComoPersona(deps, app, n, { idUsuario: ANA });
			expect(await sesionesDe(n)).toHaveLength(1);
			await env.TenantHub.get(env.TenantHub.idFromName(n.tenantId)).revocarDispositivo(HANDY);
			expect(await sesionesDe(n)).toEqual([]);
		});
	});
});

describe("la tabla de las sesiones (tenantHub.sesiones.ts)", () => {
	it("mirar, cerrar y purgar no la crean; abrir sí; y lo de cada cual sólo toca lo suyo", async () => {
		await enElHub("sesiones-tabla", async (hub: any) => {
			const sql = hub.state.storage.sql;
			crearEsquemaTenant(sql);
			const hayTabla = () => sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_Sesion_Personal';").toArray().length > 0;
			const ahora = Date.parse(`${DIA}T06:00:00Z`);

			expect(await comprobarSesionPersonal(sql, { deviceId: "h1", token: TOKEN_INVENTADO, ahoraMs: ahora })).toEqual({
				ok: false,
				motivo: "sesion_caducada",
			});
			cerrarSesionPersonal(sql, "h1", "x");
			cerrarSesionesDelAparato(sql, "h1");
			cerrarTodasLasSesiones(sql);
			expect(purgarSesionesCaducadas(sql, ahora)).toBe(0);
			expect(hayTabla()).toBe(false);

			sql.exec(
				`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
				 VALUES (?, (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ana@bar.test', 'h', 'Ana', 1);`,
				ANA,
			);
			const huella = await huellaDelPin(1, "h");
			const abrir = (deviceId: string, ms: number) => abrirSesionPersonal(sql, { deviceId, idUsuario: ANA, huella, ahoraMs: ms });
			const t1 = await abrir("h1", ahora);
			await abrir("h2", ahora - INACTIVIDAD_MS - 1);
			await abrir("h3", ahora - 2 * MIN);
			expect(hayTabla()).toBe(true);
			expect((await comprobarSesionPersonal(sql, { deviceId: "h1", token: t1, ahoraMs: ahora })).ok).toBe(true);

			// La purga se lleva sólo la que ya no vale por el tiempo.
			expect(purgarSesionesCaducadas(sql, ahora)).toBe(1);
			const quedan = () => sql.exec("SELECT Device_Id FROM _Sesion_Personal ORDER BY Device_Id;").toArray().map((f: any) => f.Device_Id);
			expect(quedan()).toEqual(["h1", "h3"]);
			// Cerrar con otro hash no toca nada; la baja del aparato, la suya.
			cerrarSesionPersonal(sql, "h1", await sha256HexStr(TOKEN_INVENTADO));
			expect(quedan()).toEqual(["h1", "h3"]);
			cerrarSesionPersonal(sql, "h1", await sha256HexStr(t1));
			expect(quedan()).toEqual(["h3"]);
			await abrir("h1", ahora);
			cerrarSesionesDelAparato(sql, "h3");
			expect(quedan()).toEqual(["h1"]);
			cerrarTodasLasSesiones(sql);
			expect(quedan()).toEqual([]);
		});
	});
});

// ─── La guarda del lote (seguridad-7) ──────────────────────────────────────────────────────────────
//
// Entre la marca de la ruta y el lote hay esperas (el cuerpo, el turno del log, la Main), y ahí pueden
// entrar el logout de la persona o la Main que le quita el permiso. Una ruta de prueba con la marca de
// verdad y `apply` de verdad, contra el motor real con su Main conectada: lo que pasa «entre medias» se
// provoca dentro del handler, después de la marca y antes de escribir.

const TENANT_LOTE = "sesion-guarda-del-lote";
const APARATO = "handy-de-ana";

describe("la sesión y el permiso, otra vez dentro del lote", () => {
	it("una sesión cerrada, o un permiso quitado, entre la marca y el lote no escribe; si no, entra sin replicar la guarda", async () => {
		await enElHub(TENANT_LOTE, async (hub: any) => {
			const montada = await montarMainEnElHub(hub, TENANT_LOTE, { recovering: false });
			const sql = montada.sql;
			sql.exec(
				`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
				 VALUES (?, (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero'), 'ana@bar.test', 'h', 'Ana', 1);`,
				ANA,
			);
			const local: HubLocal = {
				identidad: { tenantId: TENANT_LOTE, deviceId: APARATO, token: "", licHash: "", rol: "handy", enlaceHastaMs: Date.now() + 8 * HORA },
				base: () => hub.getTenantDb(TENANT_LOTE),
				sql: async () => sql,
				aplicar: (p) => hub.aplicar(p),
				estaAprovisionado: () => true,
				aprovisionar: () => hub.aprovisionar(TENANT_LOTE),
				abrirSesionPersonal: (deviceId, idUsuario, huella) => abrirSesionPersonal(sql, { deviceId, idUsuario, huella, ahoraMs: Date.now() }),
				sesionPersonal: (deviceId, token) => comprobarSesionPersonal(sql, { deviceId, token, ahoraMs: Date.now() }),
				cerrarSesionPersonal: async (deviceId, tokenHash) => cerrarSesionPersonal(sql, deviceId, tokenHash),
			};
			const token = await local.abrirSesionPersonal(APARATO, ANA, await huellaDelPin(1, "h"));

			let entreMedias: () => void = () => {};
			const ruta = new Hono();
			ruta.onError((e: any, c) => c.json({ ok: false, error: e.code ?? String(e) }, e.status ?? 500));
			ruta.use("*", async (c: any, next) => {
				c.set("tenantId", TENANT_LOTE);
				c.set("deviceId", APARATO);
				c.set("rol", "handy");
				c.set("enlaceHastaMs", local.identidad.enlaceHastaMs);
				await next();
			});
			ruta.post("/zona/:id", conPermiso("servicio.vender"), async (c) => {
				entreMedias();
				const id = c.req.param("id");
				const r = await apply(c, {
					commandName: "prueba_zona",
					command: { type: "tenantDb.exec", payload: { sql: "INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES (?1, ?1);", args: [id] } },
					cloudPayload: { id },
				});
				return c.json({ ok: true, r });
			});
			ruta.post("/admin/zona/:id", soloAdministrador(), async (c) => {
				entreMedias();
				const id = c.req.param("id");
				const r = await apply(c, {
					commandName: "prueba_zona",
					command: {
						type: "tenantDb.transaction",
						payload: { steps: [{ kind: "execute", sql: "INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES (?1, ?1);", args: [id] }] },
					},
					cloudPayload: { id },
				});
				return c.json({ ok: true, r });
			});
			const escribir = (id: string, prefijo = "/zona") =>
				dentroDelHub(local, async () => {
					const res = await ruta.request(`${prefijo}/${id}`, {
						method: "POST",
						headers: { "X-Sesion-Personal": token, "X-Idempotency-Key": crypto.randomUUID() },
					});
					return { status: res.status, json: (await res.json()) as any };
				});
			const zonas = () => sql.exec("SELECT ID_Zona FROM Zonas WHERE ID_Zona LIKE 'z-%' ORDER BY ID_Zona;").toArray().map((f: any) => f.ID_Zona);

			// Con todo en su sitio entra, y devuelve su recuento como una escritura suelta.
			expect(await escribir("z-1")).toEqual({ status: 200, json: { ok: true, r: 1 } });
			// La guarda no se replica: el log lleva la escritura y nada de la sesión.
			const log = String(sql.exec("SELECT Statements_Json AS s FROM Sync_Changes ORDER BY Seq DESC LIMIT 1;").one().s);
			expect(log).toContain("INSERT INTO Zonas");
			expect(log).not.toContain("_Sesion_Personal");
			expect(log).not.toContain(await sha256HexStr(token));

			// Le quitan el permiso entre la marca y el lote.
			entreMedias = () =>
				sql.exec(
					"DELETE FROM Roles_Permisos WHERE Permiso = 'servicio.vender' AND ID_Rol = (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Camarero');",
				);
			expect(await escribir("z-2")).toEqual({ status: 403, json: { ok: false, error: "permiso_denegado" } });
			// Ya sin él, la marca la para antes.
			entreMedias = () => {};
			expect((await escribir("z-3")).json.error).toBe("permiso_denegado");
			sql.exec(
				"INSERT INTO Roles_Permisos (ID_Rol_Permiso, ID_Rol, Permiso) SELECT 'rp-vuelta', ID_Rol, 'servicio.vender' FROM Roles WHERE Nombre_Rol = 'Camarero';",
			);

			// Lo de un Administrador (en un lote de varios pasos): si deja de serlo entre la marca y el lote,
			// no escribe; siéndolo, sí.
			const rolDeAna = (rol: string) =>
				sql.exec("UPDATE Usuarios SET ID_Rol = (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = ?) WHERE ID_Usuario = ?;", rol, ANA);
			rolDeAna("Administrador");
			entreMedias = () => rolDeAna("Camarero");
			expect(await escribir("z-5", "/admin/zona")).toEqual({ status: 403, json: { ok: false, error: "permiso_denegado" } });
			rolDeAna("Administrador");
			entreMedias = () => {};
			expect((await escribir("z-6", "/admin/zona")).status).toBe(200);
			rolDeAna("Camarero");

			// Le cambian el PIN, o le quitan «entra sin PIN», entre la marca y el lote: su sesión ya no es la
			// que se abrió (seguridad-6), y esta escritura tampoco entra. Con el de antes, vuelve a valer.
			const cambiosDelPin: [string, string][] = [
				["UPDATE Usuarios SET Password_Hash = 'otro-pin' WHERE ID_Usuario = ?;", "UPDATE Usuarios SET Password_Hash = 'h' WHERE ID_Usuario = ?;"],
				["UPDATE Usuarios SET Sin_PIN = 0 WHERE ID_Usuario = ?;", "UPDATE Usuarios SET Sin_PIN = 1 WHERE ID_Usuario = ?;"],
			];
			for (const [i, [cambio, vuelta]] of cambiosDelPin.entries()) {
				entreMedias = () => sql.exec(cambio, ANA);
				expect(await escribir(`z-pin-${i}`), cambio).toEqual({ status: 403, json: { ok: false, error: "sesion_caducada" } });
				sql.exec(vuelta, ANA);
			}
			entreMedias = () => {};

			// Cierra sesión entre la marca y el lote.
			entreMedias = () => sql.exec("DELETE FROM _Sesion_Personal;");
			expect(await escribir("z-4")).toEqual({ status: 403, json: { ok: false, error: "sesion_caducada" } });
			expect(zonas()).toEqual(["z-1", "z-6"]);
		});
	});

	it("las marcas: la Main pasa sin persona, un rol que falta pide sesión, y fuera del TenantHub no hay sesión", async () => {
		const ruta = new Hono();
		ruta.use("*", async (c: any, next) => {
			const rol = c.req.header("x-rol-de-prueba");
			if (rol) c.set("rol", rol);
			c.set("enlaceHastaMs", Date.now() + HORA);
			await next();
		});
		ruta.get("/con-sesion", conSesion(), (c) => c.json({ ok: true }));
		ruta.get("/con-permiso", conPermiso("caja.cerrar"), (c) => c.json({ ok: true }));
		ruta.get("/admin", soloAdministrador(), (c) => c.json({ ok: true }));
		ruta.get("/sin-sesion", sinSesion("prueba"), (c) => c.json({ ok: true }));
		for (const r of ["/con-sesion", "/con-permiso", "/admin", "/sin-sesion"]) {
			expect((await ruta.request(r, { headers: { "x-rol-de-prueba": "tpv" } })).status, r).toBe(200);
		}
		// Fuera del TenantHub, ni una Handy ni un rol que falta tienen sesión que mirar.
		for (const r of ["/con-sesion", "/con-permiso", "/admin"]) {
			for (const cabeceras of [{ "x-rol-de-prueba": "handy" }, {}] as Record<string, string>[]) {
				const res = await ruta.request(r, { headers: cabeceras });
				expect([res.status, ((await res.json()) as any).error], r).toEqual([403, "sesion_caducada"]);
			}
		}
		expect((await ruta.request("/sin-sesion", { headers: { "x-rol-de-prueba": "handy" } })).status).toBe(200);
		expect(() => conPermiso("no.existe")).toThrow(/catálogo/);
		expect(() => sinSesion(" ")).toThrow(/motivo/);
	});
});

// ─── RI-28-AUD: quien firma es la persona de la sesión (9.17(2)) ─────────────────────────────────

/** Encargada: gestiona las tareas de todos. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-00000000e0e0";
/** Administradora: elimina fichas. */
const ADMINISTRADORA = "0192f7a4-3b1c-7d2e-8f00-00000000f0f0";

const SEMILLA_AUTORIA = [
	"INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES ('zona-1', 'Sala')",
	...["mesa-1", "mesa-2", "mesa-3"].map(
		(m, i) =>
			`INSERT INTO Mesas (ID_Mesa, ID_Zona, Numero_Mesa, Capacidad, Ubicacion_X, Ubicacion_Y, Shape, Width, Height) VALUES ('${m}', 'zona-1', '${i + 1}', 4, 0, 0, 'rect', 80, 80)`,
	),
	"INSERT INTO Categorias_Producto (ID_Categoria, Nombre) VALUES ('cat-1', 'Bebidas')",
	"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('cafe', 'cat-1', 'Café', 130)",
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 SELECT '${PEDRO}', ID_Rol, 'pedro@bar.test', 'h', 'Pedro' FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-pedro', '${PEDRO}')`,
	// Ana, como la deja `pedirComoPersona` (entra sin PIN), para poder asignarle tareas antes de entrar.
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
	 SELECT '${ANA}', ID_Rol, '${ANA}@persona.test', 'sin-pin', 'Ana', 1 FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	`INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-ana', '${ANA}')`,
	// La comanda de Pedro, que abrió él: Ana le añade una línea.
	`INSERT INTO Comandas (ID_Comanda, Canal, ID_Mesa, ID_Trabajador, Fecha_Hora_Apertura, Estado, Abierta_Por)
	 VALUES ('c-pedro', 'MESA', 'mesa-2', 't-pedro', '2026-11-14 10:00:00', 'Abierta', '${PEDRO}')`,
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-ana', 'Barrer', '2026-11-14 10:00:00')",
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-pedro', 'Fregar', '2026-11-14 10:00:00')",
	"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('tarea-de-los-dos', 'Reponer', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-ana', 't-ana', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-pedro', 't-pedro', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-de-los-dos', 't-ana', '2026-11-14 10:00:00')",
	"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At) VALUES ('tarea-de-los-dos', 't-pedro', '2026-11-14 10:00:00')",
];

/** El negocio con su carta, sus mesas, Pedro, Ana y sus tareas, y una Main conectada y lista. */
const conAutoria = (nombre: string, prueba: (n: Negocio) => Promise<void>) =>
	conElNegocio(`ri-28-aud-${nombre}`, SEMILLA_AUTORIA, prueba);

/** Ana entra en la Handy (ya sembrada, con su ficha). */
const anaEntra = (n: Negocio) => como(n, { idUsuario: ANA, idTrabajador: "t-ana", sembrar: false });

/** El estado de una asignación y quién la finalizó. */
const asignacion = async (n: Negocio, tarea: string, trabajador: string) =>
	(
		await filas(
			n,
			"SELECT Estado AS estado, Finalizada_Por AS por FROM Tarea_Asignaciones WHERE ID_Tarea = ? AND ID_Trabajador = ?;",
			tarea,
			trabajador,
		)
	)[0];

/** Lo que manda quien se hace pasar por Pedro: todos los nombres con los que alguna vez ha viajado alguien. */
const COMO_PEDRO = {
	id_usuario: PEDRO,
	id_trabajador: "t-pedro",
	id_trabajador_o_usuario: PEDRO,
	abierta_por: PEDRO,
	anadida_por: PEDRO,
	finalizada_por: PEDRO,
};

const YA_FINALIZADA = "Esa tarea ya está finalizada.";

describe("RI-28-AUD · lo que se firma sale de la sesión, no del cuerpo (9.17(2))", () => {
	it("con la sesión de Ana y el id de Pedro en el cuerpo: Abierta_Por y Anadida_Por son de Ana", async () => {
		await conAutoria("comandas", async (n) => {
			const ana = await anaEntra(n);

			// Mesas: abrir o retomar, y abrir.
			expect((await ana("POST", "/v1/mesas/comandas/abrir-o-retomar", { ...COMO_PEDRO, id_mesa: "mesa-1" })).status).toBe(200);
			expect((await ana("POST", "/v1/mesas/comandas", { ...COMO_PEDRO, id_mesa: "mesa-3" })).status).toBe(200);
			// Una línea en la comanda de Pedro: la comanda sigue siendo de quien la abrió.
			const linea = await ana("POST", "/v1/mesas/lineas", { ...COMO_PEDRO, id_comanda: "c-pedro", id_producto: "cafe", cantidad: 1 });
			expect(linea.status).toBe(200);

			// Venta rápida: el ticket, su línea y la línea que recrea un ticket que aquí aún no estaba.
			const ticket = await ana("POST", "/v1/venta-rapida/comandas/barra", { ...COMO_PEDRO, id_comanda: "t-barra" });
			expect([ticket.status, ticket.json?.id_comanda]).toEqual([200, "t-barra"]);
			for (const [comanda, cantidad] of [["t-barra", 1], ["t-recreado", 2]] as const) {
				const r = await ana("POST", "/v1/venta-rapida/lineas", { ...COMO_PEDRO, id_comanda: comanda, id_producto: "cafe", cantidad });
				expect(r.status, comanda).toBe(200);
			}

			expect(await filas(n, "SELECT COALESCE(ID_Mesa, ID_Comanda) AS donde, Abierta_Por AS por FROM Comandas ORDER BY 1;")).toEqual([
				{ donde: "mesa-1", por: ANA },
				{ donde: "mesa-2", por: PEDRO },
				{ donde: "mesa-3", por: ANA },
				{ donde: "t-barra", por: ANA },
				{ donde: "t-recreado", por: ANA },
			]);
			expect(await filas(n, "SELECT ID_Comanda AS comanda, Anadida_Por AS por FROM Detalle_Comanda ORDER BY 1;")).toEqual([
				{ comanda: "c-pedro", por: ANA },
				{ comanda: "t-barra", por: ANA },
				{ comanda: "t-recreado", por: ANA },
			]);
		});
	});

	it("finalizar la propia con el id de Pedro: se finaliza la de Ana, firmada por Ana, y una sola vez", async () => {
		await conAutoria("tarea-propia", async (n) => {
			const ana = await anaEntra(n);
			expect((await ana("POST", "/v1/tareas/tarea-de-los-dos/finalizar", COMO_PEDRO)).status).toBe(200);
			expect(await asignacion(n, "tarea-de-los-dos", "t-ana")).toEqual({ estado: "FINALIZADA", por: ANA });
			expect(await asignacion(n, "tarea-de-los-dos", "t-pedro")).toEqual({ estado: "PENDIENTE", por: null });

			// Otra vez: ya está finalizada, con la frase de la Main, y no se vuelve a firmar.
			const otra = await ana("POST", "/v1/tareas/tarea-de-los-dos/finalizar", {});
			expect([otra.status, otra.json?.code, otra.json?.error, otra.json?.message]).toEqual([409, "conflict", "tarea_ya_finalizada", YA_FINALIZADA]);
			expect(await asignacion(n, "tarea-de-los-dos", "t-ana")).toEqual({ estado: "FINALIZADA", por: ANA });
		});
	});

	it("finalizar la de otro: sin tareas.gestionar, permiso_denegado; con él, firma quien gestiona; ya finalizada, 409; no asignada, 404", async () => {
		await conAutoria("tarea-de-otro", async (n) => {
			const ana = await anaEntra(n);
			const sinPermiso = await ana("POST", "/v1/tareas/tarea-pedro/finalizar-asignacion", { id_trabajador: "t-pedro" });
			expect([sinPermiso.status, sinPermiso.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(await asignacion(n, "tarea-pedro", "t-pedro")).toEqual({ estado: "PENDIENTE", por: null });

			const encargada = await como(n, { idUsuario: ENCARGADA, rol: "Encargado", deviceId: OTRA_HANDY });
			// El cuerpo lleva el destinatario; quien firma, aunque el cuerpo diga otra cosa, es la encargada.
			const hecha = await encargada("POST", "/v1/tareas/tarea-pedro/finalizar-asignacion", { ...COMO_PEDRO, id_trabajador: "t-pedro" });
			expect([hecha.status, hecha.json]).toEqual([200, { ok: true }]);
			expect(await asignacion(n, "tarea-pedro", "t-pedro")).toEqual({ estado: "FINALIZADA", por: ENCARGADA });

			// La de Ana en la compartida, por la encargada: después, ni ella ni Ana la vuelven a firmar.
			expect((await encargada("POST", "/v1/tareas/tarea-de-los-dos/finalizar-asignacion", { id_trabajador: "t-ana" })).status).toBe(200);
			const otraVez: [typeof ana, string, unknown][] = [
				[encargada, "/v1/tareas/tarea-pedro/finalizar-asignacion", { id_trabajador: "t-pedro" }],
				[ana, "/v1/tareas/tarea-de-los-dos/finalizar", {}],
			];
			for (const [quien, ruta, cuerpo] of otraVez) {
				const r = await quien("POST", ruta, cuerpo);
				expect([r.status, r.json?.error, r.json?.message], ruta).toEqual([409, "tarea_ya_finalizada", YA_FINALIZADA]);
			}
			expect(await asignacion(n, "tarea-pedro", "t-pedro")).toEqual({ estado: "FINALIZADA", por: ENCARGADA });
			expect(await asignacion(n, "tarea-de-los-dos", "t-ana")).toEqual({ estado: "FINALIZADA", por: ENCARGADA });

			// Una asignación que no existe: no se crea. Con su frase (no «a ti»: no es el asignado).
			const ajena = await encargada("POST", "/v1/tareas/tarea-ana/finalizar-asignacion", { id_trabajador: "t-pedro" });
			expect([ajena.status, ajena.json?.error]).toEqual([404, "asignacion_no_existe"]);
			expect(await valor(n, "SELECT COUNT(*) FROM Tarea_Asignaciones WHERE ID_Tarea = 'tarea-ana';")).toBe(1);

			// Los asignados dicen quién la finalizó sólo cuando no fue el propio asignado.
			expect((await ana("POST", "/v1/tareas/tarea-ana/finalizar", {})).status).toBe(200);
			const asignados = async (tarea: string) =>
				(await encargada("GET", `/v1/tareas/${tarea}/asignados`)).json.map((f: any) => [f.ID_Trabajador, f.Estado, f.Finalizada_Por_Nombre]);
			// `pedirComoPersona` siembra a la encargada con su id por nombre y sin apellido.
			expect(await asignados("tarea-de-los-dos")).toEqual([
				["t-ana", "FINALIZADA", ENCARGADA],
				["t-pedro", "PENDIENTE", null],
			]);
			expect(await asignados("tarea-ana")).toEqual([["t-ana", "FINALIZADA", null]]);
		});
	});
});

describe("RI-28-AUD · lo que firmó cuenta como historia del trabajador (9.13)", () => {
	it("quitar a quien sólo añadió una línea a la comanda de otro lo retira, no lo borra", async () => {
		await conAutoria("historia", async (n) => {
			const ana = await anaEntra(n);
			expect((await ana("POST", "/v1/mesas/lineas", { id_comanda: "c-pedro", id_producto: "cafe", cantidad: 1 })).status).toBe(200);
			// Su fichaje de hoy (sin él no entra, RI-83) también es historia: se quita, para que la única
			// sea la línea.
			await enLaBaseDe(n, (sql) => sql.exec("DELETE FROM Fichajes WHERE ID_Usuario = ?;", ANA));

			const admin = await como(n, { idUsuario: ADMINISTRADORA, rol: "Administrador", deviceId: OTRA_HANDY });
			const r = await admin("DELETE", "/v1/trabajadores/t-ana");
			expect([r.status, r.json]).toEqual([200, { retirado: true }]);
			expect(
				await filas(n, "SELECT Archivado_En IS NOT NULL AS retirada, Estado AS estado FROM Usuarios WHERE ID_Usuario = ?;", ANA),
			).toEqual([{ retirada: 1, estado: "Inactivo" }]);
			// Y la línea sigue diciendo quién la añadió.
			expect(await valor(n, "SELECT Anadida_Por FROM Detalle_Comanda WHERE ID_Comanda = 'c-pedro';")).toBe(ANA);
		});
	});
});
