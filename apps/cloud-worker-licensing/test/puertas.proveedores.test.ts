// test/puertas.proveedores.test.ts
//
// SEC-SESION · Las puertas de `/v1/proveedores`, por la `app` entera y con la sesión personal de verdad
// (`helpers/puertasDelDominio.ts`): las lecturas, cualquiera con su sesión (en la Main sólo piden
// sesión: la pantalla la ve también quien sólo hace pedidos); guardar, borrar y vincular productos,
// `proveedores.gestionar`. Sin sesión, `sesion_caducada`; sin la capacidad, `permiso_denegado` sin
// escribir nada; la Main, como siempre.

import { describe, expect, it } from "vitest";

import { como, conElNegocio, filas, laMain, respuestas, sinNadie, todas, valor, type Ruta } from "./helpers/puertasDelDominio";

const ANA = "0192f7a4-3b1c-7d2e-8f00-00000001a1a1";
const LOLA = "0192f7a4-3b1c-7d2e-8f00-00000001c3c3";

const SEMILLA = [
	"INSERT INTO Proveedores (ID_Proveedor, Nombre_Empresa, Email) VALUES ('pr-1', 'Cafés Ñandú', 'pedidos@nandu.test'), ('pr-borrar', 'Viejo', NULL)",
	"INSERT INTO Categorias_Producto (ID_Categoria, Nombre) VALUES ('cat-1', 'Bebidas')",
	"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('cafe', 'cat-1', 'Café', 150)",
];

const LECTURAS: Ruta[] = [
	["GET", "/v1/proveedores"],
	["GET", "/v1/proveedores/categorias"],
	["GET", "/v1/proveedores/productos"],
	["GET", "/v1/proveedores/pr-1/productos"],
];

const ESCRITURAS: Ruta[] = [
	["POST", "/v1/proveedores", { id_proveedor: "pr-2", nombre_empresa: "Lácteos del Sur" }],
	["PUT", "/v1/proveedores/pr-1/vinculos", { producto_ids: ["cafe"] }],
	["DELETE", "/v1/proveedores/pr-borrar"],
];

async function foto(n: Parameters<typeof filas>[0]) {
	return {
		proveedores: await filas(n, "SELECT ID_Proveedor FROM Proveedores ORDER BY ID_Proveedor"),
		del1: await valor(n, "SELECT COUNT(*) FROM Productos WHERE ID_Proveedor = 'pr-1'"),
	};
}

describe("SEC-SESION · /v1/proveedores", () => {
	it("sin sesión, sesion_caducada en todas; la Main lee como siempre", async () => {
		await conElNegocio("puertas-proveedores-sin-sesion", SEMILLA, async (n) => {
			const antes = await foto(n);
			const rutas = [...LECTURAS, ...ESCRITURAS];
			expect(await respuestas(sinNadie(n), rutas)).toEqual(todas(rutas, 403, "sesion_caducada"));
			expect(await respuestas(laMain(n), LECTURAS)).toEqual(todas(LECTURAS, 200, null));
			expect(await foto(n)).toEqual(antes);
		});
	});

	it("las lecturas, cualquiera con su sesión; las escrituras, con proveedores.gestionar", async () => {
		await conElNegocio("puertas-proveedores-con-sesion", SEMILLA, async (n) => {
			const antes = await foto(n);
			const lola = await como(n, { idUsuario: LOLA, rol: "Limpieza" });
			expect(await respuestas(lola, LECTURAS)).toEqual(todas(LECTURAS, 200, null));
			expect(await respuestas(lola, ESCRITURAS)).toEqual(todas(ESCRITURAS, 403, "permiso_denegado"));
			expect(await foto(n)).toEqual(antes);

			const ana = await como(n, { idUsuario: ANA, rol: "Encargado" });
			expect(await respuestas(ana, ESCRITURAS)).toEqual(todas(ESCRITURAS, 200, null));
			expect(await foto(n)).toEqual({ proveedores: [{ ID_Proveedor: "pr-1" }, { ID_Proveedor: "pr-2" }], del1: 1 });
		});
	});
});
