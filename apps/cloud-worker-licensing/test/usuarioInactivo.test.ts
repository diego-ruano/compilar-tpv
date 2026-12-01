// test/usuarioInactivo.test.ts
//
// Un administrador desactiva a un camarero con su sesión abierta en una Handy. Lo siguiente que la
// Handy pregunta son los permisos de esa sesión (`GET /v1/trabajadores/permisos`): antes la
// respuesta era `null`, que el cliente convertía en «No tienes permiso para esta acción», y la
// pantalla se quedaba en un error sin salida. Ahora es `usuario_inactivo`, con el mismo texto que la
// Main (`tpv_contracts::errors::USUARIO_INACTIVO`), y la pantalla cierra la sesión.
//
// SEC-SESION: los permisos son los de la persona de la sesión personal (ya no hay `/permisos/:id`), y
// quien lo dice es la comprobación de la sesión, que además la borra: desactivado, no vuelve a valer.
//
// Por el camino desplegado: `tenantAuth`, `alHub` y la ruta dentro del TenantHub.

import { describe, expect, it } from "vitest";

import { HANDY, conNegocioFirmado, enLaBaseDe, pedirComo, pedirComoPersona } from "./helpers/negocioFirmado";
import { app } from "../src/app";
import { firmarSesion } from "../src/lib/sesion";
import { olvidarLicenciasCacheadas } from "../src/lib/licenciaEnUso";

const deps = { firmarSesion, olvidarLicenciasCacheadas };

const CAMARERO = "0192f7a4-3b1c-7d2e-8f00-00000000ca01";

describe("los permisos de un usuario desactivado con la sesión abierta", () => {
	it("dicen que ya no está activo, con su código y el texto de la Main", async () => {
		await conNegocioFirmado(deps, "usuario-inactivo", async (n) => {
			const camarero = await pedirComoPersona(deps, app, n, { idUsuario: CAMARERO, rol: "Camarero" });

			const activo = await camarero.pedir("GET", "/v1/trabajadores/permisos");
			expect(activo.status).toBe(200);
			expect(activo.json).toMatchObject({ rol: "Camarero" });

			await enLaBaseDe(n, (sql) => {
				sql.exec("UPDATE Usuarios SET Estado = 'Inactivo' WHERE ID_Usuario = ?;", CAMARERO);
			});
			const inactivo = await camarero.pedir("GET", "/v1/trabajadores/permisos");
			expect(inactivo.status).toBe(403);
			expect(inactivo.json).toMatchObject({
				code: "usuario_inactivo",
				message: "Tu usuario ya no está activo. Habla con un administrador.",
			});

			// Su sesión se ha cerrado: aunque vuelvan a activarlo, tiene que volver a entrar.
			await enLaBaseDe(n, (sql) => {
				sql.exec("UPDATE Usuarios SET Estado = 'Activo' WHERE ID_Usuario = ?;", CAMARERO);
			});
			expect((await camarero.pedir("GET", "/v1/trabajadores/permisos")).json).toMatchObject({ code: "sesion_caducada" });

			// Y los de otra persona no se piden por su id: esa ruta ya no existe.
			const deOtro = await pedirComo(deps, app, n, HANDY, "GET", `/v1/trabajadores/permisos/${CAMARERO}`);
			expect(deOtro.status).toBe(404);
		});
	});
});
