/** @vitest-environment jsdom */
// SEC-SESION · Configuración → Vincular Handy: cuántas horas trabaja una Handy desde que se vincula
// (`Horas_Enlace_Handy`, de 1 a 720, 8 por defecto). Se guarda con su botón y sólo ese campo; lo que no
// vale no se manda, y si el guardado falla se dice por qué. Cambiarlo no toca las Handys ya vinculadas.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke, backend } = vi.hoisted(() => {
	const backend = {
		horas: 8,
		/** Lo que contesta `config_patch_business_settings`: `null` para aceptarlo, o el error. */
		rechazo: null as null | { code: string; message: string },
		/** Si lo hay, el guardado no contesta hasta que se cumple. */
		espera: null as null | Promise<void>,
		parches: [] as unknown[],
	};
	const invoke = vi.fn(async (comando: string, args?: any): Promise<unknown> => {
		switch (comando) {
			case "config_patch_business_settings":
				backend.parches.push(args.args.patch);
				if (backend.espera) await backend.espera;
				if (backend.rechazo) throw backend.rechazo;
				if (typeof args.args.patch.horas_enlace_handy === "number") backend.horas = args.args.patch.horas_enlace_handy;
				return "OK";
			case "config_get_business_settings":
				return { horas_enlace_handy: backend.horas };
			default:
				return null;
		}
	});
	return { invoke, backend };
});
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));

import { HorasEnlace } from "../../src/features/configuracion/sections/HorasEnlace";
import { useBusinessSettings } from "../../src/shared/stores/useBusinessSettings";

beforeEach(() => {
	backend.horas = 8;
	backend.rechazo = null;
	backend.espera = null;
	backend.parches = [];
	useBusinessSettings.setState({ ready: true, error: null, horas_enlace_handy: 8 });
});
afterEach(cleanup);

async function campo(): Promise<HTMLInputElement> {
	return (await screen.findByRole("spinbutton")) as HTMLInputElement;
}

function guardar(): HTMLElement {
	return screen.getByRole("button", { name: "Guardar" });
}

it("enseña las guardadas, explica que no toca las Handys ya vinculadas y no deja guardar sin cambios", async () => {
	render(<HorasEnlace />);
	expect(await campo()).toHaveValue(8);
	expect(screen.getByText("Horas que dura la vinculación")).toBeInTheDocument();
	expect(screen.getByText(/Cambiarlo no toca las que ya están\s+vinculadas/)).toBeInTheDocument();
	expect(guardar()).toBeDisabled();
});

it("guarda sólo las horas, con config_patch_business_settings, y el campo queda como lo guardado", async () => {
	render(<HorasEnlace />);
	fireEvent.change(await campo(), { target: { value: "12" } });
	expect(guardar()).toBeEnabled();
	fireEvent.click(guardar());

	await waitFor(() => expect(backend.parches).toEqual([{ horas_enlace_handy: 12 }]));
	await waitFor(() => expect(useBusinessSettings.getState().horas_enlace_handy).toBe(12));
	await waitFor(() => expect(guardar()).toBeDisabled());
	expect(await campo()).toHaveValue(12);
});

// Lo que se tecleara mientras se guarda lo pisaba lo guardado al terminar: se mandaban 12, se escribía
// 24 y el campo volvía a 12 sin que nadie lo viera. Mientras guarda, no se puede tocar.
it("mientras guarda, el campo no se puede tocar; al terminar enseña lo guardado y se puede seguir", async () => {
	let contestar = () => {};
	backend.espera = new Promise<void>((r) => {
		contestar = r;
	});
	render(<HorasEnlace />);
	fireEvent.change(await campo(), { target: { value: "12" } });
	fireEvent.click(guardar());

	await waitFor(() => expect(backend.parches).toEqual([{ horas_enlace_handy: 12 }]));
	expect(await campo()).toBeDisabled();
	expect(screen.getByRole("button", { name: "Guardando..." })).toBeDisabled();

	contestar();
	await waitFor(async () => expect(await campo()).toBeEnabled());
	expect(await campo()).toHaveValue(12);
	fireEvent.change(await campo(), { target: { value: "24" } });
	expect(await campo()).toHaveValue(24);
	expect(guardar()).toBeEnabled();
});

it.each([["0"], ["721"], [""], ["7.5"]])("«%s» no se puede guardar y dice por qué", async (valor) => {
	render(<HorasEnlace />);
	fireEvent.change(await campo(), { target: { value: valor } });
	expect(await screen.findByText("Las horas del enlace van de 1 a 720.")).toBeInTheDocument();
	expect(guardar()).toBeDisabled();
	expect(backend.parches).toEqual([]);
});

it("si el guardado falla, dice qué y por qué, y no da por guardadas las horas", async () => {
	backend.rechazo = { code: "permiso_denegado", message: "Esta acción es de Administrador" };
	render(<HorasEnlace />);
	fireEvent.change(await campo(), { target: { value: "24" } });
	fireEvent.click(guardar());

	expect(await screen.findByRole("alert")).toHaveTextContent(
		"No se han podido guardar las horas de la vinculación: Esta acción es de Administrador",
	);
	expect(useBusinessSettings.getState().horas_enlace_handy).toBe(8);
	// Lo escrito sigue ahí para volver a intentarlo.
	expect(await campo()).toHaveValue(24);
});

it("sin haber leído los ajustes no enseña el 8 por defecto como si fuera el guardado", async () => {
	useBusinessSettings.setState({ ready: false, error: "Sin conexión con la nube" });
	render(<HorasEnlace />);
	expect(await screen.findByText("No se han podido leer las horas de la vinculación")).toBeInTheDocument();
	expect(screen.queryByRole("spinbutton")).toBeNull();
});
