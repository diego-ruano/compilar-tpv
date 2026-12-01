/** @vitest-environment jsdom */
// SEC-SESION · La lista de quién entra que recuerda el login (`usuariosDelLogin`): se enseña al volver
// al login sin un «Cargando…» que parpadee, pero nunca la de otro contexto.
//
// En la Main la generación del vínculo de la Handy no se mueve nunca (se queda en -1): identificarla por
// (modo, generación) no bastaba. Restablecer el equipo y activarlo con la licencia de otro negocio, sin
// reiniciar, enseñaba primero la plantilla del negocio de antes, y si la relectura fallaba se quedaba en
// pantalla y se podía elegir. Ahora se olvida en cada cambio de contexto: `limpiarSesionLocal` (vincular
// de nuevo, desvincular, activar en otro equipo) y cambiar de modo. Cerrar sesión la conserva.
import { cleanup, render, waitFor } from "@testing-library/react";
import type { UserListItem } from "@tpv/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({
	invoke: vi.fn(async (comando: string): Promise<unknown> => (comando === "get_device_mode" ? "tpv" : null)),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));

import { useModoDispositivo } from "../../src/app/arranque/useModoDispositivo";
import {
	apuntarUsuariosAlLlegar,
	olvidarUsuariosDelLogin,
	usuariosDeAntes,
} from "../../src/features/login/usuariosDelLogin";
import { limpiarSesionLocal, sesionCaducada, useAuth } from "../../src/shared/stores/useAuth";
import { useMode } from "../../src/shared/stores/useMode";

const DEL_NEGOCIO_A: UserListItem[] = [
	{ id_usuario: "u-a", nombre: "Ana", apellido: null, nombre_rol: "Camarero", sin_pin: false },
];

/** La Main: su generación del vínculo es siempre -1. */
const apuntarEnLaMain = (usuarios: UserListItem[]) => apuntarUsuariosAlLlegar("tpv", -1)(usuarios);

beforeEach(() => {
	olvidarUsuariosDelLogin();
	invoke.mockClear();
	useMode.setState({ mode: "loading" });
});

afterEach(cleanup);

it("cerrar sesión, o que la nube la dé por caducada, conserva la lista", () => {
	apuntarEnLaMain(DEL_NEGOCIO_A);
	useAuth.getState().logout();
	expect(usuariosDeAntes("tpv", -1)).toEqual(DEL_NEGOCIO_A);
	sesionCaducada("Tu sesión ha caducado. Vuelve a entrar.");
	expect(usuariosDeAntes("tpv", -1)).toEqual(DEL_NEGOCIO_A);
});

it("un cambio de contexto la olvida, aunque el modo y la generación sean los mismos", () => {
	apuntarEnLaMain(DEL_NEGOCIO_A);
	limpiarSesionLocal();
	expect(usuariosDeAntes("tpv", -1)).toBeNull();
});

it("lo que se leyó antes de un cambio de contexto y llega después no se apunta", () => {
	const apuntar = apuntarUsuariosAlLlegar("tpv", -1);
	limpiarSesionLocal();
	apuntar(DEL_NEGOCIO_A);
	expect(usuariosDeAntes("tpv", -1)).toBeNull();
	// Lo que se lee después, sí.
	apuntarEnLaMain(DEL_NEGOCIO_A);
	expect(usuariosDeAntes("tpv", -1)).toEqual(DEL_NEGOCIO_A);
});

function ConModo() {
	useModoDispositivo({ alElegir: async () => {} });
	return null;
}

it("volver al selector (restablecer el equipo) también la olvida", async () => {
	render(<ConModo />);
	await waitFor(() => expect(useMode.getState().mode).toBe("tpv"));
	apuntarEnLaMain(DEL_NEGOCIO_A);
	useMode.getState().setMode(null);
	await waitFor(() => expect(usuariosDeAntes("tpv", -1)).toBeNull());
});
