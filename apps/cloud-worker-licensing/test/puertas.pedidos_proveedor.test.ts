// test/puertas.pedidos_proveedor.test.ts
//
// SEC-SESION · Las puertas de `/v1/pedidos-proveedor`, por la `app` entera y con la sesión personal de
// verdad (`helpers/puertasDelDominio.ts`): todas piden `pedidos.gestionar`, como sus comandos en la
// Main, también la página (una lectura por POST). Sin sesión, `sesion_caducada`; sin la capacidad,
// `permiso_denegado` sin escribir nada; con ella, entran. Lo que hace cada ruta, en
// `pedidosProveedor.test.ts`.

import { describe, expect, it } from "vitest";

import { como, conElNegocio, filas, laMain, respuestas, sinNadie, todas, type Ruta } from "./helpers/puertasDelDominio";

const ANA = "0192f7a4-3b1c-7d2e-8f00-00000002a1a1";
const LUIS = "0192f7a4-3b1c-7d2e-8f00-00000002b2b2";

const SEMILLA = ["INSERT INTO Proveedores (ID_Proveedor, Nombre_Empresa, Email) VALUES ('pr-1', 'Cafés Ñandú', 'pedidos@nandu.test')"];

const linea = { id_linea: "l-1", nombre_producto: "Café en grano", cantidad: 2, precio_unitario: 150, unidad: "kg" };
const pedido = { id_proveedor: "pr-1", email_destino: "pedidos@nandu.test", notas: null, lineas: [linea] };

/** En un orden en el que todas salen bien: la página, crear, editar el borrador y cancelarlo. */
const RUTAS: Ruta[] = [
	["POST", "/v1/pedidos-proveedor/pagina", { limit: 10, offset: 0, search: null }],
	["POST", "/v1/pedidos-proveedor", { id_pedido: "p-1", ...pedido }],
	["PUT", "/v1/pedidos-proveedor/p-1", { ...pedido, notas: "urgente" }],
	["PUT", "/v1/pedidos-proveedor/p-1/estado", { estado: "cancelado", fecha_envio: null }],
];

describe("SEC-SESION · /v1/pedidos-proveedor", () => {
	it("sin sesión, sesion_caducada; sin pedidos.gestionar, permiso_denegado; con él, entran", async () => {
		await conElNegocio("puertas-pedidos", SEMILLA, async (n) => {
			expect(await respuestas(sinNadie(n), RUTAS)).toEqual(todas(RUTAS, 403, "sesion_caducada"));
			// Un camarero no hace pedidos.
			const luis = await como(n, { idUsuario: LUIS, rol: "Camarero" });
			expect(await respuestas(luis, RUTAS)).toEqual(todas(RUTAS, 403, "permiso_denegado"));
			expect(await filas(n, "SELECT ID_Pedido FROM Pedidos_Proveedor")).toEqual([]);

			const ana = await como(n, { idUsuario: ANA, rol: "Encargado" });
			expect(await respuestas(ana, RUTAS)).toEqual(todas(RUTAS, 200, null));
			expect(await filas(n, "SELECT ID_Pedido, Estado, Notas FROM Pedidos_Proveedor")).toEqual([
				{ ID_Pedido: "p-1", Estado: "cancelado", Notas: "urgente" },
			]);

			// La Main pasa sin persona (la página es una lectura).
			const pagina = await laMain(n)("POST", "/v1/pedidos-proveedor/pagina", { limit: 10, offset: 0, search: null });
			expect(pagina.status).toBe(200);
		});
	});
});
