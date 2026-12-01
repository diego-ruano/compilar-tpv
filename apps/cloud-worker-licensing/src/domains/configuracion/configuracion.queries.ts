// src/domains/configuracion/configuracion.queries.ts

import type { Base } from "../../lib/sql";
import { recortar } from "../../lib/texto";
import { deLaBase } from "../../lib/dinero";

import type { BusinessSettings, ContactSettings, TicketSettings } from "@tpv/contracts";

function rows(rs: any): any[] {
	const cols: string[] = rs?.columns ?? [];
	return (rs?.rows ?? []).map((r: any) => {
		if (r && typeof r === "object" && !Array.isArray(r)) return r;
		const o: Record<string, any> = {};
		cols.forEach((col, i) => {
			o[col] = r[i];
		});
		return o;
	});
}

function bool(v: any, fallback = true): boolean {
	if (v == null) return fallback;
	if (typeof v === "boolean") return v;
	if (typeof v === "number") return v !== 0;
	const s = recortar(String(v)).toLowerCase();
	if (["1", "true", "yes", "si", "sí"].includes(s)) return true;
	if (["0", "false", "no"].includes(s)) return false;
	return fallback;
}

function clampPaperWidthMm(v: any): number {
	const n = Number(v);
	return n === 58 || n === 80 || n === 112 ? n : 80;
}
function clampPaperDpi(v: any): number {
	return Number(v) === 300 ? 300 : 203;
}
function clampCharsPerLine(v: any): number {
	const n = Number(v);
	return Number.isFinite(n) ? Math.min(80, Math.max(20, Math.round(n))) : 42;
}
function clampMarginMm(v: any): number {
	const n = Number(v);
	return Number.isFinite(n) ? Math.min(25, Math.max(0, n)) : 0;
}
function clampFontScale(v: any): number {
	const n = Number(v);
	return Number.isFinite(n) ? Math.min(2, Math.max(0.5, n)) : 1;
}

/** A los cuántos minutos se marca «No vino»; fuera de 0 a 24 h, nunca. Espejo de `get_business`. */
function noVino(v: unknown): number {
	const m = Number(v);
	return Number.isInteger(m) && m >= 0 && m <= 24 * 60 ? m : 0;
}

/** SEC-SESION: las horas del enlace de una Handy; fuera de 1 a 720, las 8 de siempre. Espejo de `get_business`. */
function horasEnlace(v: unknown): number {
	const h = Number(v);
	return Number.isInteger(h) && h >= 1 && h <= 720 ? h : 8;
}

export async function getBusiness(db: Base): Promise<BusinessSettings> {
	const rs = await db.execute(`
		SELECT
			Business_Name AS business_name,
			Logo_DataUrl AS logo_data_url,
			Direccion AS direccion,
			Telefono AS telefono,
			CIF AS cif,
			Mensaje_Footer AS mensaje_footer,
			IVA_Percent AS iva_percent,
			Umbral_Descuadre AS umbral_descuadre,
			Razon_Social AS razon_social,
			Descripcion_Op AS descripcion_op,
			Limite_Simplif AS limite_simplif,
			Verifactu_Entorno AS verifactu_entorno,
			Reserva_Duracion_Min AS reserva_duracion_min,
			Reserva_Solape AS reserva_solape,
			Reserva_No_Vino_Min AS reserva_no_vino_min,
			Zona_Horaria AS zona_horaria,
			Horas_Enlace_Handy AS horas_enlace_handy
		FROM Business_Settings
		WHERE ID=1
		LIMIT 1;
	`);
	const r = rows(rs)[0] ?? {};
	return {
		business_name: String(r.business_name ?? "TPV"),
		logo_data_url: r.logo_data_url == null ? null : String(r.logo_data_url),
		direccion: String(r.direccion ?? ""),
		telefono: String(r.telefono ?? ""),
		cif: String(r.cif ?? ""),
		mensaje_footer: String(r.mensaje_footer ?? "¡Gracias por su visita!"),
		iva_percent: Number(r.iva_percent ?? 10),
		// CUENTA-06: a partir de cuanto descuadre el cierre de caja pide un motivo escrito.
		// El defecto va en centimos, como la columna: 5 EUR son 500.
		umbral_descuadre: deLaBase(r.umbral_descuadre ?? 500),
		// FISCAL-01. La Handy los LEE (los enseña en la pantalla de configuración, en solo lectura)
		// pero no los toca: quien emite es la Main. `razon_social` puede venir vacía mientras nadie
		// haya completado el formulario fiscal, y eso es justo lo que la pantalla tiene que decir.
		razon_social: String(r.razon_social ?? ""),
		descripcion_op: String(r.descripcion_op ?? "Servicios de hosteleria y restauracion"),
		limite_simplif: deLaBase(r.limite_simplif ?? 300_000),
		verifactu_entorno: r.verifactu_entorno === "pruebas" ? "pruebas" : "produccion",
		// RI-61: espejo de `get_business` en la Main.
		reserva_duracion_min:
			Number(r.reserva_duracion_min) > 0 ? Number(r.reserva_duracion_min) : 120,
		reserva_solape: r.reserva_solape === "prohibir" ? "prohibir" : "avisar",
		reserva_no_vino_min: noVino(r.reserva_no_vino_min),
		// INC-01: espejo de `get_business` en la Main. Sólo se lee; la pone el job de la Main.
		zona_horaria: recortar(String(r.zona_horaria ?? "")) || "Europe/Madrid",
		// SEC-SESION: espejo de `get_business` en la Main.
		horas_enlace_handy: horasEnlace(r.horas_enlace_handy),
	};
}

export async function getContact(db: Base): Promise<ContactSettings> {
	const rs = await db.execute(`
		SELECT
			Contact_Email AS contact_email,
			Contact_Phone AS contact_phone
		FROM Contact_Settings
		WHERE ID=1
		LIMIT 1;
	`);
	const r = rows(rs)[0] ?? {};
	return {
		contact_email: String(r.contact_email ?? ""),
		contact_phone: String(r.contact_phone ?? ""),
	};
}

export async function getTicket(db: Base): Promise<TicketSettings> {
	const rs = await db.execute(`
		SELECT
			Show_Logo AS show_logo,
			Show_BusinessName AS show_business_name,
			Show_Address AS show_address,
			Show_Phone AS show_phone,
			Show_FooterMessage AS show_footer_message,
			Paper_Width_Mm AS paper_width_mm,
			Paper_Dpi AS paper_dpi,
			Chars_Per_Line AS chars_per_line,
			Margin_Top_Mm AS margin_top_mm,
			Margin_Bottom_Mm AS margin_bottom_mm,
			Margin_Left_Mm AS margin_left_mm,
			Margin_Right_Mm AS margin_right_mm,
			Font_Scale AS font_scale
		FROM Ticket_Settings
		WHERE ID=1
		LIMIT 1;
	`);
	const r = rows(rs)[0] ?? {};
	return {
		show_logo: bool(r.show_logo),
		show_business_name: bool(r.show_business_name),
		show_address: bool(r.show_address),
		show_phone: bool(r.show_phone),
		show_footer_message: bool(r.show_footer_message),
		paper_width_mm: clampPaperWidthMm(r.paper_width_mm),
		paper_dpi: clampPaperDpi(r.paper_dpi),
		chars_per_line: clampCharsPerLine(r.chars_per_line),
		margin_top_mm: clampMarginMm(r.margin_top_mm),
		margin_bottom_mm: clampMarginMm(r.margin_bottom_mm),
		margin_left_mm: clampMarginMm(r.margin_left_mm),
		margin_right_mm: clampMarginMm(r.margin_right_mm),
		font_scale: clampFontScale(r.font_scale),
	};
}
