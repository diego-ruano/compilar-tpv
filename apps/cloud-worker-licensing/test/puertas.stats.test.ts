// test/puertas.stats.test.ts
//
// SEC-SESION · Las puertas de `/v1/stats`, por la `app` entera y con la sesión personal de verdad
// (`helpers/puertasDelDominio.ts`): todas piden `estadisticas.ver`, como sus comandos en la Main. Sin
// sesión, `sesion_caducada`; sin la capacidad, `permiso_denegado`; con ella, y desde la Main, contestan.

import { describe, expect, it } from "vitest";

import { como, conElNegocio, laMain, respuestas, sinNadie, todas, type Ruta } from "./helpers/puertasDelDominio";

const ANA = "0192f7a4-3b1c-7d2e-8f00-00000004a1a1";
const LUIS = "0192f7a4-3b1c-7d2e-8f00-00000004b2b2";

const RUTAS: Ruta[] = [
	["GET", "/v1/stats/mesas?range=hoy"],
	["GET", "/v1/stats/productos/categorias"],
	["GET", "/v1/stats/productos?range=hoy"],
	["GET", "/v1/stats/reservas?range=hoy&turno=TODOS"],
	["GET", "/v1/stats/trabajadores?range=hoy"],
	["GET", "/v1/stats/clientes?range=hoy"],
	["GET", "/v1/stats/proveedores?range=hoy"],
];

describe("SEC-SESION · /v1/stats", () => {
	it("sin sesión, sesion_caducada; sin estadisticas.ver, permiso_denegado; con él, y la Main, contestan", async () => {
		await conElNegocio("puertas-stats", [], async (n) => {
			expect(await respuestas(sinNadie(n), RUTAS)).toEqual(todas(RUTAS, 403, "sesion_caducada"));
			const luis = await como(n, { idUsuario: LUIS, rol: "Camarero" });
			expect(await respuestas(luis, RUTAS)).toEqual(todas(RUTAS, 403, "permiso_denegado"));
			const ana = await como(n, { idUsuario: ANA, rol: "Encargado" });
			expect(await respuestas(ana, RUTAS)).toEqual(todas(RUTAS, 200, null));
			expect(await respuestas(laMain(n), RUTAS)).toEqual(todas(RUTAS, 200, null));
		});
	});
});
