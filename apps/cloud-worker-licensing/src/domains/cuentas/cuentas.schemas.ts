// src/domains/cuentas/cuentas.schemas.ts

import * as z from "zod";
import { zMetodoPago } from "../../lib/pago";

import { zDineroNoNegativo } from "../../lib/dinero";
import { recortar } from "../../lib/texto";
import type { Assert, SameKeys } from "../../lib/typeGuards";
import type {
	AnularPagoInput as ContractAnularPagoInput,
	CreateGastoInput as ContractCreateGastoInput,
	UpdateGastoInput as ContractUpdateGastoInput,
	UpdatePagoInput as ContractUpdatePagoInput,
} from "@tpv/contracts";

const idStr = z.string().overwrite(recortar).min(1);
/** Un importe de la API: centimos enteros y no negativo (ARQ-01). */
const money = zDineroNoNegativo;

function clean(v: unknown): string {
	return recortar(String(v ?? ""));
}

function cleanOptional(v: unknown): string | null {
	const t = clean(v);
	return t.length ? t : null;
}

export const createGastoSchema = z.object({
	id_gasto: idStr.optional().nullish(),
	fecha: z.string().transform(clean).refine(Boolean, "Indica la fecha del gasto."),
	tipo_gasto: z.string().transform(clean).refine(Boolean, "Elige el tipo de gasto."),
	concepto: z.string().transform(clean).refine(Boolean, "Escribe el concepto del gasto."),
	importe: money,
	proveedor_id: idStr.optional().nullish(),
	// CAJA-01: el gasto se pagó con dinero del cajón. Ausente = no.
	pagado_con_caja: z.boolean().nullish().transform((v) => v ?? false),
});

export const updateGastoSchema = createGastoSchema.omit({ id_gasto: true });

export const updatePagoSchema = z.object({
	fecha_hora: z.string().transform(clean).refine(Boolean, "Indica la fecha y la hora del cobro."),
	metodo: zMetodoPago,
	importe: money,
});

// Anular un cobro (CUENTA-07). El motivo es OBLIGATORIO: quién y cuándo los pone el sistema, el
// porqué sólo puede ponerlo quien anula.
//
// SEC-SESION: quién anula no viaja en el cuerpo, como en el input de Tauri: en la Main lo pone su
// sesión (SEC-01) y en la nube, la sesión personal (`actor(c)` en la ruta). El `id_usuario` que mande
// un cliente de antes se descarta sin leerlo.
export const anularPagoSchema = z.object({
	motivo: z.string().transform(clean).refine(Boolean, "Escribe el motivo de la anulación: queda registrado con tu nombre."),
	// FISCAL-01: cuál de los dos instrumentos legales se usa. Ausente = "ERROR", que es lo que
	// hacía el botón único antes de partirlo, así que un cliente antiguo sigue haciendo lo mismo.
	//
	// Un valor que no sea ninguno de los dos también cae en "ERROR" y no en un 400: la alternativa
	// sería que un cliente con una errata no pudiera anular un cobro, y lo conservador aquí es la
	// anulación (devuelve las líneas a la comanda, que es reversible).
	clase: z
		.enum(["ERROR", "DEVOLUCION"])
		.nullish()
		.transform((v) => v ?? "ERROR"),
});

const optInt = z
	.union([z.string(), z.number()])
	.nullish()
	.transform((v) => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
	});

// Listado de caja con búsqueda de texto + paginación por clave (CUENTA-05, RI-18). Llega en el
// cuerpo de un POST: lo que se busca no va en la URL (AUD-27). El cursor viaja en dos campos
// planos; con uno solo no dice dónde empezar y es la primera página.
export const listadoSchema = z
	.object({
		del: z.string().nullish().transform(cleanOptional),
		al: z.string().nullish().transform(cleanOptional),
		q: z.string().nullish().transform(cleanOptional),
		page_size: optInt,
		cursor_fecha: z.string().nullish().transform(cleanOptional),
		cursor_id: z.string().nullish().transform(cleanOptional),
	})
	.transform(({ cursor_fecha, cursor_id, ...resto }) => ({
		...resto,
		cursor: cursor_fecha && cursor_id ? { fecha: cursor_fecha, id: cursor_id } : null,
	}));

export type CreateGastoInput = Omit<
	ContractCreateGastoInput,
	"id_gasto" | "proveedor_id"
> & {
	id_gasto?: string | null;
	proveedor_id?: string | null;
};

export type UpdateGastoInput = Omit<
	ContractUpdateGastoInput,
	"id_gasto" | "proveedor_id"
> & {
	proveedor_id?: string | null;
};

export type UpdatePagoInput = Omit<ContractUpdatePagoInput, "id_pago">;

/** Lo que llega en el cuerpo de anular: lo del input de Tauri, sin el cobro (va en el camino). */
export type AnularPagoCuerpo = Omit<ContractAnularPagoInput, "id_pago" | "motivo"> & {
	motivo: string;
};

/** Lo que necesita el comando: el cuerpo y quién anula, que pone la sesión (SEC-SESION). */
export type AnularPagoInput = AnularPagoCuerpo & {
	id_usuario: string;
};

// ── Drift-guard con los DTOs de Rust (ARCH-03) ───────────────────────────────
// Una línea por schema: comprueba en LAS DOS DIRECCIONES que las claves del zod y
// las del DTO coinciden. Si en Rust se añade, quita o renombra un campo, este módulo
// deja de compilar y el error nombra el campo. Ver `lib/typeGuards.ts`.
type _GCreateGasto = Assert<SameKeys<z.infer<typeof createGastoSchema>, CreateGastoInput>>;
type _GUpdateGasto = Assert<SameKeys<z.infer<typeof updateGastoSchema>, UpdateGastoInput>>;
type _GUpdatePago = Assert<SameKeys<z.infer<typeof updatePagoSchema>, UpdatePagoInput>>;
type _GAnularPago = Assert<SameKeys<z.infer<typeof anularPagoSchema>, AnularPagoCuerpo>>;
