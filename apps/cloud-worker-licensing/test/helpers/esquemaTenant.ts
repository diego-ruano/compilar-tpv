// test/helpers/esquemaTenant.ts
//
// Construye el esquema de la BD de tenant REAL sobre el SqlStorage del Durable Object, aplicando las
// MISMAS migraciones que producción (packages/database/migrations). Así los tests de contrato corren
// contra el esquema de verdad, no contra un doble que emule las tablas.
//
// A diferencia de `migrarBaseLocal`, esto no lleva control de versiones ni transacciones: es un
// levantado de esquema de un solo uso sobre una BD vacía.

import m0001 from "../../../../packages/database/migrations/0001_inicial.sql";
import m0002 from "../../../../packages/database/migrations/0002_negocio.sql";
import m0003 from "../../../../packages/database/migrations/0003_ingredientes.sql";
import m0004 from "../../../../packages/database/migrations/0004_producto_sin_categoria.sql";
import m0005 from "../../../../packages/database/migrations/0005_subida_completa.sql";
import m0006 from "../../../../packages/database/migrations/0006_facturas_pdf.sql";
import m0007 from "../../../../packages/database/migrations/0007_sesion_y_autoria.sql";

/** Quita comentarios de bloque y de línea (el `exec` de SqlStorage no siempre los tolera). */
function sinComentarios(sql: string): string {
	return sql.replace(/\/\*[\s\S]*?\*\//g, "").replace(/--[^\n]*/g, "");
}

/** Aplica el esquema sobre `sql` (el `ctx.storage.sql` del DO), sentencia a sentencia. */
export function crearEsquemaTenant(sql: any): void {
	// SqlStorage admite varias sentencias y conserva los BEGIN/END de los triggers.
	for (const mig of [m0001, m0002, m0003, m0004, m0005, m0006, m0007]) sql.exec(sinComentarios(mig));
}

// RI-70: el esquema compartido incluye Encargado y Roles_Permisos.
