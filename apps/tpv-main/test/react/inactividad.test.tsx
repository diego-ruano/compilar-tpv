/** @vitest-environment jsdom */
// El cierre por inactividad (`useInactivityLogout`), y SEC-SESION (9.15).
//
// En Android, con la aplicación en segundo plano (el móvil en el bolsillo), la WebView para o retrasa
// los temporizadores. Al volver, la pantalla seguía «dentro» aunque el plazo hubiera pasado y la nube
// ya hubiera cerrado la sesión (allí, 15 minutos sin peticiones): el primer toque fallaba con
// `sesion_caducada` y lo que se hacía se perdía. Ahora se lleva la cuenta: al volver a primer plano, al
// recuperar el foco y antes de alargar el plazo por una actividad nueva, si ya ha pasado se cierra.
//
// Con la pantalla a la vista la cuenta va con el reloj monótono, y oculta con el de pared: una hora del
// equipo que se corrige hacia delante mientras alguien cobra no le echa (la Main también usa esto).
//
// El equipo dormido se imita con `vi.setSystemTime`: mueve el reloj de pared sin mover el monótono
// (`performance.now()`) y sin que salte ningún temporizador. `vi.advanceTimersByTime` mueve los dos.
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn(async (_comando: string) => null) }));
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));

import { relojDeInactividad, useInactivityLogout } from "../../src/shared/lib/useInactivityLogout";
import { useAuth } from "../../src/shared/stores/useAuth";

const MIN = 60_000;
// El de verdad, para esperar a React sin mover el reloj falso (`vi.waitFor` lo adelantaría).
const esperaReal = globalThis.setTimeout;

function ConInactividad() {
	useInactivityLogout(10);
	return <p>dentro</p>;
}

/** Se ha cerrado la sesión: la de la pantalla y, con `logout`, la de Rust. */
function cerrada(): boolean {
	return useAuth.getState().role === "" && invoke.mock.calls.some(([c]) => c === "logout");
}

let escuchas: ReturnType<typeof vi.spyOn>;
let visibilidad: DocumentVisibilityState = "visible";

/** La aplicación pasa a segundo plano o vuelve, con su evento. */
function verse(estado: DocumentVisibilityState) {
	visibilidad = estado;
	document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
	vi.setSystemTime(Date.UTC(2026, 11, 1, 20, 0));
	invoke.mockClear();
	useAuth.setState({ role: "Camarero", idUsuario: "u-cam", nombre: "Lucía", idTrabajador: "t-cam", requiresSetup: false, email: null });
	escuchas = vi.spyOn(document, "addEventListener");
	visibilidad = "visible";
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibilidad });
});

afterEach(() => {
	cleanup();
	escuchas.mockRestore();
	vi.useRealTimers();
});

/** Monta el hook y espera a que esté escuchando (React pinta de forma asíncrona en estos tests). */
async function montar() {
	render(<ConInactividad />);
	const escuchando = () => escuchas.mock.calls.some(([evento]: unknown[]) => evento === "visibilitychange");
	for (let i = 0; i < 400 && !escuchando(); i++) await new Promise((r) => esperaReal(r, 5));
	expect(escuchando()).toBe(true);
}

it("sin tocar nada durante el plazo, cierra la sesión", async () => {
	await montar();
	vi.advanceTimersByTime(10 * MIN - 1);
	expect(cerrada()).toBe(false);
	vi.advanceTimersByTime(1);
	expect(cerrada()).toBe(true);
});

it("tocar la pantalla alarga el plazo", async () => {
	await montar();
	vi.advanceTimersByTime(9 * MIN);
	window.dispatchEvent(new Event("pointerdown"));
	vi.advanceTimersByTime(9 * MIN);
	expect(cerrada()).toBe(false);
	vi.advanceTimersByTime(1 * MIN);
	expect(cerrada()).toBe(true);
});

it("al volver a primer plano pasado el plazo, cierra en el acto aunque el temporizador no haya saltado", async () => {
	await montar();
	verse("hidden");
	vi.setSystemTime(Date.now() + 30 * MIN);
	expect(cerrada()).toBe(false);
	verse("visible");
	expect(cerrada()).toBe(true);
});

it("al recuperar el foco, igual", async () => {
	await montar();
	verse("hidden");
	vi.setSystemTime(Date.now() + 11 * MIN);
	window.dispatchEvent(new Event("focus"));
	expect(cerrada()).toBe(true);
});

it("el primer toque pasado el plazo no lo alarga: cierra", async () => {
	await montar();
	verse("hidden");
	vi.setSystemTime(Date.now() + 30 * MIN);
	// Vuelve a estar a la vista y el toque llega antes que el aviso de que se ve.
	visibilidad = "visible";
	window.dispatchEvent(new Event("pointerdown"));
	expect(cerrada()).toBe(true);
});

it("volver antes del plazo no cierra, ni pasar a segundo plano", async () => {
	await montar();
	verse("hidden");
	vi.setSystemTime(Date.now() + 5 * MIN);
	verse("visible");
	window.dispatchEvent(new Event("focus"));
	expect(cerrada()).toBe(false);

	verse("hidden");
	vi.setSystemTime(Date.now() + 30 * MIN);
	verse("hidden");
	expect(cerrada()).toBe(false);
});

it("lo que estuvo oculta se suma a lo que estuvo a la vista, y una actividad cuenta desde ella", async () => {
	await montar();
	vi.advanceTimersByTime(9 * MIN);
	window.dispatchEvent(new Event("keydown"));
	verse("hidden");
	vi.setSystemTime(Date.now() + 9 * MIN);
	verse("visible");
	expect(cerrada()).toBe(false);
	verse("hidden");
	vi.setSystemTime(Date.now() + 2 * MIN);
	verse("visible");
	expect(cerrada()).toBe(true);
});

it("al volver antes del plazo, el temporizador espera sólo lo que le queda", async () => {
	await montar();
	verse("hidden");
	vi.setSystemTime(Date.now() + 8 * MIN);
	verse("visible");
	vi.advanceTimersByTime(2 * MIN - 1);
	expect(cerrada()).toBe(false);
	vi.advanceTimersByTime(1);
	expect(cerrada()).toBe(true);
});

// Un equipo con la hora atrasada (lo que vigila AvisoReloj) recibe la hora buena de la red mientras el
// camarero cobra: el reloj de pared salta hacia delante. Con la pantalla a la vista no cuenta.
it("una hora que se corrige hacia delante con la pantalla a la vista no echa a quien trabaja", async () => {
	await montar();
	vi.advanceTimersByTime(2 * MIN);
	window.dispatchEvent(new Event("pointerdown"));
	vi.setSystemTime(Date.now() + 15 * MIN);
	vi.advanceTimersByTime(2_000);
	window.dispatchEvent(new Event("mousemove"));
	verse("visible");
	window.dispatchEvent(new Event("focus"));
	expect(cerrada()).toBe(false);
	// Y el plazo sigue contando desde la última actividad.
	vi.advanceTimersByTime(10 * MIN - 1);
	expect(cerrada()).toBe(false);
	vi.advanceTimersByTime(1);
	expect(cerrada()).toBe(true);
});

it("una hora que va hacia atrás mientras está oculta no cuenta como plazo", async () => {
	await montar();
	verse("hidden");
	vi.setSystemTime(Date.now() - 60 * MIN);
	verse("visible");
	window.dispatchEvent(new Event("focus"));
	expect(cerrada()).toBe(false);
});

it("sin sesión no hace nada", async () => {
	useAuth.setState({ role: "" });
	render(<ConInactividad />);
	vi.advanceTimersByTime(60 * MIN);
	verse("visible");
	expect(invoke).not.toHaveBeenCalled();
});

it("la cuenta, con los dos relojes a mano", () => {
	let [monotono, pared] = [0, 1_000_000];
	const reloj = relojDeInactividad({ monotono: () => monotono, pared: () => pared }, false);
	monotono += 3 * MIN;
	pared += 20 * MIN; // la hora se corrige: a la vista, no cuenta
	expect(reloj.transcurrido()).toBe(3 * MIN);
	reloj.ocultar();
	pared += 5 * MIN; // dormido: el monótono no se mueve
	expect(reloj.transcurrido()).toBe(8 * MIN);
	reloj.mostrar();
	monotono += MIN;
	expect(reloj.transcurrido()).toBe(9 * MIN);
	reloj.actividad();
	expect(reloj.transcurrido()).toBe(0);

	// Empezar oculta cuenta con el de pared desde el principio.
	const oculta = relojDeInactividad({ monotono: () => monotono, pared: () => pared }, true);
	pared += 4 * MIN;
	expect(oculta.transcurrido()).toBe(4 * MIN);
});
