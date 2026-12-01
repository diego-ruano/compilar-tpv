// test/fiscalSoloMain.test.ts
//
// FISCAL-01. `Registros_Facturacion` y `Serie_Facturacion` son de la Main y sólo de la Main.
//
// No es la misma clase de regla que `soloLaMainCobra` (que es una decisión de producto): es que la
// nube **no puede fabricar** un registro de facturación. El registro es el hecho fiscal, nace
// dentro de la transacción del cobro y va encadenado por una huella SHA-256 al anterior. La cadena
// vive en el SIF del obligado —el equipo del bar—; aquí se replica para que una Main que pierda su
// `data.db` pueda recuperarla. La nube es copia, no fuente.
//
// Una fila insertada desde la API sería un eslabón que ninguna huella ata a nada, y el `Orden` que
// gastara dejaría a la Main emitiendo por detrás de su propia cadena. Con el contador es más
// directo todavía: un número repartido desde dos sitios acaba en dos facturas con el mismo
// `IDFactura`, que es el error 3000 de la AEAT y un registro que no entra.
//
// El veto vive en `applyViaHub`, que es el camino de la API REST (o sea, el de la Handy): el
// outbox de la Main entra por el WebSocket del DO y no pasa por ahí. Está en el código y no en la
// revisión de quien añada la próxima ruta, que es lo que se olvida.

import { describe, it, expect } from "vitest";

import { enElHub } from "./helpers/hub";

const { applyViaHub, HubError } = await import("../src/lib/hub");
const { dentroDelHub } = await import("../src/lib/hubLocal");

/** `env` con un TenantHub que registra si LLEGÓ a llamarse. */
function entorno() {
	let llamado = false;
	const env: any = {
		LICENSE_JWT_SECRET: "s",
		TenantHub: {
			idFromName: () => "id",
			get: () => ({
				aplicar: async () => {
					llamado = true;
					return { ok: true, data: {} };
				},
			}),
		},
	};
	return { env, seLlamo: () => llamado };
}

function aplicar(env: any, command: any) {
	return applyViaHub(env, {
		tenantId: "t1",
		deviceId: "d1",
		opId: "op1",
		commandName: "x",
		command,
	});
}

describe("las tablas fiscales sólo las escribe la Main", () => {
    it("RI-70: la API de la Handy no puede modificar concesiones", async () => {
        const { env, seLlamo } = entorno();
        await expect(aplicar(env,{type:"tenantDb.exec",payload:{sql:"DELETE FROM Roles_Permisos WHERE ID_Rol=?",args:["rol"]}})).rejects.toMatchObject({status:403});
        expect(seLlamo()).toBe(false);
    });
	it("rechaza un INSERT en Registros_Facturacion (exec suelto)", async () => {
		const { env, seLlamo } = entorno();
		await expect(
			aplicar(env, {
				type: "tenantDb.exec",
				payload: { sql: "INSERT INTO Registros_Facturacion (ID_Registro) VALUES (?);", args: ["x"] },
			}),
		).rejects.toMatchObject({ code: "escritura_solo_en_main:Registros_Facturacion", status: 403 });

		// Y no sólo devuelve error: no llega a tocar el DO.
		expect(seLlamo()).toBe(false);
	});

	it("rechaza un UPDATE de Serie_Facturacion escondido en el paso 3 de una transacción", async () => {
		const { env, seLlamo } = entorno();
		await expect(
			aplicar(env, {
				type: "tenantDb.transaction",
				payload: {
					steps: [
						{ kind: "value", sql: "SELECT lower(hex(randomblob(16)));", saveAs: "id" },
						{ kind: "execute", sql: "INSERT INTO Pagos (ID_Pago) VALUES (:id);", args: {} },
						{ kind: "execute", sql: "UPDATE Serie_Facturacion SET Ultimo = Ultimo + 1;", args: [] },
					],
				},
			}),
		).rejects.toMatchObject({ code: "escritura_solo_en_main:Serie_Facturacion", status: 403 });
		expect(seLlamo()).toBe(false);
	});

	it("deja pasar una LECTURA: la Handy sí puede ver los tickets", async () => {
		const { env, seLlamo } = entorno();
		await aplicar(env, {
			type: "tenantDb.exec",
			payload: { sql: "SELECT Huella FROM Registros_Facturacion WHERE ID_Pago = ?;", args: ["p"] },
		});
		expect(seLlamo()).toBe(true);
	});

	it("no estorba a una escritura normal", async () => {
		const { env, seLlamo } = entorno();
		await aplicar(env, {
			type: "tenantDb.exec",
			payload: { sql: "INSERT INTO Detalle_Comanda (ID_Detalle) VALUES (?);", args: ["d"] },
		});
		expect(seLlamo()).toBe(true);
	});

	it("la configuración de la reserva web sólo la escribe la Main", async () => {
		for (const sql of [
			"INSERT INTO Reserva_Web_Mesas (ID_Mesa, Activa) VALUES (?, 1);",
			"DELETE FROM Reserva_Web_Franjas WHERE ID_Mesa = ?;",
			"UPDATE Reserva_Web_Cierres SET Motivo = ? WHERE Dia_YMD = '2026-12-24';",
		]) {
			const { env, seLlamo } = entorno();
			await expect(aplicar(env, { type: "tenantDb.exec", payload: { sql, args: ["x"] } }))
				.rejects.toMatchObject({ status: 403 });
			expect(seLlamo()).toBe(false);
		}
	});

	it("borrar una mesa desde la Handy no choca con el veto de la reserva web", async () => {
		const { env, seLlamo } = entorno();
		await aplicar(env, {
			type: "tenantDb.exec",
			payload: { sql: "DELETE FROM Mesas WHERE ID_Mesa = ?;", args: ["m1"] },
		});
		expect(seLlamo()).toBe(true);
	});

	it("el veto no depende de la capitalización del SQL", async () => {
		const { env } = entorno();
		await expect(
			aplicar(env, {
				type: "tenantDb.exec",
				payload: { sql: "insert into registros_facturacion (ID_Registro) values (?);", args: ["x"] },
			}),
		).rejects.toBeInstanceOf(HubError);
	});
});

describe("dentro del TenantHub, que es por donde escribe toda ruta desplegada", () => {
	// Desplegada, una ruta de negocio se ejecuta dentro del DO (`ejecutarRuta`), y su escritura va al
	// motor de al lado (`hubLocal().aplicar`), no por RPC: es la otra rama de `applyViaHub`, y el veto
	// tiene que ir antes de las dos. Ninguna ruta escribe en estas tablas, así que no hay petición que
	// lo alcance por la `app`: se ejecuta como lo haría una, con el motor de verdad.
	it("el veto va antes de llegar al motor, y lo que no es de la Main llega", async () => {
		await enElHub("fiscal-en-el-hub", async (hub: any) => {
			await hub.aprovisionar("t-fiscal");
			const llegan: string[] = [];
			const local = {
				identidad: { tenantId: "t-fiscal", deviceId: "handy-1", token: "", licHash: "", rol: "handy" as const },
				base: () => hub.getTenantDb("t-fiscal"),
				sql: async () => hub.state.storage.sql,
				aplicar: async (p: any) => {
					llegan.push(p.opId);
					return hub.aplicar(p);
				},
				estaAprovisionado: () => true,
				aprovisionar: () => hub.aprovisionar("t-fiscal"),
				// SEC-SESION: estas escrituras no van con persona (no hay `actor`): no se pregunta por ella.
				abrirSesionPersonal: async () => {
					throw new Error("sin sesión personal");
				},
				sesionPersonal: async () => {
					throw new Error("sin sesión personal");
				},
				cerrarSesionPersonal: async () => {
					throw new Error("sin sesión personal");
				},
			};
			// Sin `TenantHub` en el entorno: dentro del DO no hay RPC.
			const escribir = (opId: string, sql: string) =>
				dentroDelHub(local, () =>
					applyViaHub({} as any, {
						tenantId: "t-fiscal",
						deviceId: "handy-1",
						opId,
						commandName: "x",
						command: { type: "tenantDb.exec", payload: { sql, args: ["x"] } },
					}),
				);

			await expect(escribir("op-fiscal", "INSERT INTO Registros_Facturacion (ID_Registro) VALUES (?);"))
				.rejects.toMatchObject({ status: 403 });
			await expect(escribir("op-permisos", "DELETE FROM Roles_Permisos WHERE ID_Rol = ?;"))
				.rejects.toMatchObject({ status: 403 });
			expect(llegan).toEqual([]);

			// Lo demás llega al motor, que aquí lo rechaza por otra cosa: no hay ninguna Main conectada.
			await expect(escribir("op-zona", "INSERT INTO Zonas (ID_Zona, Nombre_Zona) VALUES (?, 'Sala');"))
				.rejects.toMatchObject({ code: "main_offline" });
			expect(llegan).toEqual(["op-zona"]);
		});
	});
});
