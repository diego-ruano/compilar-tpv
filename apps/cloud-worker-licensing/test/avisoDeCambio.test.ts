// test/avisoDeCambio.test.ts
//
// SEC-SESION · El aviso que el TenantHub le manda a una Handy en lugar de las sentencias de un cambio
// (`durableObjects/tenantHub.avisos.ts`) es el mismo que saca la Main de ellas
// (`tpv_application::use_cases::avisos_nube::aviso`). Los dos lados contra la misma tabla,
// `crates/tpv-domain/src/avisos_casos.json`, comparando el JSON entero, que es lo que viaja.
//
// Y lo que las expresiones de Rust hacen distinto de las de JavaScript sin más: `\w`, `\s` y `\d` son
// Unicode, el orden es el de un `BTreeSet` (bytes de UTF-8) y el número del argumento sólo se lee en
// cifras ASCII. Esos casos van aquí y no en la tabla: fijan que el port no se ha escrito con las
// clases de JavaScript, no un criterio del aviso.

import { describe, expect, it } from "vitest";

import tabla from "../../../crates/tpv-domain/src/avisos_casos.json";
import { avisoDeCambio } from "../src/durableObjects/tenantHub.avisos";

type Caso = { nombre: string; sentencias: { sql: string; args: unknown[] }[]; aviso: unknown };

const casos = (tabla as { casos: Caso[] }).casos;

describe("el aviso de un cambio, igual que en la Main", () => {
	it("la tabla compartida no se ha quedado corta", () => {
		expect(casos.length).toBeGreaterThan(20);
		expect(new Set(casos.map((c) => c.nombre)).size).toBe(casos.length);
	});

	it.each(casos.map((c) => [c.nombre, c] as const))("%s", (_nombre, caso) => {
		expect(JSON.parse(JSON.stringify(avisoDeCambio(caso.sentencias)))).toEqual(caso.aviso);
	});

	it("no lleva nada de lo que escribe el cambio", () => {
		const aviso = avisoDeCambio([
			{ sql: "UPDATE Usuarios SET Password_Hash = ?1 WHERE ID_Usuario = ?2", args: ["pbkdf2$100000$sal$hash", "u-1"] },
			{ sql: "INSERT INTO Clientes (ID_Cliente, Nombre, Telefono) VALUES (?1, ?2, ?3)", args: ["c-1", "Ana", "600100200"] },
		]);
		expect(aviso).toEqual({
			tablas: ["clientes", "usuarios"],
			comanda: { ids: [], touchedComanda: false, uncertain: false, touchedCatalog: false },
		});
		const texto = JSON.stringify(aviso);
		for (const dato of ["Password_Hash", "pbkdf2", "u-1", "Ana", "600100200", "UPDATE", "INSERT"]) {
			expect(texto).not.toContain(dato);
		}
	});
});

describe("las expresiones son las de Rust (Unicode), no las de JavaScript", () => {
	it("una letra con tilde es parte del nombre de la tabla, y sólo la parte ASCII pasa a minúsculas", () => {
		// Con el `\w` de JavaScript la tabla sería «Cami» y las otras letras se perderían.
		expect(avisoDeCambio([{ sql: "UPDATE CamiÓn SET X = 1", args: [] }]).tablas).toEqual(["camiÓn"]);
	});

	it("los espacios de Unicode separan como en Rust: U+0085 sí, U+FEFF no", () => {
		expect(avisoDeCambio([{ sql: "\u0085UPDATE Zonas SET X = 1", args: [] }]).tablas).toEqual(["zonas"]);
		expect(avisoDeCambio([{ sql: "﻿UPDATE Zonas SET X = 1", args: [] }]).tablas).toBeNull();
	});

	it("un número de argumento con cifras que no son ASCII no identifica la comanda", () => {
		// `\d` de Rust las acepta y `parse::<usize>` no: la comanda queda incierta. Con el `\d` de
		// JavaScript se leería `?1` y se daría por sabida.
		const aviso = avisoDeCambio([{ sql: "DELETE FROM Comandas WHERE ID_Comanda = ?1٣", args: ["c-1"] }]);
		expect(aviso.comanda).toEqual({ ids: [], touchedComanda: true, uncertain: true, touchedCatalog: false });
	});

	it("las tablas y las comandas salen en el orden de los bytes de UTF-8, no en el de UTF-16", () => {
		// U+FF5E (en UTF-16, 0xFF5E) va antes que U+1F600 (0xD83D…) por unidades de UTF-16 y después
		// por bytes de UTF-8 (EF BD 9E < F0 9F 98 80).
		const aviso = avisoDeCambio([
			{ sql: "UPDATE Comandas SET X = 1 WHERE ID_Comanda = ?1", args: ["c-\u{1F600}"] },
			{ sql: "UPDATE Comandas SET X = 1 WHERE ID_Comanda = ?1", args: ["c-～"] },
		]);
		expect(aviso.comanda.ids).toEqual(["c-～", "c-\u{1F600}"]);
	});

	it("el nombre de una columna se recorta como `str::trim`", () => {
		const aviso = avisoDeCambio([
			{ sql: "INSERT INTO Comandas (ID_Mesa,\u0085ID_Comanda\u0085) VALUES (?1, ?2)", args: ["m-1", "c-1"] },
		]);
		expect(aviso.comanda.ids).toEqual(["c-1"]);
	});
});
