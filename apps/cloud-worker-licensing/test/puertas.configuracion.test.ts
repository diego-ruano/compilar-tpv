// test/puertas.configuracion.test.ts
//
// SEC-SESION · Las puertas de `/v1/configuracion`, por la `app` entera: la petición sale firmada por la
// Handy, pasa por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio y allí la marca
// de la ruta decide (`helpers/puertasDelDominio.ts`):
//
//   · los tres ajustes los lee la Handy en cada conexión nueva, haya alguien dentro o no (el login
//     enseña el nombre del negocio): leerlos no pide sesión (`sinSesion`), pero sí el enlace del
//     aparato vigente (`enlace_caducado`);
//   · cambiarlos es del administrador, como en la Main: una Handy sin sesión → 403 `sesion_caducada`;
//     quien no es administrador → 403 `permiso_denegado`, sin cambiar nada; siéndolo, se guardan;
//   · la Main lee y cambia como siempre.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY, conNegocioFirmado, pedirComo, HANDY, type Negocio } from "./helpers/negocioFirmado";
import { como, conElNegocio, deps, laMain, respuestas, sinNadie, todas, type Pedir, type Ruta } from "./helpers/puertasDelDominio";
import { app } from "../src/app";
import { MENSAJES } from "../src/lib/errorCodes";

/** Encargada: lo puede casi todo, pero no es administradora. */
const ENCARGADA = "0192f7a4-3b1c-7d2e-8f00-0000005e0e01";
/** La administradora. */
const ADMIN = "0192f7a4-3b1c-7d2e-8f00-000000500002";

const LEER: Ruta[] = [
	["GET", "/v1/configuracion/business"],
	["GET", "/v1/configuracion/ticket"],
	["GET", "/v1/configuracion/contact"],
];

const CAMBIAR: Ruta[] = [
	["PATCH", "/v1/configuracion/business", { patch: { business_name: "Bar de Ana" } }],
	["PATCH", "/v1/configuracion/ticket", { patch: { show_logo: false } }],
	["PATCH", "/v1/configuracion/contact", { patch: { contact_phone: "600000000" } }],
];

/** Lo que cambian los PATCH, leído por la Main. */
async function ajustes(n: Negocio): Promise<[unknown, unknown, unknown]> {
	const main = laMain(n);
	return [
		(await main("GET", "/v1/configuracion/business")).json?.business_name,
		(await main("GET", "/v1/configuracion/ticket")).json?.show_logo,
		(await main("GET", "/v1/configuracion/contact")).json?.contact_phone,
	];
}

describe("SEC-SESION · /v1/configuracion: leer es del arranque de la Handy, antes del login", () => {
	it("sin nadie dentro contesta; la Main, también", async () => {
		await conElNegocio("puertas-configuracion-leer", [], async (n) => {
			expect(await respuestas(sinNadie(n), LEER)).toEqual(todas(LEER, 200, null));
			expect(await respuestas(laMain(n), LEER)).toEqual(todas(LEER, 200, null));
		});
	});

	it("con el enlace del aparato vencido, enlace_caducado: desde casa no se lee", async () => {
		await conNegocioFirmado(
			deps,
			"puertas-configuracion-enlace",
			async (n) => {
				const handy: Pedir = (metodo, ruta, cuerpo) => pedirComo(deps, app, n, HANDY, metodo, ruta, cuerpo);
				expect(await respuestas(handy, LEER)).toEqual(todas(LEER, 403, "enlace_caducado"));
				const r = await handy("GET", "/v1/configuracion/business");
				expect(r.json?.message).toBe(MENSAJES.enlace_caducado);
			},
			{ enlaceDeLaHandy: Date.now() - 60 * 60 * 1000 },
		);
	});
});

describe("SEC-SESION · /v1/configuracion: cambiar es del administrador", () => {
	it("sin sesión, sesion_caducada; sin ser administradora, permiso_denegado y nada cambiado; siéndolo, se guarda", async () => {
		await conElNegocio("puertas-configuracion-cambiar", [], async (n) => {
			const antes = await ajustes(n);
			expect(antes).not.toEqual(["Bar de Ana", false, "600000000"]);

			expect(await respuestas(sinNadie(n), CAMBIAR)).toEqual(todas(CAMBIAR, 403, "sesion_caducada"));
			const encargada = await como(n, { idUsuario: ENCARGADA, rol: "Encargado" });
			expect(await respuestas(encargada, CAMBIAR)).toEqual(todas(CAMBIAR, 403, "permiso_denegado"));
			expect(await ajustes(n)).toEqual(antes);

			const admin = await como(n, { idUsuario: ADMIN, rol: "Administrador", deviceId: OTRA_HANDY });
			expect(await respuestas(admin, CAMBIAR)).toEqual(todas(CAMBIAR, 200, null));
			expect(await ajustes(n)).toEqual(["Bar de Ana", false, "600000000"]);
		});
	});

	it("la Main cambia como siempre, sin persona", async () => {
		await conElNegocio("puertas-configuracion-main", [], async (n) => {
			expect(await respuestas(laMain(n), CAMBIAR)).toEqual(todas(CAMBIAR, 200, null));
			expect(await ajustes(n)).toEqual(["Bar de Ana", false, "600000000"]);
		});
	});
});
