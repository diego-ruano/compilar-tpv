// test/helpers/negocioFirmado.ts
//
// Un negocio entero para probar por el camino de verdad: su base en su TenantHub, y en una base
// central propia (`helpers/central.ts`) su licencia, su Main y una Handy, cada una con su clave. Las
// peticiones salen firmadas como las del cliente Rust (`sign_device_proof`).
//
// La central es un objeto `BaseCentral` de verdad, nuevo para cada negocio, y le llega lo mismo que en
// producción por los dos caminos:
//   · el del Worker (`tenantAuth`, las rutas que se quedan en él), por `n.entorno`. `pedirFirmado` y
//     `pedirComo` lo ponen solos; quien le pida a la `app` directamente, `{ ...env, ...n.entorno }`;
//   · el del TenantHub del negocio (`getCentralDb`, y `getDb` en las rutas que se ejecutan dentro),
//     porque `prueba` corre dentro de él con la central puesta (`enElHub(…, { central })`).
// Lo que le llega por cualquiera de los dos queda apuntado en `n.central`, y `n.interceptarLaCentral`
// provoca en su stub lo que haga falta (que no conteste, que tarde).
//
// El test pasa la firma de sesión y cómo olvidar la caché de licencias, cargadas después de sus
// `vi.mock`.

import { env as entorno } from "cloudflare:test";
import * as ed from "@noble/ed25519";

import { centralDePrueba, centralQueApunta, desvio, filasDe, negocioEnLaCentral, type Atender } from "./central";
import { ensureEd25519Sha512 } from "./ed25519";
import { enElHub } from "./hub";
import type { Env } from "../../src/env";
import { horaLocalEn } from "../../src/domains/reservas_web/horaDelNegocio";
import { bytesToB64 } from "../../src/server/utils/base64";
import { sha256HexBytes, sha256HexStr } from "../../src/server/utils/crypto";

const env = entorno as any;

export const MAIN = "main-firmada";
export const HANDY = "handy-firmada";
/** SEC-SESION: otra Handy del mismo negocio, sólo con `otraHandy` (la de otra persona, otro aparato). */
export const OTRA_HANDY = "handy-firmada-2";
const LIC_HASH = "hash-negocio-firmado";

const SEMILLAS: Record<string, Uint8Array> = {
	[MAIN]: new Uint8Array(32).fill(21),
	[HANDY]: new Uint8Array(32).fill(22),
	[OTRA_HANDY]: new Uint8Array(32).fill(23),
};

export type Negocio = {
	tenantId: string;
	/** Lo que se le ha pedido a la base central del negocio, desde el Worker y desde su TenantHub, en orden (`centralQueApunta`). */
	central: string[];
	/** Lo que lleva el `env` de una ruta para que su `getDb` llegue a la central del negocio. */
	entorno: Pick<Env, "BaseCentral">;
	/** Ejecuta SQL en la base central y devuelve sus filas, por debajo de sus guardas y sin que cuente en `central`. */
	enCentral: (sql: string, ...args: unknown[]) => Promise<Record<string, any>[]>;
	/** Desde ahora, lo que se pida a la central pasa por `atender` (después de apuntarlo); con `null`, va directo. */
	interceptarLaCentral: (atender: Atender | null) => void;
};

export type Dependencias = {
	firmarSesion: (env: any, claims: { tenantId: string; deviceId: string; licHash: string }) => Promise<string>;
	olvidarLicenciasCacheadas: () => void;
};

/**
 * Monta el negocio `nombre` (con licencia en vigor y, salvo `sinBase`, aprovisionado) y corre
 * `prueba` con él, dentro de su TenantHub (cuyo motor recibe).
 *
 * SEC-SESION: la Handy, con el enlace de una recién vinculada (8 horas), salvo que `enlaceDeLaHandy`
 * diga otro (`null`, sin enlace, o uno ya pasado). Con `otraHandy`, también `OTRA_HANDY`, vinculada
 * como una recién vinculada.
 */
export async function conNegocioFirmado<R>(
	deps: Dependencias,
	nombre: string,
	prueba: (n: Negocio, hub: any) => Promise<R>,
	opciones: { sinBase?: boolean; enlaceDeLaHandy?: number | null; otraHandy?: boolean } = {},
): Promise<R> {
	deps.olvidarLicenciasCacheadas();
	const tenantId = `negocio-firmado-${nombre}`;
	if (!opciones.sinBase) await env.TenantHub.get(env.TenantHub.idFromName(tenantId)).aprovisionar(tenantId);

	ensureEd25519Sha512();
	const base = await centralDePrueba();
	await negocioEnLaCentral(base, {
		tenantId,
		main: MAIN,
		licenseId: `lic-${nombre}`,
		licenseKeyHash: LIC_HASH,
		dispositivos: await Promise.all(
			(
				[
					[MAIN, "tpv"],
					[HANDY, "handy"],
					...(opciones.otraHandy ? [[OTRA_HANDY, "handy"]] : []),
				] as [string, "tpv" | "handy"][]
			).map(async ([deviceId, rol]) => ({
				deviceId,
				rol,
				pubkeyB64: bytesToB64(await ed.getPublicKeyAsync(SEMILLAS[deviceId])),
				...(deviceId === HANDY && opciones.enlaceDeLaHandy !== undefined ? { enlaceHastaMs: opciones.enlaceDeLaHandy } : {}),
			})),
		),
	});

	const { atender, desviar } = desvio();
	const central = centralQueApunta(base, atender);
	const n: Negocio = {
		tenantId,
		central: central.pedido,
		entorno: central.entorno,
		enCentral: (texto, ...args) => filasDe(base, texto, ...args),
		interceptarLaCentral: desviar,
	};
	return enElHub(tenantId, (hub: any) => prueba(n, hub), { central });
}

/** Ejecuta `sembrar` sobre la base del negocio, dentro de su TenantHub. */
export function enLaBaseDe(n: Negocio, sembrar: (sql: any) => void): Promise<void> {
	return enElHub(n.tenantId, (hub: any) => sembrar(hub.state.storage.sql));
}

/** La «ahora» del cliente, como la manda la app: hora local sin zona (en los tests, UTC). */
function ahora(): string {
	return new Date().toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Una petición firmada por `deviceId` (`MAIN` o `HANDY`), lista para `app.request` o para el
 * `fetch` del worker. `cuerpo` se manda como JSON; `bytes`, tal cual (un PDF, una imagen); sin
 * ninguno de los dos, la petición va sin cuerpo. La firma cubre el camino como lo verá el worker,
 * ya normalizado por la URL (`..`, `%2e%2e`), igual que lo firma el cliente Rust.
 */
export async function peticionFirmada(
	deps: Pick<Dependencias, "firmarSesion">,
	n: Negocio,
	deviceId: string,
	metodo: string,
	ruta: string,
	opciones: { cuerpo?: unknown; bytes?: Uint8Array; cabeceras?: Record<string, string> } = {},
): Promise<Request> {
	const token = await deps.firmarSesion(env, { tenantId: n.tenantId, deviceId, licHash: LIC_HASH });
	const cuerpo =
		opciones.bytes ??
		(opciones.cuerpo === undefined ? new Uint8Array() : new TextEncoder().encode(JSON.stringify(opciones.cuerpo)));
	const ts = Date.now();
	const url = new URL(`https://tpv-api.test${ruta}`);
	const firmada = url.pathname + url.search;
	const mensaje = ["DEVICE_PROOF", ts, metodo, firmada, await sha256HexStr(token), await sha256HexBytes(cuerpo)].join("\n");
	const firma = bytesToB64(await ed.signAsync(new TextEncoder().encode(mensaje), SEMILLAS[deviceId]));
	return new Request(`https://tpv-api.test${ruta}`, {
		method: metodo,
		headers: {
			authorization: `Bearer ${token}`,
			"X-Device-Ts": String(ts),
			"X-Device-Sig": firma,
			"X-Client-Now": ahora(),
			...(metodo === "GET" ? {} : { "X-Idempotency-Key": crypto.randomUUID() }),
			...(opciones.cuerpo === undefined ? {} : { "content-type": "application/json" }),
			...opciones.cabeceras,
		},
		...(opciones.cuerpo === undefined && opciones.bytes === undefined ? {} : { body: cuerpo }),
	});
}

/**
 * Un POST firmado por la Main y pedido a la `app` entera, con la central del negocio. `entorno` pisa
 * variables del de la suite.
 */
export async function pedirFirmado(
	deps: Pick<Dependencias, "firmarSesion">,
	app: { request: (peticion: Request, init: undefined, env: any) => Response | Promise<Response> },
	n: Negocio,
	ruta: string,
	opciones: { cuerpo?: unknown; cabeceras?: Record<string, string>; entorno?: Record<string, unknown> } = {},
): Promise<Response> {
	const peticion = await peticionFirmada(deps, n, MAIN, "POST", ruta, {
		// Las rutas que se piden así validan un cuerpo JSON; sin nada que mandar, uno vacío.
		cuerpo: opciones.cuerpo ?? {},
		cabeceras: opciones.cabeceras,
	});
	return app.request(peticion, undefined, { ...env, ...n.entorno, ...opciones.entorno });
}

/**
 * Una petición firmada por `deviceId` (`MAIN` o `HANDY`) a la `app` entera, con la central del
 * negocio: su estado, su cuerpo y cuántos viajes ha hecho al TenantHub (`hub-ruta`). Es el camino
 * desplegado: `tenantAuth` en el Worker, `alHub`, `ejecutarRuta` y la ruta dentro del DO con el rol
 * de la identidad.
 */
export async function pedirComo(
	deps: Pick<Dependencias, "firmarSesion">,
	app: { request: (peticion: Request, init: undefined, env: any) => Response | Promise<Response> },
	n: Negocio,
	deviceId: string,
	metodo: string,
	ruta: string,
	cuerpo?: unknown,
): Promise<{ status: number; json: any; viajes: number }> {
	const res = await app.request(await peticionFirmada(deps, n, deviceId, metodo, ruta, { cuerpo }), undefined, {
		...env,
		...n.entorno,
	});
	const texto = await res.text();
	let json: any = null;
	try {
		json = texto ? JSON.parse(texto) : null;
	} catch {
		json = texto;
	}
	return { status: res.status, json, viajes: viajes(res, "hub-ruta") };
}

/** Cuántos viajes de un tramo cuenta el `Server-Timing` (`hub-ruta;dur=12;desc="1"`). */
export function viajes(respuesta: Response, tramo: string): number {
	const tiempos = respuesta.headers.get("Server-Timing") ?? "";
	const m = new RegExp(`(?:^|, )${tramo};dur=[\\d.]+;desc="(\\d+)"`).exec(tiempos);
	return m ? Number(m[1]) : 0;
}

// ── SEC-SESION · Pedir como una persona de la Handy ─────────────────────────────────────────────

/** Una persona que entra en una Handy del negocio (`pedirComoPersona`). */
export type Persona = {
	idUsuario: string;
	/** Su rol, por el nombre (`Roles.Nombre_Rol`). Por defecto, Camarero. */
	rol?: string;
	/** Con su ficha de trabajador, si se da. */
	idTrabajador?: string;
	/** Se siembra (con `Sin_PIN = 1`) salvo `false`: ya está en la base, como la haya dejado el test. */
	sembrar?: boolean;
	/** Se ficha su entrada de hoy salvo `false` (para probar que sin fichar no entra, RI-83). */
	fichar?: boolean;
	/** El aparato con el que entra: `HANDY`, salvo que se diga otro. */
	deviceId?: string;
};

/** Lo que contesta una petición a la `app` entera, como `pedirComo`. */
export type Respuesta = { status: number; json: any; viajes: number };

/** Una persona con su sesión personal abierta en una Handy. */
export type PersonaConSesion = {
	idUsuario: string;
	/** El token de su sesión: lo que lleva la cabecera `X-Sesion-Personal`. */
	token: string;
	/** Lo que contestó el login (`LoginOk` y la sesión). */
	login: any;
	/**
	 * Una petición de su Handy, firmada, con su sesión puesta, a la `app` entera. `token` cambia lo que
	 * lleva la cabecera (`null`: ninguna) y `deviceId`, el aparato que firma.
	 */
	pedir: (
		metodo: string,
		ruta: string,
		cuerpo?: unknown,
		opciones?: { token?: string | null; deviceId?: string; cabeceras?: Record<string, string> },
	) => Promise<Respuesta>;
};

/** El texto de una respuesta, como JSON si lo es. */
async function leer(res: Response): Promise<Respuesta> {
	const texto = await res.text();
	let json: any = null;
	try {
		json = texto ? JSON.parse(texto) : null;
	} catch {
		json = texto;
	}
	return { status: res.status, json, viajes: viajes(res, "hub-ruta") };
}

/**
 * Una petición firmada por `deviceId`, con `token` en la cabecera de la sesión personal (sin ella si es
 * `null`), a la `app` entera.
 */
export async function pedirConSesion(
	deps: Pick<Dependencias, "firmarSesion">,
	app: { request: (peticion: Request, init: undefined, env: any) => Response | Promise<Response> },
	n: Negocio,
	deviceId: string,
	token: string | null,
	metodo: string,
	ruta: string,
	cuerpo?: unknown,
	cabeceras: Record<string, string> = {},
): Promise<Respuesta> {
	const peticion = await peticionFirmada(deps, n, deviceId, metodo, ruta, {
		cuerpo,
		cabeceras: { ...(token === null ? {} : { "X-Sesion-Personal": token }), ...cabeceras },
	});
	return leer(await app.request(peticion, undefined, { ...env, ...n.entorno }));
}

/**
 * Siembra a la persona en la base del negocio (con `Sin_PIN = 1`: entra tocando su nombre, sin las
 * 100.000 vueltas del PIN), ficha su entrada de hoy en la hora del negocio (lo que deja `/punch`: sin
 * ella el login no la deja entrar, RI-83) y abre su sesión personal por el camino de verdad,
 * `POST /v1/login/login` desde su Handy. Devuelve con qué pedir como ella.
 */
export async function pedirComoPersona(
	deps: Pick<Dependencias, "firmarSesion">,
	app: { request: (peticion: Request, init: undefined, env: any) => Response | Promise<Response> },
	n: Negocio,
	persona: Persona,
): Promise<PersonaConSesion> {
	const deviceId = persona.deviceId ?? HANDY;
	await enLaBaseDe(n, (sql) => {
		if (persona.sembrar !== false) {
			sql.exec(
				`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre, Sin_PIN)
				 VALUES (?1, (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = ?2), ?1 || '@persona.test', 'sin-pin', ?1, 1)
				 ON CONFLICT(ID_Usuario) DO NOTHING;`,
				persona.idUsuario,
				persona.rol ?? "Camarero",
			);
			if (persona.idTrabajador) {
				sql.exec(
					"INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES (?, ?) ON CONFLICT DO NOTHING;",
					persona.idTrabajador,
					persona.idUsuario,
				);
			}
		}
		if (persona.fichar !== false) ficharEntrada(sql, persona.idUsuario);
	});
	const login = await pedirConSesion(deps, app, n, deviceId, null, "POST", "/v1/login/login", {
		id_usuario: persona.idUsuario,
		pin: "",
	});
	const token = login.json?.sesion_personal?.token;
	if (login.status !== 200 || typeof token !== "string") {
		throw new Error(`pedirComoPersona: el login de ${persona.idUsuario} no abrió sesión: ${login.status} ${JSON.stringify(login.json)}`);
	}
	return {
		idUsuario: persona.idUsuario,
		token,
		login: login.json,
		pedir: (metodo, ruta, cuerpo, opciones = {}) =>
			pedirConSesion(
				deps,
				app,
				n,
				opciones.deviceId ?? deviceId,
				opciones.token === undefined ? token : opciones.token,
				metodo,
				ruta,
				cuerpo,
				opciones.cabeceras,
			),
	};
}

/**
 * La entrada de hoy de `idUsuario`, en la hora del negocio (su `Zona_Horaria`), como la deja
 * `/v1/login/punch`. Si ya la tiene, nada.
 */
export function ficharEntrada(sql: any, idUsuario: string, ahoraMs = Date.now()): void {
	const zona = sql.exec("SELECT Zona_Horaria AS zona FROM Business_Settings WHERE ID = 1;").toArray()[0]?.zona;
	const ahora = horaLocalEn(String(zona ?? ""), ahoraMs);
	sql.exec(
		`INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Estado)
		 VALUES (?, ?, ?, 1, ?, 'ABIERTO') ON CONFLICT DO NOTHING;`,
		crypto.randomUUID(),
		idUsuario,
		ahora.slice(0, 10),
		ahora,
	);
}
