// src/domains/inventario/inventario.commands.ts
//
// ESCRITURAS de inventario expresadas como comandos para el motor del DO
// (`tenantDb.transaction` / `tenantDb.exec`). El SQL es el mismo que el de la app
// local (tpv-infra-sqlite/inventario.rs). El DO los ejecuta en transacción, con
// idempotencia por Op_Id, y hace broadcast del cambio al confirmar.
//
// Patrón de ID: como la app usa `MAX(id)+1` explícito (no AUTOINCREMENT), aquí se
// calcula igual con un paso `value` + `$ref`, para que el ID quede en el resultado
// y viaje en el broadcast (la Main lo aplica con ese mismo ID).

import { redondearCantidad } from "../../lib/cantidad";
import { recortar } from "../../lib/texto";
import { nuevoId } from "../../lib/ids";
import type { ApplyCommand } from "../../lib/hub";
import { traeExistencias } from "./inventario.schemas";
import type {
	UpsertCategoriaInput,
	UpsertProductoInput,
	CreateLoteInput,
	UpdateLoteInput,
	AjusteLoteInput,
	AjusteStockSueltoInput,
} from "./inventario.schemas";

export type BuiltCommand = {
	commandName: string;
	command: ApplyCommand;
	cloudPayload: any;
};

const REF_ID = { $ref: "id" } as const;

function cleanOrNull(s: unknown): string | null {
	const t = recortar((s ?? "").toString());
	return t.length ? t : null;
}

function numOrNull(v: unknown): number | null {
	if (v == null) return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

/** Una cantidad de stock opcional, redondeada a milésimas (RI-26). */
function cantidadONull(v: unknown): number | null {
	const n = numOrNull(v);
	return n === null ? null : redondearCantidad(n);
}

function idOrNull(v: unknown): string | null {
	const s = recortar((v ?? "").toString());
	return s.length ? s : null;
}

function normalizeIds(ids: string[]): string[] {
	const set = new Set(
		(ids ?? []).map((s) => recortar((s ?? "").toString())).filter((s) => s.length > 0),
	);
	return Array.from(set).sort();
}

const SQL_UPSERT_PRODUCTO = `
	INSERT INTO Productos (ID_Producto, ID_Categoria, ID_Proveedor, Nombre, Precio_Venta, Stock_Minimo, Unidad_Medida, Nombre_Imagen, Ruta_Imagen, Cantidad_Pedido_Esperada, Stock_Suelto, IVA_Percent)
	VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
	ON CONFLICT(ID_Producto) DO UPDATE SET
		ID_Categoria = excluded.ID_Categoria,
		ID_Proveedor = excluded.ID_Proveedor,
		Nombre = excluded.Nombre,
		Precio_Venta = excluded.Precio_Venta,
		Stock_Minimo = excluded.Stock_Minimo,
		Unidad_Medida = excluded.Unidad_Medida,
		Nombre_Imagen = COALESCE(excluded.Nombre_Imagen, Productos.Nombre_Imagen),
		Ruta_Imagen = COALESCE(excluded.Ruta_Imagen, Productos.Ruta_Imagen),
		Cantidad_Pedido_Esperada = excluded.Cantidad_Pedido_Esperada,
		IVA_Percent = excluded.IVA_Percent;
`;

// RI-70: la edición sin precios sólo opera sobre un producto existente en la transacción.
// Si se borró desde la lectura de la ruta, no se transforma en un alta con precio arbitrario.
const SQL_UPSERT_SIN_PRECIOS = SQL_UPSERT_PRODUCTO
    .replace("VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        "SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12 WHERE EXISTS (SELECT 1 FROM Productos WHERE ID_Producto=?1)")
    .replace("Precio_Venta = excluded.Precio_Venta", "Precio_Venta = Productos.Precio_Venta")
    .replace("IVA_Percent = excluded.IVA_Percent", "IVA_Percent = Productos.IVA_Percent");

const SQL_UPSERT_CATEGORIA = `
	INSERT INTO Categorias_Producto (ID_Categoria, Nombre, Nombre_Imagen, Ruta_Imagen, Vendible, Pasa_Cocina)
	VALUES (?1, ?2, ?3, ?4, ?5, ?6)
	ON CONFLICT(ID_Categoria) DO UPDATE SET
		Nombre = excluded.Nombre,
		Nombre_Imagen = excluded.Nombre_Imagen,
		Ruta_Imagen = excluded.Ruta_Imagen,
		Vendible = excluded.Vendible,
		Pasa_Cocina = excluded.Pasa_Cocina;
`;

// Alta PURA (INV-02): un create con un ID_Lote existente es un no-op idempotente, nunca pisa
// Stock_Disponible (que descuadraría con Lote_Consumos). La edición usa updateLote / ajustarLote.
const SQL_INSERT_LOTE = `
	INSERT INTO Lotes_Producto
		(ID_Lote, ID_Producto, Codigo_Lote, Fecha_Entrada, Caducidad, Stock_Disponible, Coste_Unitario, ID_Proveedor, Notas)
	VALUES
		(?1, ?2, ?3, COALESCE(NULLIF(?4, ''), datetime('now','localtime')), NULLIF(?5, ''), ?6, ?7, ?8, ?9)
	ON CONFLICT(ID_Lote) DO NOTHING;
`;

// Auditoría de stock (INV-01b): cada alta/ajuste deja un movimiento trazable. Fecha canónica
// (la congela resolveNowLiterals del worker antes de replicar).
//
// AUD-20: el 'ALTA' de un lote sólo entra si el lote no existe, y va DELANTE de su INSERT para que
// la condición mire la base antes del alta (la FK al lote la comprueba el COMMIT: el lote del DO
// abre con `defer_foreign_keys`). Con el id de un lote que ya existe, el alta pura no lo toca y
// tampoco queda un ALTA que descuadre la reconciliación. La condición viaja en la sentencia: la
// Main la vuelve a evaluar al aplicar la réplica. Espejo de `create_lote` en la Main.
const SQL_ALTA_DEL_LOTE = `
	INSERT INTO Movimientos_Stock
		(ID_Movimiento, ID_Lote, Tipo, Delta, Stock_Resultante, Motivo, ID_Usuario, Fecha)
	SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now','localtime')
	WHERE NOT EXISTS (SELECT 1 FROM Lotes_Producto WHERE ID_Lote = ?2);
`;

// RI-55: el movimiento del stock suelto de un producto nuevo (sin lote). AUD-20: igual que el del
// lote, delante del alta y sólo si el producto no existe. Dos altas del mismo id a la vez llegan las
// dos como nuevas, y la segunda es un DO UPDATE que no toca el suelto. Espejo de `guardar_producto` en
// la Main.
const SQL_ALTA_DEL_SUELTO = `
	INSERT INTO Movimientos_Stock
		(ID_Movimiento, ID_Producto, Tipo, Delta, Stock_Resultante, Motivo, ID_Usuario, Fecha)
	SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now','localtime')
	WHERE NOT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?2);
`;

/** Las sentencias que dejan a un producto con exactamente estos ingredientes (ids ya normalizados).
 *  Espejo de `sql_ingredientes_del_producto`. `idProducto` puede ser una referencia del lote. Sólo si
 *  el producto existe (Revisión 16, como los alérgenos en `upsertProducto`). */
function pasosIngredientesDelProducto(idProducto: unknown, ids: string[]): any[] {
	const pasos: any[] = [
		{ kind: "execute", sql: "DELETE FROM Producto_Ingredientes WHERE ID_Producto = ?1;", args: [idProducto] },
	];
	if (ids.length > 0) {
		pasos.push({
			kind: "execute",
			sql: `INSERT INTO Producto_Ingredientes (ID_Producto, ID_Ingrediente)
				SELECT ?1, value FROM json_each(?2)
				WHERE value IN (SELECT ID_Ingrediente FROM Ingredientes)
				  AND EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1)
				ON CONFLICT DO NOTHING;`,
			args: [idProducto, JSON.stringify(ids)],
		});
	}
	return pasos;
}

// UUIDv7: el id lo genera el cliente y lo envía. Si faltara, generamos uno aquí.
// Queda en `id` para que viaje en el broadcast y la Main lo aplique con el mismo id.
function idStep(provided?: string | null) {
	const id = recortar(provided ?? "") || nuevoId();
	return { kind: "value", saveAs: "id", sql: "SELECT ?1;", args: [id] };
}

export function createCategoria(input: UpsertCategoriaInput): BuiltCommand {
	const id = recortar(input.id_categoria ?? "") || nuevoId();
	const steps: any[] = [
		idStep(id),
		// INV-INC-03: un nombre que ya tiene otra se rechaza con su frase, antes de que el `UNIQUE`
		// lo haga con la del motor. Como en la Main (`create_categoria`).
		{
			kind: "guard",
			sql: "SELECT NOT EXISTS (SELECT 1 FROM Categorias_Producto WHERE Nombre = ?2 AND ID_Categoria <> ?1);",
			args: [id, recortar(input.nombre)],
			error: "categoria_repetida",
			status: 409,
		},
		{
			kind: "execute",
			sql: SQL_UPSERT_CATEGORIA,
			args: [
				REF_ID,
				recortar(input.nombre),
				recortar(input.nombre_imagen ?? ""),
				recortar(input.ruta_imagen ?? ""),
				input.vendible ? 1 : 0,
				input.pasa_cocina ? 1 : 0,
			],
		},
	];
	return {
		commandName: "inventario_create_categoria",
		command: { type: "tenantDb.transaction", payload: { steps, resultKey: "id" } },
		cloudPayload: input,
	};
}

// RI-55: el stock suelto sólo se escribe al CREAR el producto, con su movimiento de alta; editando
// la ficha se ignora (el formulario lo reescribía sin rastro). Se cambia con `ajustarStockSuelto`.
// Con `esNuevo` a `false` ni se mandan; a `true` sirve también para uno que ya existe, porque las dos
// sentencias del alta llevan su condición (el movimiento, `WHERE NOT EXISTS`; el producto, un
// `ON CONFLICT` que no toca el suelto), aquí y en la Main: es lo que hace la ruta, que no lee antes,
// salvo cuando sólo puede editar (`guardarProducto`).
//
// SEC-SESION · `soloSiExiste`: la persona de la sesión no puede dar de alta este producto (sin
// `catalogo.precios`, o sin `stock.recibir` con existencias, lo decide la ruta con sus permisos), así
// que la guarda del lote lo rechaza (`permiso_denegado`) si no existe ya; editándolo, entra.
export function upsertProducto(
	input: UpsertProductoInput,
	esNuevo: boolean,
	idUsuario: string,
	conservarPrecio = false,
	soloSiExiste = false,
): BuiltCommand {
	const stockSuelto = esNuevo ? cantidadONull(input.stock_suelto) : null;
	const steps: any[] = [
		idStep(input.id_producto),
		...(soloSiExiste
			? [
					{
						kind: "guard",
						sql: "SELECT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1);",
						args: [REF_ID],
						error: "permiso_denegado",
						status: 403,
					},
				]
			: []),
		// AUD-20: delante del alta del producto, y sólo si no existe (ver `SQL_ALTA_DEL_SUELTO`).
		...(stockSuelto == null
			? []
			: [
					{
						kind: "execute",
						sql: SQL_ALTA_DEL_SUELTO,
						args: [nuevoId(), REF_ID, "ALTA", stockSuelto, stockSuelto, "Alta del producto", idUsuario],
					},
				]),
		{
			kind: "execute",
			// RI-70: al editar sin permiso de precios se conserva el valor dentro de la escritura.
            sql: conservarPrecio ? SQL_UPSERT_SIN_PRECIOS : SQL_UPSERT_PRODUCTO,
			args: [
				REF_ID,
				input.id_categoria,
				idOrNull(input.id_proveedor),
				recortar(input.nombre),
				numOrNull(input.precio_venta),
				numOrNull(input.stock_minimo),
				cleanOrNull(input.unidad_medida),
				cleanOrNull(input.nombre_imagen),
				cleanOrNull(input.ruta_imagen),
				numOrNull(input.cantidad_pedido_esperada),
				stockSuelto,
				numOrNull(input.iva_percent),
			],
		},
		{
			kind: "execute",
			sql: "DELETE FROM Producto_Alergenos WHERE ID_Producto=?1;",
			args: [REF_ID],
		},
		...normalizeIds(input.ids_alergenos ?? []).map((idA) => ({
			kind: "execute",
			// Revisión 16: sólo si el producto existe. Sin `catalogo.precios` la ficha no lo da de alta
			// (`SQL_UPSERT_SIN_PRECIOS`), y en una Main que ya lo ha borrado (su borrado aún no ha subido)
			// la asociación replicada se quedaría sin producto y la clave foránea tumbaría el COMMIT.
			sql: "INSERT OR IGNORE INTO Producto_Alergenos (ID_Producto, ID_Alergeno) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1);",
			args: [REF_ID, idA],
		})),
		// Sin la lista (una pantalla que no los enseña), los ingredientes se quedan como estaban.
		...(input.ids_ingredientes == null
			? []
			: pasosIngredientesDelProducto(REF_ID, normalizeIds(input.ids_ingredientes))),
	];
	return {
		commandName: "inventario_upsert_producto",
		command: { type: "tenantDb.transaction", payload: { steps, resultKey: "id" } },
		cloudPayload: input,
	};
}

/** SEC-SESION · Lo que puede, al guardar la ficha de un producto, la persona de la sesión. */
type QuienGuardaElProducto = {
	/** El autor del movimiento del alta del suelto. */
	idUsuario: string;
	/** Tiene `catalogo.precios`: pone el precio y el IVA, y puede dar de alta. */
	precios: boolean;
	/** Tiene `stock.recibir`: puede dar de alta con existencias. */
	recibir: boolean;
};

/**
 * SEC-SESION · El comando de guardar la ficha de un producto tal como lo construye la ruta
 * (`POST /v1/inventario/productos`) con lo que puede la persona de la sesión, sin leer antes si existe:
 *
 *   · con `catalogo.precios` (y `stock.recibir` si trae existencias), la ficha entera, alta incluida;
 *   · si no, sólo si el producto ya existe (`soloSiExiste`: la guarda del lote rechaza el alta) y,
 *     sin `catalogo.precios`, conservando el precio y el IVA de la base (RI-70). Como nunca es un alta,
 *     no lleva el ALTA del suelto ni sus existencias (Revisión 15): en la nube no insertaría nada, pero
 *     se replica, y en una Main que ya ha borrado el producto (su borrado aún no ha subido) dejaba un
 *     movimiento sin producto que tumbaba el COMMIT por la clave foránea y atascaba la bajada.
 *
 * El arnés de contratos lo construye por aquí, para comparar con la Main lo que de verdad manda la ruta.
 */
export function guardarProducto(input: UpsertProductoInput, quien: QuienGuardaElProducto): BuiltCommand {
	const soloSiExiste = !quien.precios || (traeExistencias(input) && !quien.recibir);
	return upsertProducto(input, !soloSiExiste, quien.idUsuario, !quien.precios, soloSiExiste);
}

// INV-05 / RI-54: quitar un producto del catálogo. Se ARCHIVA si tiene historia (líneas de comanda,
// consumos de lote o de stock suelto) y se BORRA si no. Son exactamente las sentencias de
// `SQL_QUITAR_PRODUCTO` (tpv-infra-sqlite/src/inventario.rs): cada una lleva su condición —la primera
// archiva si hay historia, las demás sólo borran si no ha quedado archivado— y por eso no hace falta
// leer antes ni hay carrera con una venta que se cuele. DB-03: lo que haría la FK, a mano y en orden.
const SQL_QUITAR_PRODUCTO = [
	`UPDATE Productos SET Archivado_En = datetime('now','localtime')
		WHERE ID_Producto = ?1 AND Archivado_En IS NULL AND (
			EXISTS (SELECT 1 FROM Detalle_Comanda WHERE ID_Producto = ?1)
			OR EXISTS (SELECT 1 FROM Suelto_Consumos WHERE ID_Producto = ?1)
			OR EXISTS (SELECT 1 FROM Lote_Consumos lc JOIN Lotes_Producto l ON l.ID_Lote = lc.ID_Lote
				WHERE l.ID_Producto = ?1)) AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
	`DELETE FROM Movimientos_Stock
		WHERE ID_Lote IN (SELECT ID_Lote FROM Lotes_Producto WHERE ID_Producto = ?1)
			AND NOT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND Archivado_En IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
	`DELETE FROM Movimientos_Stock WHERE ID_Producto = ?1
		AND NOT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND Archivado_En IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
	`DELETE FROM Lotes_Producto WHERE ID_Producto = ?1
		AND NOT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND Archivado_En IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
	`DELETE FROM Producto_Ingredientes WHERE ID_Producto = ?1
		AND NOT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND Archivado_En IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
	`DELETE FROM Producto_Alergenos WHERE ID_Producto = ?1
		AND NOT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND Archivado_En IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
	"DELETE FROM Productos WHERE ID_Producto = ?1 AND Archivado_En IS NULL AND NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');",
];

/**
 * INV-05: sólo lo impide estar en una comanda abierta, y lo decide la guarda dentro del lote
 * (`producto_en_comanda_abierta`). SYNC-35: lo decidía la ruta con una lectura que el lote devolvía
 * (RI-39), y el reintento de un borrado que había entrado llegaba sin ella y contestaba el 409
 * aunque el producto ya no estuviera. Con la guarda, el reintento de uno que entró contesta lo
 * guardado y el de uno que no, se vuelve a decidir. Las sentencias replicadas conservan su
 * condición, que vuelve a evaluar la Main.
 */
export function deleteProducto(idProducto: string): BuiltCommand {
	const steps = [
		{
			kind: "guard",
			sql: `SELECT NOT EXISTS (
				SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda
				WHERE dc.ID_Producto = ?1 AND c.Estado = 'Abierta');`,
			args: [idProducto],
			error: "producto_en_comanda_abierta",
			status: 409,
		},
		...SQL_QUITAR_PRODUCTO.map((sql) => ({ kind: "execute", sql, args: [idProducto] })),
	];
	return {
		commandName: "inventario_delete_producto",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: { id_producto: idProducto },
	};
}

/** Ningún producto de la categoría `?1` está en una comanda abierta. */
const CATEGORIA_SIN_COMANDA_ABIERTA = `NOT EXISTS (SELECT 1 FROM Detalle_Comanda dc JOIN Comandas c ON c.ID_Comanda = dc.ID_Comanda
	JOIN Productos pc ON pc.ID_Producto = dc.ID_Producto WHERE pc.ID_Categoria = ?1 AND c.Estado = 'Abierta')`;

// Espejo de `SQL_QUITAR_CATEGORIA` (tpv-infra-sqlite/src/inventario.rs): a cada producto lo mismo que
// `SQL_QUITAR_PRODUCTO`, los archivados se quedan sin categoría y la categoría se borra. Todas llevan
// la misma condición, así que se aplican todas o ninguna.
const SQL_QUITAR_CATEGORIA = [
	`UPDATE Productos SET Archivado_En = datetime('now','localtime')
		WHERE ID_Categoria = ?1 AND Archivado_En IS NULL AND (
			EXISTS (SELECT 1 FROM Detalle_Comanda d WHERE d.ID_Producto = Productos.ID_Producto)
			OR EXISTS (SELECT 1 FROM Suelto_Consumos s WHERE s.ID_Producto = Productos.ID_Producto)
			OR EXISTS (SELECT 1 FROM Lote_Consumos lc JOIN Lotes_Producto l ON l.ID_Lote = lc.ID_Lote
				WHERE l.ID_Producto = Productos.ID_Producto)) AND ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
	`DELETE FROM Movimientos_Stock WHERE ID_Lote IN (SELECT l.ID_Lote FROM Lotes_Producto l
		JOIN Productos p ON p.ID_Producto = l.ID_Producto WHERE p.ID_Categoria = ?1 AND p.Archivado_En IS NULL)
		AND ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
	...["Movimientos_Stock", "Lotes_Producto", "Producto_Ingredientes", "Producto_Alergenos"].map(
		(tabla) => `DELETE FROM ${tabla} WHERE ID_Producto IN
			(SELECT ID_Producto FROM Productos WHERE ID_Categoria = ?1 AND Archivado_En IS NULL)
			AND ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
	),
	`DELETE FROM Productos WHERE ID_Categoria = ?1 AND Archivado_En IS NULL AND ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
	`UPDATE Productos SET ID_Categoria = NULL WHERE ID_Categoria = ?1 AND ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
	`DELETE FROM Categorias_Producto WHERE ID_Categoria = ?1 AND ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
];

/** Borrar una categoría con sus productos. Lo impide que alguno esté en una comanda abierta, y lo
 *  decide la guarda dentro del lote (SYNC-30), como en `deleteProducto`. */
export function borrarCategoria(idCategoria: string): BuiltCommand {
	const steps = [
		{
			kind: "guard",
			sql: `SELECT ${CATEGORIA_SIN_COMANDA_ABIERTA};`,
			args: [idCategoria],
			error: "categoria_en_comanda_abierta",
			status: 409,
		},
		...SQL_QUITAR_CATEGORIA.map((sql) => ({ kind: "execute", sql, args: [idCategoria] })),
	];
	return {
		commandName: "inventario_borrar_categoria",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: { id_categoria: idCategoria },
	};
}

export function createLote(input: CreateLoteInput, idUsuario: string): BuiltCommand {
	// RI-26: toda cantidad de stock se guarda redondeada a milésimas, como en la Main.
	const stock = redondearCantidad(input.stock_disponible ?? 0);
	const movId = nuevoId();

	const steps: any[] = [
		idStep(input.id_lote),
		// Auditoría: el alta entra como movimiento 'ALTA' con delta = stock inicial. AUD-20: delante
		// del lote y sólo si el lote no existe (ver `SQL_ALTA_DEL_LOTE`).
		{
			kind: "execute",
			sql: SQL_ALTA_DEL_LOTE,
			args: [movId, REF_ID, "ALTA", stock, stock, cleanOrNull(input.notas), idUsuario],
		},
		{
			kind: "execute",
			sql: SQL_INSERT_LOTE,
			args: [
				REF_ID,
				input.id_producto,
				recortar(input.codigo_lote),
				cleanOrNull(input.fecha_entrada),
				cleanOrNull(input.caducidad),
				stock,
				numOrNull(input.coste_unitario),
				idOrNull(input.id_proveedor),
				cleanOrNull(input.notas),
			],
		},
	];
	return {
		commandName: "inventario_create_lote",
		command: { type: "tenantDb.transaction", payload: { steps, resultKey: "id" } },
		cloudPayload: input,
	};
}

// RI-55: los DATOS de un lote, sin tocar sus existencias. Antes se escribía el disponible que había
// cargado el formulario, y si mientras estaba abierto se vendía algo, guardar la caducidad devolvía
// el lote al valor viejo con un ajuste «Edición del lote» que lo justificaba. Las existencias se
// cambian con `ajustarLote`.
export function updateLote(idLote: string, input: UpdateLoteInput): BuiltCommand {
	const steps: any[] = [
		{
			kind: "execute",
			sql: `
				UPDATE Lotes_Producto SET
					ID_Producto = ?2,
					Codigo_Lote = ?3,
					Fecha_Entrada = COALESCE(NULLIF(?4, ''), Fecha_Entrada),
					Caducidad = NULLIF(?5, ''),
					Coste_Unitario = ?6,
					ID_Proveedor = ?7,
					Notas = ?8
				WHERE ID_Lote = ?1;
			`,
			args: [
				idLote,
				input.id_producto,
				recortar(input.codigo_lote),
				cleanOrNull(input.fecha_entrada),
				cleanOrNull(input.caducidad),
				numOrNull(input.coste_unitario),
				idOrNull(input.id_proveedor),
				cleanOrNull(input.notas),
			],
		},
	];
	return {
		commandName: "inventario_update_lote",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: { ...input, id_lote: idLote },
	};
}

/** `|stock - visto| < medio gramo` en SQL: la misma tolerancia que `stock_sin_cambios` de Rust. */
const SIGUE_COMO_SE_VIO = "ABS(COALESCE(Stock_Disponible,0) - ?2) < 0.0005";

// RI-55: ajuste de las existencias de un lote con lo que se vio. Que lo visto siga siendo lo que hay
// lo decide la guarda, dentro del lote (SYNC-30): si entretanto se ha colado una venta, no entra nada
// y la ruta contesta `stock_cambiado`. El movimiento y el UPDATE llevan además la misma condición,
// evaluada antes de cambiar nada: la guarda no se replica, y la Main la vuelve a evaluar con sus datos.
export function ajustarLote(idLote: string, input: AjusteLoteInput, idUsuario: string): BuiltCommand {
	const visto = redondearCantidad(input.stock_visto);
	const nuevo = redondearCantidad(input.stock_nuevo);
	const steps: any[] = [
		{
			kind: "guard",
			sql: `SELECT EXISTS (SELECT 1 FROM Lotes_Producto WHERE ID_Lote = ?1 AND ${SIGUE_COMO_SE_VIO});`,
			args: [idLote, visto],
			error: "stock_cambiado",
			status: 409,
		},
		{
			kind: "execute",
			sql: `
				INSERT INTO Movimientos_Stock
					(ID_Movimiento, ID_Lote, Tipo, Delta, Stock_Resultante, Motivo, ID_Usuario, Fecha)
				SELECT ?3, ?1, 'AJUSTE', ?4, ?5, ?6, ?7, datetime('now','localtime')
				WHERE EXISTS (
					SELECT 1 FROM Lotes_Producto WHERE ID_Lote = ?1 AND ${SIGUE_COMO_SE_VIO}
				);
			`,
			args: [
				idLote,
				visto,
				nuevoId(),
				redondearCantidad(nuevo - visto),
				nuevo,
				cleanOrNull(input.motivo) ?? "Ajuste manual",
				idUsuario,
			],
		},
		{
			kind: "execute",
			sql: `UPDATE Lotes_Producto SET Stock_Disponible = ?3 WHERE ID_Lote = ?1 AND ${SIGUE_COMO_SE_VIO};`,
			args: [idLote, visto, nuevo],
		},
	];
	return {
		commandName: "inventario_ajustar_lote",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: { id_lote: idLote, ...input },
	};
}

// RI-55: lo mismo para el stock suelto de un producto, con su guarda. `null` es «no lleva stock
// suelto», así que la condición compara también eso; dejar de llevarlo es un movimiento que lo
// devuelve a cero.
export function ajustarStockSuelto(idProducto: string, input: AjusteStockSueltoInput, idUsuario: string): BuiltCommand {
	const visto = input.stock_visto == null ? null : redondearCantidad(input.stock_visto);
	const nuevo = input.stock_nuevo == null ? null : redondearCantidad(input.stock_nuevo);
	const comoSeVio =
		"((?2 IS NULL AND Stock_Suelto IS NULL) OR ABS(Stock_Suelto - ?2) < 0.0005)";
	const motivo =
		cleanOrNull(input.motivo) ?? (nuevo == null ? "Deja de llevar stock suelto" : "Ajuste manual");
	const steps: any[] = [
		{
			kind: "guard",
			sql: `SELECT EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND ${comoSeVio});`,
			args: [idProducto, visto],
			error: "stock_cambiado",
			status: 409,
		},
		{
			kind: "execute",
			sql: `
				INSERT INTO Movimientos_Stock
					(ID_Movimiento, ID_Producto, Tipo, Delta, Stock_Resultante, Motivo, ID_Usuario, Fecha)
				SELECT ?3, ?1, 'AJUSTE', ?4, ?5, ?6, ?7, datetime('now','localtime')
				WHERE EXISTS (SELECT 1 FROM Productos WHERE ID_Producto = ?1 AND ${comoSeVio});
			`,
			args: [
				idProducto,
				visto,
				nuevoId(),
				redondearCantidad((nuevo ?? 0) - (visto ?? 0)),
				nuevo ?? 0,
				motivo,
				idUsuario,
			],
		},
		{
			kind: "execute",
			sql: `UPDATE Productos SET Stock_Suelto = ?3 WHERE ID_Producto = ?1 AND ${comoSeVio};`,
			args: [idProducto, visto, nuevo],
		},
	];
	return {
		commandName: "inventario_ajustar_stock_suelto",
		command: { type: "tenantDb.transaction", payload: { steps } },
		cloudPayload: { id_producto: idProducto, ...input },
	};
}
