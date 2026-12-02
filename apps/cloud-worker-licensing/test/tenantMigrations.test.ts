// test/tenantMigrations.test.ts
//
// SYNC-28: las tablas que sólo usa la nube nacen con el tenant.
//
// Antes las creaba el Durable Object al abrir su conexión. Un tenant recién aprovisionado no las
// tenía hasta la primera escritura por el DO, y la primera lectura por REST —el catch-up de una
// Main recién activada— reventaba con `no such table: Sync_Changes`. Ahora van en `0001`, y aquí se
// corre el runner de producción (`migrarBaseLocal`) sobre el SQLite del propio DO.

import { describe, it, expect } from "vitest";

import { enElHub } from "./helpers/hub";
import { HubError } from "../src/lib/errorHttp";
import { migrarBaseLocal } from "../src/durableObjects/tenantHub.sqlite";

describe("migraciones del tenant", () => {
	it("clasifica estructuradamente una migración publicada que fue modificada", async () => {
		await enElHub("migracion-alterada", async (hub: any) => {
			const sql = hub.state.storage.sql;
			sql.exec(
				"CREATE TABLE _migrations (name TEXT PRIMARY KEY, hash TEXT NOT NULL, applied_at INTEGER NOT NULL);",
			);
			sql.exec(
				"INSERT INTO _migrations (name, hash, applied_at) VALUES ('0001_inicial.sql', 'hash-incorrecto', 1);",
			);

			let capturado: unknown;
			try {
				await migrarBaseLocal(hub.state.storage);
			} catch (error) {
				capturado = error;
			}
			expect(capturado).toBeInstanceOf(HubError);
			expect(capturado).toMatchObject({
				code: "migration_altered",
				status: 500,
				details: { message: expect.stringContaining("0001_inicial.sql") },
			});
		});
	});

	it("un tenant recién aprovisionado ya tiene lo que lee el catch-up", async () => {
		await enElHub("migraciones-tenant-nuevo", async (hub: any) => {
			const sql = hub.state.storage.sql;
			await migrarBaseLocal(hub.state.storage);

			for (const tabla of ["Applied_Operations", "Sync_Changes", "Sync_Main_Checkpoints", "_Cobros_Pendientes"]) {
				const n = sql
					.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?", tabla)
					.toArray()[0].n;
				expect(n, tabla).toBe(1);
			}
			// Las consultas con las que `/v1/sync/changes` lee el log, sus extremos y lo purgado (AUD-19).
			expect(sql.exec("SELECT COUNT(*) AS n FROM Sync_Changes WHERE Seq > 0;").toArray()[0].n).toBe(0);
			expect(sql.exec("SELECT COALESCE(MAX(Seq), 0) AS seq FROM Sync_Changes;").toArray()[0].seq).toBe(0);
			expect(sql.exec("SELECT MIN(Seq) AS primero FROM Sync_Changes;").toArray()[0].primero).toBeNull();
			expect(sql.exec("SELECT Last_Seq AS purgado FROM Sync_Main_Checkpoints WHERE Device_Id = ?1;", "_purgado_hasta").toArray()).toEqual([]);
			expect(sql.exec("PRAGMA table_info(Asignacion_Turnos)").toArray().some((c: any) => c.name === "ID_Grupo")).toBe(true);
			// El ajuste de «No vino» nace a 0 (nunca).
			expect(sql.exec("SELECT Reserva_No_Vino_Min AS m FROM Business_Settings WHERE ID = 1;").toArray()[0].m).toBe(0);
			// Todo el mundo nace pidiendo PIN.
			expect(sql.exec("SELECT COUNT(*) AS n FROM Usuarios WHERE Sin_PIN <> 0;").toArray()[0].n).toBe(0);
			// AUD-06: el sello de la base (0002) existe también en la nube, vacío: es de cada equipo, y el
			// volcado de recuperación descarta lo que empieza por `_`.
			expect(sql.exec("SELECT COUNT(*) AS n FROM _Negocio").toArray()[0].n).toBe(0);
			// SEC-SESION: el enlace de una Handy nace a 8 horas.
			expect(sql.exec("SELECT Horas_Enlace_Handy AS h FROM Business_Settings WHERE ID = 1;").toArray()[0].h).toBe(8);
			expect(sql.exec("SELECT COUNT(*) AS n FROM _migrations").toArray()[0].n).toBe(6);
			// Volver a ejecutar el runner conserva el esquema y no duplica sus registros.
			await migrarBaseLocal(hub.state.storage);
			expect(sql.exec("SELECT COUNT(*) AS n FROM _migrations").toArray()[0].n).toBe(6);
		});
	});

	// FK-FIRMAS (con RI-28-AUD y SEC-SESION): en el SQLite del DO las firmas (quien cobra, anula,
	// cierra, reabre, rectifica, abre el cajón, mueve caja o stock, abre la comanda, añade o cocina la
	// línea, ficha o finaliza la tarea) y el producto y el lote de lo que se vende van SIN FK. Un lado
	// borra de verdad a un usuario, un trabajador o un producto sólo si allí no tiene historia, pero
	// el otro puede haber escrito ya una fila que lo nombra, y con la FK `loteEnBruto` la rechazaba
	// para siempre (y con ella el cobro que cuelga de la línea). Y las horas del enlace con su CHECK,
	// como en la Main (`migrations.rs::las_firmas_van_sin_fk_y_las_horas_del_enlace_con_su_check`).
	it("las firmas van sin FK y las horas del enlace con su CHECK", async () => {
		await enElHub("firmas-sin-fk-y-enlace", async (hub: any) => {
			const sql = hub.state.storage.sql;
			await migrarBaseLocal(hub.state.storage);

			// Las columnas de la nota FK-FIRMAS de la 0001.
			for (const [tabla, columna] of [
				["Pagos", "ID_Usuario_Cobrador"],
				["Pagos", "Anulado_Por"],
				["Pagos", "ID_Trabajador_Cobrador"],
				["Movimientos_Caja", "ID_Usuario"],
				["Movimientos_Caja", "ID_Trabajador"],
				["Comandas", "ID_Trabajador"],
				["Comandas", "Abierta_Por"],
				["Detalle_Comanda", "ID_Producto"],
				["Detalle_Comanda", "Anadida_Por"],
				["Detalle_Comanda", "ID_Usuario_Cocinero"],
				["Lote_Consumos", "ID_Lote"],
				["Cierres_Caja", "ID_Usuario"],
				["Cierres_Caja", "Reabierto_Por"],
				["Cierre_Rectificaciones", "ID_Usuario"],
				["Aperturas_Cajon", "ID_Usuario"],
				["Movimientos_Stock", "ID_Usuario"],
				["Fichajes", "ID_Usuario"],
				["Fichaje_Dia", "ID_Usuario"],
				["Tarea_Asignaciones", "Finalizada_Por"],
			]) {
				const existe = sql.exec(`SELECT COUNT(*) AS n FROM pragma_table_info('${tabla}') WHERE name = ?`, columna).toArray()[0].n;
				expect(existe, `${tabla}.${columna} existe`).toBe(1);
				const fk = sql
					.exec(`SELECT "table" AS t, "to" AS a, on_delete AS d FROM pragma_foreign_key_list('${tabla}') WHERE "from" = ?`, columna)
					.toArray();
				expect(fk, `${tabla}.${columna}`).toEqual([]);
			}

			for (const horas of [0, 721]) {
				expect(() => sql.exec("UPDATE Business_Settings SET Horas_Enlace_Handy = ? WHERE ID = 1;", horas)).toThrow(/CHECK/);
			}
			sql.exec("UPDATE Business_Settings SET Horas_Enlace_Handy = 720 WHERE ID = 1;");
			expect(sql.exec("SELECT Horas_Enlace_Handy AS h FROM Business_Settings WHERE ID = 1;").toArray()[0].h).toBe(720);

			// La carrera: el otro lado escribió estas filas con un usuario ('u-nadie'), un trabajador
			// ('t-nadie'), un producto ('p-nadie') y un lote ('lote-nadie') que aquí ya no existen.
			// Entran todas (el runner deja las FK encendidas), también la línea de la que cuelga el
			// cobro y el cobro mismo, y `foreign_key_check`, que es lo que mira `loteEnBruto`, no
			// encuentra nada roto.
			for (const sentencia of [
				"INSERT INTO Usuarios (ID_Usuario, ID_Rol, Email, Password_Hash, Nombre) VALUES ('u-luis', '00000000-0000-7000-8000-000000000004', 'luis@bar', 'x', 'Luis');",
				"INSERT INTO Trabajadores (ID_Trabajador, ID_Usuario) VALUES ('t-luis', 'u-luis');",
				"INSERT INTO Productos (ID_Producto, Nombre, Precio_Venta) VALUES ('p-leche', 'Leche', 100);",
				"INSERT INTO Comandas (ID_Comanda, Fecha_Hora_Apertura, Canal, ID_Trabajador, Abierta_Por) VALUES ('c-nadie', '2030-01-01 12:00:00', 'BARRA', 't-nadie', 'u-nadie');",
				"INSERT INTO Detalle_Comanda (ID_Detalle, ID_Comanda, ID_Producto, Nombre_Producto, Cantidad, Precio_Unitario, Estado_Cocina, Fecha_Hora_Cocina, ID_Usuario_Cocinero, Anadida_Por) VALUES ('d-nadie', 'c-nadie', 'p-nadie', 'Cafe', 1, 130, 'PREPARADO', '2030-01-01 12:05:00', 'u-nadie', 'u-nadie');",
				"INSERT INTO Pagos (ID_Pago, ID_Comanda, Fecha_Hora, Metodo_Pago, Importe_Total, Tipo, ID_Usuario_Cobrador, ID_Trabajador_Cobrador) VALUES ('pa-nadie', 'c-nadie', '2030-01-01 12:10:00', 'Efectivo', 130, 'COBRO', 'u-nadie', 't-nadie');",
				"INSERT INTO Pago_Detalles (ID_Pago, ID_Detalle) VALUES ('pa-nadie', 'd-nadie');",
				"INSERT INTO Lote_Consumos (ID_Detalle, ID_Lote, ID_Pago, Cantidad) VALUES ('d-nadie', 'lote-nadie', 'pa-nadie', 1);",
				"INSERT INTO Pagos (ID_Pago, ID_Comanda, Fecha_Hora, Metodo_Pago, Importe_Total, Tipo, ID_Usuario_Cobrador, Estado, Anulado_En, Anulado_Por, Motivo_Anulacion, Motivo_Baja) VALUES ('pb-nadie', 'c-nadie', '2030-01-01 12:11:00', 'Tarjeta', 130, 'COBRO', 'u-luis', 'ANULADO', '2030-01-01 12:12:00', 'u-nadie', 'Mesa equivocada', 'ERROR');",
				"INSERT INTO Movimientos_Caja (ID_Movimiento, Fecha_Hora, Tipo, ID_Pago, ID_Usuario, ID_Trabajador, Importe, Metodo_Pago) VALUES ('mc-nadie', '2030-01-01 12:10:00', 'COBRO', 'pa-nadie', 'u-nadie', 't-nadie', 130, 'Efectivo');",
				"INSERT INTO Aperturas_Cajon (ID_Apertura, ID_Usuario, Fecha) VALUES ('ac-nadie', 'u-nadie', '2030-01-01 12:13:00');",
				"INSERT INTO Cierres_Caja (ID_Cierre, Fecha_Hora, ID_Usuario, Reabierto_En, Reabierto_Por) VALUES ('ci-nadie', '2030-01-01 23:00:00', 'u-nadie', '2030-01-01 23:30:00', 'u-nadie');",
				"INSERT INTO Cierre_Rectificaciones (ID_Rectificacion, ID_Cierre, Fecha_Hora, ID_Usuario, Descripcion, Esperado_Antes, Esperado_Despues, Descuadre_Antes, Descuadre_Despues) VALUES ('r-nadie', 'ci-nadie', '2030-01-02 10:00:00', 'u-nadie', 'Gasto corregido', 0, 0, 0, 0);",
				"INSERT INTO Movimientos_Stock (ID_Movimiento, ID_Producto, Tipo, Delta, Stock_Resultante, ID_Usuario, Fecha) VALUES ('ms-nadie', 'p-leche', 'AJUSTE', -1, 0, 'u-nadie', '2030-01-01 12:00:00');",
				"INSERT INTO Fichajes (ID_Fichaje, ID_Usuario, Fecha, Parte, Hora_Entrada, Estado) VALUES ('f-nadie', 'u-nadie', '2030-01-01', 1, '2030-01-01 08:00:00', 'ABIERTO');",
				"INSERT INTO Fichaje_Dia (ID_Usuario, Fecha, Turno_Partido) VALUES ('u-nadie', '2030-01-01', 0);",
				"INSERT INTO Tareas (ID_Tarea, Titulo, Fecha_Creacion) VALUES ('ta-nadie', 'Barrer', '2030-01-01');",
				"INSERT INTO Tarea_Asignaciones (ID_Tarea, ID_Trabajador, Asignada_At, Estado, Finalizada_At, Finalizada_Por) VALUES ('ta-nadie', 't-luis', '2030-01-01', 'FINALIZADA', '2030-01-01', 'u-nadie');",
			]) {
				sql.exec(sentencia);
			}
			expect(sql.exec("SELECT Abierta_Por AS a, ID_Trabajador AS t FROM Comandas WHERE ID_Comanda = 'c-nadie';").toArray()).toEqual([{ a: "u-nadie", t: "t-nadie" }]);
			expect(sql.exec("SELECT COUNT(*) AS n FROM Pagos WHERE ID_Comanda = 'c-nadie';").toArray()[0].n).toBe(2);
			expect(sql.exec("PRAGMA foreign_key_check;").toArray()).toEqual([]);
		});
	});
    it("RI-48 impone los valores de dominio en el SQL de la nube", async () => {
        await enElHub("ri48-valores-dominio", async (hub: any) => {
            const sql = hub.state.storage.sql;
            await migrarBaseLocal(hub.state.storage);
            for (const [tabla, columna] of [["Pagos", "Metodo_Pago"], ["Detalle_Comanda", "Estado_Cocina"],
                ["Reservas", "Estado"], ["Tareas", "Estado"], ["Tarea_Asignaciones", "Estado"],
                ["Fichajes", "Estado"], ["Movimientos_Caja", "Metodo_Pago"]]) {
                expect(() => sql.exec(`INSERT INTO ${tabla} (${columna}) VALUES ('DESCONOCIDO');`)).toThrow(/RI48/);
            }
            sql.exec("INSERT INTO Comandas (ID_Comanda, Fecha_Hora_Apertura, Canal) VALUES ('com', '2030-01-01', 'BARRA');");
            sql.exec("INSERT INTO Pagos (ID_Pago, ID_Comanda, Fecha_Hora, Metodo_Pago, Importe_Total, Tipo) VALUES ('p', 'com', '2030-01-01', 'Efectivo', 100, 'COBRO');");
            expect(() => sql.exec("UPDATE Pagos SET Metodo_Pago = 'Otro' WHERE ID_Pago = 'p';")).toThrow(/RI48/);
            sql.exec("INSERT INTO Pagos (ID_Pago, ID_Comanda, Fecha_Hora, Metodo_Pago, Importe_Total, Tipo, ID_Pago_Origen, Motivo_Devolucion) VALUES ('dev', 'com', '2030-01-01', 'Otro', -50, 'DEVOLUCION', 'p', 'Devuelto');");
            expect(sql.exec("SELECT COUNT(*) AS n FROM Pagos;").toArray()[0].n).toBe(2);
        });
    });

});
