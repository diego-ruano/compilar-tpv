// test/puertas.clientes.test.ts
//
// SEC-SESION · Las puertas de `/v1/clientes`, por la `app` entera y con la sesión personal de verdad
// (`helpers/puertasDelDominio.ts`): todas piden `clientes.gestionar`, como sus comandos en la Main (un
// camarero lo tiene; quien limpia, no). Sin sesión, `sesion_caducada`; sin la capacidad,
// `permiso_denegado` sin escribir nada; con ella, entran; la Main, como siempre.

import { describe, expect, it } from "vitest";

import { como, conElNegocio, filas, laMain, respuestas, sinNadie, todas, type Ruta } from "./helpers/puertasDelDominio";

const LUIS = "0192f7a4-3b1c-7d2e-8f00-00000005b2b2";
const LOLA = "0192f7a4-3b1c-7d2e-8f00-00000005c3c3";

const SEMILLA = ["INSERT INTO Clientes (ID_Cliente, Nombre, Email) VALUES ('cli-1', 'Ana Gil', 'ana@correo.test')"];

const LECTURAS: Ruta[] = [
	["GET", "/v1/clientes/overview?ranking=todos"],
	["GET", "/v1/clientes/cli-1/form"],
];

const ESCRITURAS: Ruta[] = [
	["POST", "/v1/clientes", { id_cliente: "cli-2", nombre: "Pepe Ruiz" }],
	["PUT", "/v1/clientes/cli-1", { nombre: "Ana Gil Mora", email: "ana@correo.test" }],
];

const clientes = (n: Parameters<typeof filas>[0]) => filas(n, "SELECT ID_Cliente, Nombre FROM Clientes ORDER BY ID_Cliente");

describe("SEC-SESION · /v1/clientes", () => {
	it("sin sesión, sesion_caducada; sin clientes.gestionar, permiso_denegado; con él, entran", async () => {
		await conElNegocio("puertas-clientes", SEMILLA, async (n) => {
			const rutas = [...LECTURAS, ...ESCRITURAS];
			expect(await respuestas(sinNadie(n), rutas)).toEqual(todas(rutas, 403, "sesion_caducada"));
			const lola = await como(n, { idUsuario: LOLA, rol: "Limpieza" });
			expect(await respuestas(lola, rutas)).toEqual(todas(rutas, 403, "permiso_denegado"));
			expect(await clientes(n)).toEqual([{ ID_Cliente: "cli-1", Nombre: "Ana Gil" }]);

			const luis = await como(n, { idUsuario: LUIS, rol: "Camarero" });
			expect(await respuestas(luis, rutas)).toEqual(todas(rutas, 200, null));
			expect(await clientes(n)).toEqual([
				{ ID_Cliente: "cli-1", Nombre: "Ana Gil Mora" },
				{ ID_Cliente: "cli-2", Nombre: "Pepe Ruiz" },
			]);

			expect(await respuestas(laMain(n), LECTURAS)).toEqual(todas(LECTURAS, 200, null));
		});
	});
});
