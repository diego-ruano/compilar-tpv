// test/permisosComoLaMain.test.ts
//
// SEC-SESION · La nube decide qué puede la persona de una Handy con el mismo criterio que la Main
// (`tpv_domain::permisos::permite`): el catálogo es el de la tabla compartida
// (`crates/tpv-domain/src/permisos_catalogo.json`, que un test de Rust compara con `CATALOGO`), el
// Administrador tiene todo lo del catálogo, y lo que no está en él no lo tiene nadie.

import { describe, expect, it } from "vitest";

import catalogo from "../../../crates/tpv-domain/src/permisos_catalogo.json";
import { ADMINISTRADOR, cumple, esPermisoConocido, permite, type Actor } from "../src/lib/permisos";

const persona = (rol: string, permisos: string[] = []): Actor => ({ idUsuario: "u", idTrabajador: null, rol, permisos });

describe("permite, como la Main", () => {
	it("los casos de `se_deniega_por_defecto_y_el_admin_no_admite_capacidades_inventadas`", () => {
		expect(permite("Encargado", [], "stock.ajustar")).toBe(false);
		expect(permite("Encargado", ["stock.ajustar"], "stock.ajustar")).toBe(true);
		expect(permite(ADMINISTRADOR, [], "stock.ajustar")).toBe(true);
		expect(permite(ADMINISTRADOR, [], "usuarios.promover")).toBe(false);
	});

	it("todo el catálogo: el Administrador lo tiene, los demás sólo lo concedido", () => {
		expect(catalogo.length).toBe(21);
		for (const { codigo } of catalogo) {
			expect(esPermisoConocido(codigo), codigo).toBe(true);
			expect(permite(ADMINISTRADOR, [], codigo), codigo).toBe(true);
			expect(permite("Camarero", [], codigo), codigo).toBe(false);
			expect(permite("Camarero", [codigo], codigo), codigo).toBe(true);
		}
	});

	it("un código que no es del catálogo no se concede a nadie, aunque esté en sus permisos", () => {
		for (const raro of ["", "admin", "Administrador", "servicio.*", " servicio.vender", "SERVICIO.VENDER"]) {
			expect(esPermisoConocido(raro), raro).toBe(false);
			expect(permite(ADMINISTRADOR, [raro], raro), raro).toBe(false);
			expect(permite("Camarero", [raro], raro), raro).toBe(false);
		}
	});

	it("el rol se compara tal cual: un «administrador» que no se escribe así no es el Administrador", () => {
		expect(permite("administrador", [], "stock.ajustar")).toBe(false);
		expect(permite(" Administrador", [], "stock.ajustar")).toBe(false);
	});

	it("lo que exige una ruta", () => {
		expect(cumple(persona("Camarero", ["servicio.vender"]), { permiso: "servicio.vender" })).toBe(true);
		expect(cumple(persona("Camarero", ["servicio.vender"]), { permiso: "caja.cerrar" })).toBe(false);
		expect(cumple(persona(ADMINISTRADOR), { permiso: "caja.cerrar" })).toBe(true);
		expect(cumple(persona(ADMINISTRADOR), { administrador: true })).toBe(true);
		expect(cumple(persona("Encargado", catalogo.map((p) => p.codigo)), { administrador: true })).toBe(false);
	});
});
