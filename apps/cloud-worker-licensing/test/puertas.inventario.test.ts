// test/puertas.inventario.test.ts
//
// SEC-SESION · Las puertas de `/v1/inventario`, por la `app` entera: la petición sale firmada por la
// Handy, pasa por `tenantAuth` en el Worker, `alHub` la lleva al TenantHub del negocio y allí la marca
// de la ruta mira la sesión personal de verdad, abierta por `POST /v1/login/login`. Se fija:
//
//   · sin sesión, `sesion_caducada` en todas;
//   · las lecturas, cualquiera con su sesión (en la Main no tienen gate); cada escritura, con la
//     capacidad de su comando en la Main (`catalogo.editar`, `catalogo.borrar`, `stock.*`), y sin ella
//     `permiso_denegado` sin escribir nada;
//   · quien da de alta un lote, un producto con existencias o ajusta unas es la persona de la sesión,
//     aunque el cuerpo traiga el id de otra;
//   · guardar la ficha de un producto lo decide la nube con los permisos de la sesión: sin
//     `catalogo.precios` se conservan el precio y el IVA y no se da de alta nada; sin `stock.recibir`, un
//     alta con existencias no entra; editando, las existencias no se tocan;
//   · y lo vuelve a mirar dentro del lote: un permiso quitado entre la marca y el lote no escribe;
//   · la Main lee como siempre, y en lo que necesita persona no tiene ninguna: `permiso_denegado`.
//
// Lo que hace cada ruta con sus dobles, en `guardasEnElLote`, `precioNegativo` y los arneses de contrato.

import { describe, expect, it } from "vitest";

import { OTRA_HANDY } from "./helpers/negocioFirmado";
import {
	como,
	conElNegocio,
	entreLaMarcaYElLote,
	filas,
	laMain,
	respuestas,
	rolCon,
	sinNadie,
	todas,
	valor,
	type Ruta,
} from "./helpers/puertasDelDominio";

/** Encargada: todo el catálogo y las existencias. */
const ANA = "0192f7a4-3b1c-7d2e-8f00-00000000a1a1";
/** Camarero sin sesión: su id es el que se cuela en los cuerpos. */
const PEDRO = "0192f7a4-3b1c-7d2e-8f00-00000000b2b2";
/** Limpieza: ningún permiso del inventario. */
const LOLA = "0192f7a4-3b1c-7d2e-8f00-00000000c3c3";
/** Edita la carta, pero no sus precios. */
const PACO = "0192f7a4-3b1c-7d2e-8f00-00000000d4d4";
/** Edita la carta y sus precios, pero no recibe existencias. */
const RITA = "0192f7a4-3b1c-7d2e-8f00-00000000e5e5";

const SEMILLA = [
	"INSERT INTO Categorias_Producto (ID_Categoria, Nombre) VALUES ('cat-1', 'Bebidas'), ('cat-vacia', 'Vacía')",
	"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta, IVA_Percent, Stock_Suelto) VALUES ('cafe', 'cat-1', 'Café', 150, 10, 10)",
	"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('te', 'cat-1', 'Té', 120)",
	"INSERT INTO Lotes_Producto (ID_Lote, ID_Producto, Codigo_Lote, Stock_Disponible, Fecha_Entrada) VALUES ('lote-1', 'cafe', 'L1', 5, '2026-11-01 10:00:00')",
	"INSERT INTO Categorias_Ingrediente (ID_Categoria_Ingrediente, Nombre) VALUES ('ci-1', 'Lácteos'), ('ci-borrar', 'Sobrante')",
	"INSERT INTO Ingredientes (ID_Ingrediente, ID_Categoria_Ingrediente, Nombre) VALUES ('ing-borrar', 'ci-1', 'Nata')",
	`INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre)
	 SELECT '${PEDRO}', ID_Rol, 'pedro@bar.test', 'h', 'Pedro' FROM Roles WHERE Nombre_Rol = 'Camarero'`,
	...rolCon("Carta sin precios", ["catalogo.editar"]),
	...rolCon("Carta con precios", ["catalogo.editar", "catalogo.precios"]),
];

const LECTURAS: Ruta[] = [
	["GET", "/v1/inventario/categorias"],
	["GET", "/v1/inventario/proveedores-mini"],
	["GET", "/v1/inventario/productos?categoria=cat-1"],
	["GET", "/v1/inventario/resumen"],
	["GET", "/v1/inventario/alergenos"],
	["GET", "/v1/inventario/ingredientes"],
	["GET", "/v1/inventario/productos/cafe/ingredientes"],
	["GET", "/v1/inventario/productos/cafe/lotes"],
	["GET", "/v1/inventario/productos/cafe"],
];

/** Un producto con lo que manda la pantalla, y lo que mandaba de más una Handy de antes. */
const producto = (id: string | null, extra: Record<string, unknown> = {}) => ({
	id_producto: id,
	id_categoria: "cat-1",
	// El nombre es único en la carta.
	nombre: `Producto ${id ?? "sin id"}`,
	precio_venta: 200,
	ids_alergenos: [],
	id_usuario: PEDRO,
	conservar_precio: false,
	...extra,
});

/** Las escrituras, en un orden en el que todas salen bien, con el id de Pedro donde se colaba. */
const ESCRITURAS: Ruta[] = [
	["POST", "/v1/inventario/ingredientes/categorias", { id_categoria_ingrediente: null, nombre: "Verduras" }],
	["POST", "/v1/inventario/ingredientes", { id_ingrediente: null, nombre: "Leche", id_categoria_ingrediente: "ci-1" }],
	["DELETE", "/v1/inventario/ingredientes/ing-borrar"],
	["DELETE", "/v1/inventario/ingredientes/categorias/ci-borrar"],
	["POST", "/v1/inventario/categorias", { id_categoria: null, nombre: "Postres", nombre_imagen: "", ruta_imagen: "", vendible: true, pasa_cocina: false }],
	["POST", "/v1/inventario/productos", producto("zumo", { stock_suelto: 4 })],
	["DELETE", "/v1/inventario/productos/te"],
	["DELETE", "/v1/inventario/categorias/cat-vacia"],
	["POST", "/v1/inventario/lotes", { id_lote: "lote-2", id_producto: "cafe", codigo_lote: "L2", stock_disponible: 3, id_usuario: PEDRO }],
	["PUT", "/v1/inventario/lotes/lote-1", { id_lote: "lote-1", id_producto: "cafe", codigo_lote: "L1-bis" }],
	["PATCH", "/v1/inventario/lotes/lote-1", { stock_visto: 5, stock_nuevo: 4, motivo: null, id_usuario: PEDRO }],
	["PATCH", "/v1/inventario/productos/cafe/stock-suelto", { stock_visto: 10, stock_nuevo: 8, motivo: null, id_usuario: PEDRO }],
];

/** Las que necesitan a la persona: el autor de unas existencias, o sus permisos para la ficha. */
const CON_PERSONA = ESCRITURAS.filter(([metodo, ruta]) =>
	[
		"POST /v1/inventario/productos",
		"POST /v1/inventario/lotes",
		"PATCH /v1/inventario/lotes/lote-1",
		"PATCH /v1/inventario/productos/cafe/stock-suelto",
	].includes(`${metodo} ${ruta}`),
);

/** Lo que dejan las escrituras: si no ha cambiado, no ha entrado ninguna. */
async function foto(n: Parameters<typeof filas>[0]) {
	return {
		categorias: await valor(n, "SELECT COUNT(*) FROM Categorias_Producto"),
		productos: await valor(n, "SELECT COUNT(*) FROM Productos"),
		ingredientes: await valor(n, "SELECT COUNT(*) FROM Ingredientes"),
		categoriasIngrediente: await valor(n, "SELECT COUNT(*) FROM Categorias_Ingrediente"),
		lotes: await filas(n, "SELECT ID_Lote, Codigo_Lote, Stock_Disponible FROM Lotes_Producto ORDER BY ID_Lote"),
		suelto: await valor(n, "SELECT Stock_Suelto FROM Productos WHERE ID_Producto = 'cafe'"),
		movimientos: await valor(n, "SELECT COUNT(*) FROM Movimientos_Stock"),
	};
}

describe("SEC-SESION · /v1/inventario sin sesión", () => {
	it("una Handy sin nadie dentro no lee ni escribe; la Main lee, y donde hace falta persona no tiene", async () => {
		await conElNegocio("puertas-inventario-sin-sesion", SEMILLA, async (n) => {
			const antes = await foto(n);
			const rutas = [...LECTURAS, ...ESCRITURAS];
			expect(await respuestas(sinNadie(n), rutas)).toEqual(todas(rutas, 403, "sesion_caducada"));

			expect(await respuestas(laMain(n), LECTURAS)).toEqual(todas(LECTURAS, 200, null));
			// La Main escribe en su base; si pidiera éstas, no hay persona que firme las existencias.
			expect(CON_PERSONA).toHaveLength(4);
			expect(await respuestas(laMain(n), CON_PERSONA)).toEqual(todas(CON_PERSONA, 403, "permiso_denegado"));
			expect(await foto(n)).toEqual(antes);
		});
	});
});

describe("SEC-SESION · /v1/inventario con la sesión", () => {
	it("las lecturas, cualquiera; cada escritura, con su capacidad; y el autor es la persona de la sesión", async () => {
		await conElNegocio("puertas-inventario-con-sesion", SEMILLA, async (n) => {
			const antes = await foto(n);
			const lola = await como(n, { idUsuario: LOLA, rol: "Limpieza" });
			expect(await respuestas(lola, LECTURAS)).toEqual(todas(LECTURAS, 200, null));
			expect(await respuestas(lola, ESCRITURAS)).toEqual(todas(ESCRITURAS, 403, "permiso_denegado"));
			expect(await foto(n)).toEqual(antes);

			const ana = await como(n, { idUsuario: ANA, rol: "Encargado", idTrabajador: "t-ana" });
			expect(await respuestas(ana, ESCRITURAS)).toEqual(todas(ESCRITURAS, 200, null));
			expect(await valor(n, "SELECT Codigo_Lote FROM Lotes_Producto WHERE ID_Lote = 'lote-1'")).toBe("L1-bis");
			expect(await valor(n, "SELECT COUNT(*) FROM Productos WHERE ID_Producto = 'te'")).toBe(0);

			// El alta del lote, la del suelto del producto nuevo y los dos ajustes: todos de Ana, ninguno de
			// Pedro, que es quien decía el cuerpo.
			expect(
				await filas(
					n,
					`SELECT COALESCE(ID_Lote, ID_Producto) AS de, Tipo AS tipo, Delta AS delta, ID_Usuario AS quien
					 FROM Movimientos_Stock ORDER BY de, tipo`,
				),
			).toEqual([
				{ de: "cafe", tipo: "AJUSTE", delta: -2, quien: ANA },
				{ de: "lote-1", tipo: "AJUSTE", delta: -1, quien: ANA },
				{ de: "lote-2", tipo: "ALTA", delta: 3, quien: ANA },
				{ de: "zumo", tipo: "ALTA", delta: 4, quien: ANA },
			]);
		});
	});
});

describe("SEC-SESION · guardar la ficha de un producto lo decide la nube", () => {
	it("sin catalogo.precios se conservan el precio y el IVA, y no se da de alta nada", async () => {
		await conElNegocio("puertas-inventario-sin-precios", SEMILLA, async (n) => {
			const paco = await como(n, { idUsuario: PACO, rol: "Carta sin precios" });
			// Aunque diga que no los conserve: lo decide la nube.
			const editar = await paco("POST", "/v1/inventario/productos", {
				...producto("cafe", { nombre: "Café solo", precio_venta: 999, iva_percent: 21, stock_suelto: 50 }),
			});
			expect(editar).toMatchObject({ status: 200, json: { id_producto: "cafe" } });
			expect(await filas(n, "SELECT Nombre, Precio_Venta, IVA_Percent, Stock_Suelto FROM Productos WHERE ID_Producto = 'cafe'")).toEqual([
				{ Nombre: "Café solo", Precio_Venta: 150, IVA_Percent: 10, Stock_Suelto: 10 },
			]);

			for (const id of ["nuevo-1", null]) {
				const alta = await paco("POST", "/v1/inventario/productos", producto(id));
				expect([alta.status, alta.json?.code], String(id)).toEqual([403, "permiso_denegado"]);
			}
			expect(await valor(n, "SELECT COUNT(*) FROM Productos")).toBe(2);
			expect(await valor(n, "SELECT COUNT(*) FROM Movimientos_Stock")).toBe(0);
		});
	});

	it("con catalogo.precios y sin stock.recibir, el precio cambia y un alta con existencias no entra", async () => {
		await conElNegocio("puertas-inventario-sin-recibir", SEMILLA, async (n) => {
			const rita = await como(n, { idUsuario: RITA, rol: "Carta con precios", deviceId: OTRA_HANDY });
			const editar = await rita("POST", "/v1/inventario/productos", producto("cafe", { nombre: "Café", precio_venta: 180, iva_percent: 21, stock_suelto: 50 }));
			expect(editar.status).toBe(200);
			// Editando, las existencias no se tocan (RI-55): no piden nada.
			expect(await filas(n, "SELECT Precio_Venta, IVA_Percent, Stock_Suelto FROM Productos WHERE ID_Producto = 'cafe'")).toEqual([
				{ Precio_Venta: 180, IVA_Percent: 21, Stock_Suelto: 10 },
			]);

			const conExistencias = await rita("POST", "/v1/inventario/productos", producto("nuevo-1", { stock_suelto: 5 }));
			expect([conExistencias.status, conExistencias.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(await valor(n, "SELECT COUNT(*) FROM Productos WHERE ID_Producto = 'nuevo-1'")).toBe(0);

			// Sin existencias, o con cero (como la Main), sí.
			expect((await rita("POST", "/v1/inventario/productos", producto("nuevo-2"))).status).toBe(200);
			expect((await rita("POST", "/v1/inventario/productos", producto("nuevo-3", { stock_suelto: 0 }))).status).toBe(200);
			expect(
				await filas(n, "SELECT ID_Producto, Precio_Venta, Stock_Suelto FROM Productos WHERE ID_Producto LIKE 'nuevo-%' ORDER BY ID_Producto"),
			).toEqual([
				{ ID_Producto: "nuevo-2", Precio_Venta: 200, Stock_Suelto: null },
				{ ID_Producto: "nuevo-3", Precio_Venta: 200, Stock_Suelto: 0 },
			]);
			expect(await filas(n, "SELECT ID_Producto, Delta, ID_Usuario FROM Movimientos_Stock")).toEqual([
				{ ID_Producto: "nuevo-3", Delta: 0, ID_Usuario: RITA },
			]);
		});
	});

	it("lo que pide la ficha se vuelve a mirar dentro del lote: un permiso quitado entre la marca y el lote no escribe", async () => {
		await conElNegocio("puertas-inventario-en-el-lote", SEMILLA, async (n, hub) => {
			const ana = await como(n, { idUsuario: ANA, rol: "Encargado" });
			const quitar = (permiso: string) => (sql: any) =>
				sql.exec(
					"DELETE FROM Roles_Permisos WHERE Permiso = ? AND ID_Rol = (SELECT ID_Rol FROM Roles WHERE Nombre_Rol = 'Encargado');",
					permiso,
				);

			// Pasa la marca con los precios, y se los quitan antes del lote: no cambia el precio.
			let dejar = entreLaMarcaYElLote(hub, quitar("catalogo.precios"));
			const precio = await ana("POST", "/v1/inventario/productos", producto("cafe", { nombre: "Café", precio_venta: 999, iva_percent: 21 }));
			dejar();
			expect([precio.status, precio.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(await valor(n, "SELECT Precio_Venta FROM Productos WHERE ID_Producto = 'cafe'")).toBe(150);

			// Y con las existencias de un alta, lo mismo.
			dejar = entreLaMarcaYElLote(hub, quitar("stock.recibir"));
			const alta = await ana("POST", "/v1/inventario/productos", producto("nuevo-1", { stock_suelto: 5 }));
			dejar();
			expect([alta.status, alta.json?.code]).toEqual([403, "permiso_denegado"]);
			expect(await valor(n, "SELECT COUNT(*) FROM Productos WHERE ID_Producto = 'nuevo-1'")).toBe(0);
			expect(await valor(n, "SELECT COUNT(*) FROM Movimientos_Stock")).toBe(0);
		});
	});
});
