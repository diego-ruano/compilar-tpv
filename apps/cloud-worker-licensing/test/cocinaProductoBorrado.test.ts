// test/cocinaProductoBorrado.test.ts
//
// FK-FIRMAS: `Detalle_Comanda.ID_Producto` va sin FK. Un lado borra un producto que allí no tiene
// historia mientras el otro le añade una línea; al replicar, la línea entra con un id que ya no está
// en `Productos`. Esa línea sigue en cocina, en el plano, en la comanda y en la barra, y pasa por
// cocina o no según se decidió al añadirla (`pasaPorCocina`). El mismo supuesto en la Main:
// `mesas::tests_linea_de_un_producto_borrado` (tpv-infra-sqlite), y el contraste de las dos en los
// casos `*_producto_borrado` del contrato de lectura.

import { describe, expect, it } from "vitest";

import { clienteLocal } from "../src/durableObjects/tenantHub.sqlite";
import { kitchenList, lineas, mesasMetaAll } from "../src/domains/mesas/mesas.queries";
import { listComandas } from "../src/domains/venta_rapida/venta_rapida.queries";
import { crearEsquemaTenant } from "./helpers/esquemaTenant";
import { enElHub } from "./helpers/hub";

/**
 * Una mesa con un plato y una caña, y un ticket de barra con un plato, añadidos como los añade el
 * worker (`Estado_Cocina` 'PENDIENTE' el plato y NULL la caña en la mesa; la barra, siempre
 * 'PENDIENTE'); y después los dos productos borrados, con las FK puestas, que es lo que llega al
 * replicar el borrado del otro lado.
 */
function sembrar(sql: any) {
	crearEsquemaTenant(sql);
	for (const s of [
		"INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES ('z1', 'Salon');",
		"INSERT INTO Mesas (ID_Mesa, ID_Zona, Numero_Mesa, Capacidad, Ubicacion_X, Ubicacion_Y, Shape, Width, Height) VALUES ('m1', 'z1', '1', 4, 0, 0, 'rect', 80, 80);",
		"INSERT INTO Categorias_Producto (ID_Categoria, Nombre, Pasa_Cocina) VALUES ('platos', 'Platos', 1);",
		"INSERT INTO Categorias_Producto (ID_Categoria, Nombre, Pasa_Cocina) VALUES ('bebidas', 'Bebidas', 0);",
		"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('croquetas', 'platos', 'Croquetas', 750);",
		"INSERT INTO Productos (ID_Producto, ID_Categoria, Nombre, Precio_Venta) VALUES ('cana', 'bebidas', 'Caña', 200);",
		"INSERT INTO Comandas (ID_Comanda, Canal, ID_Mesa, Fecha_Hora_Apertura, Estado) VALUES ('mesa', 'MESA', 'm1', datetime('now','localtime'), 'Abierta');",
		"INSERT INTO Comandas (ID_Comanda, Canal, Fecha_Hora_Apertura, Estado) VALUES ('barra', 'BARRA', datetime('now','localtime'), 'Abierta');",
		"INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, ID_Producto, Nombre_Producto, Cantidad, Precio_Unitario, Estado_Cocina) VALUES ('d1', 'mesa', 'croquetas', 'Croquetas', 2, 750, 'PENDIENTE');",
		"INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, ID_Producto, Nombre_Producto, Cantidad, Precio_Unitario, Estado_Cocina) VALUES ('d2', 'mesa', 'cana', 'Caña', 1, 200, NULL);",
		"INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, ID_Producto, Nombre_Producto, Cantidad, Precio_Unitario, Estado_Cocina) VALUES ('d3', 'barra', 'croquetas', 'Croquetas', 1, 750, 'PENDIENTE');",
		"DELETE FROM Productos WHERE ID_Producto IN ('croquetas', 'cana');",
	]) {
		sql.exec(s);
	}
}

describe("la línea de un producto que ya no existe (FK-FIRMAS)", () => {
	it("sigue en cocina con su nombre, y la bebida no", async () => {
		await enElHub("cocina-producto-borrado-tablero", async (hub: any) => {
			sembrar(hub.state.storage.sql);
			const cocina = await kitchenList(clienteLocal(hub.state.storage));
			// Las dos abiertas en el mismo instante: desempata la clave de la comanda.
			expect(cocina.map((r) => [r.ID_Comanda, r.ID_Detalle, r.Nombre_Producto])).toEqual([
				["barra", "d3", "Croquetas"],
				["mesa", "d1", "Croquetas"],
			]);
		});
	});

	it("el plano la cuenta pendiente de cocina", async () => {
		await enElHub("cocina-producto-borrado-plano", async (hub: any) => {
			sembrar(hub.state.storage.sql);
			const plano = await mesasMetaAll(clienteLocal(hub.state.storage), null);
			expect(plano.mesas.m1.pendientesCocina).toBe(1);
			expect(plano.mesas.m1.pendientesPago).toBe(2);
		});
	});

	it("la comanda dice lo mismo que el tablero", async () => {
		await enElHub("cocina-producto-borrado-comanda", async (hub: any) => {
			sembrar(hub.state.storage.sql);
			const filas = await lineas(clienteLocal(hub.state.storage), "mesa");
			expect(filas.map((l) => [l.Nombre, l.Pasa_Cocina])).toEqual([
				["Croquetas", 1],
				["Caña", 0],
			]);
		});
	});

	it("el ticket de barra la cuenta pendiente de cocina", async () => {
		await enElHub("cocina-producto-borrado-barra", async (hub: any) => {
			sembrar(hub.state.storage.sql);
			const tickets = await listComandas(clienteLocal(hub.state.storage), 50);
			expect(tickets.find((t) => t.ID_Comanda === "barra")?.Pendientes_Cocina).toBe(1);
		});
	});
});
