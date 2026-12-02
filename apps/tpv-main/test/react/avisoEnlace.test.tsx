/** @vitest-environment jsdom */
// SEC-SESION (9.14): la banda que avisa de que a la Handy se le acaba el enlace de la vinculación.
//
// Con 8 horas por defecto, una Handy vinculada a las 13:00 se para a las 21:00, en plena cena. Sin
// preaviso nadie preparaba la vinculación nueva, y el camarero lo descubría cuando le fallaba una
// acción. Desde media hora antes, la banda lo dice con la hora; al vincularla de nuevo se va.
//
// React pinta de forma asíncrona en estos tests (ver `shared-ui.test.tsx`): que la banda ya ha mirado
// el plazo se sabe porque ha puesto su intervalo (`vi.getTimerCount()`), y eso se espera con
// `vi.waitFor`, que usa los temporizadores de verdad.
process.env.TZ = "Europe/Madrid";

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// RELOJ-01: el desfase que mide Rust. Por defecto, ninguno medido todavía.
const reloj = vi.hoisted(() => ({ desfaseMs: null as number | null }));
vi.mock("@tpv/client", () => ({ commands: { relojDesfase: async () => ({ desfaseMs: reloj.desfaseMs }) } }));

import AvisoEnlace from "../../src/app/arranque/AvisoEnlace";
import { apuntarEnlace, useEnlaceHandy } from "../../src/shared/stores/useEnlaceHandy";
import { useMainPresence } from "../../src/shared/stores/useMainPresence";
import { useMode } from "../../src/shared/stores/useMode";

const MIN = 60_000;
// 21:00 en Madrid.
const HASTA = Date.UTC(2026, 11, 1, 20, 0);
const TEXTO = "Esta Handy deja de trabajar a las 21:00. Pide en la Main que la vuelvan a vincular.";

beforeEach(() => {
	// Sólo el reloj y el intervalo de la banda: React pinta con lo suyo.
	vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
	vi.setSystemTime(HASTA - 40 * MIN);
	useMode.setState({ mode: "handy" });
	useMainPresence.setState({ generacion: 1, rechazo: null, mainOnline: true });
	useEnlaceHandy.setState({ hastaMs: null, generacion: null });
	reloj.desfaseMs = null;
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

/** La banda ya ha mirado el plazo que tiene: con plazo, su intervalo está puesto; sin él, no. */
async function mirado(conPlazo: boolean) {
	await vi.waitFor(() => expect(vi.getTimerCount()).toBe(conPlazo ? 1 : 0));
}

async function banda(texto: string | null) {
	if (texto === null) await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
	else expect(await screen.findByRole("status")).toHaveTextContent(texto);
}

it("con el enlace lejos no dice nada; desde media hora antes avisa con la hora", async () => {
	act(() => apuntarEnlace(HASTA));
	render(<AvisoEnlace />);
	await mirado(true);
	expect(screen.queryByRole("status")).toBeNull();

	// Pasan diez minutos: quedan treinta.
	act(() => vi.advanceTimersByTime(10 * MIN));
	await banda(TEXTO);
});

it("al vincularla de nuevo (otro vínculo) la banda se va", async () => {
	vi.setSystemTime(HASTA - 5 * MIN);
	act(() => apuntarEnlace(HASTA));
	render(<AvisoEnlace />);
	await banda(TEXTO);

	act(() => useMainPresence.setState({ generacion: 2 }));
	await banda(null);
	await mirado(false);
	// El login siguiente trae el plazo del vínculo nuevo, lejos.
	act(() => apuntarEnlace(HASTA + 8 * 60 * MIN));
	await mirado(true);
	expect(screen.queryByRole("status")).toBeNull();
});

it("con el enlace ya rechazado no se enseña: lo dice la espera", async () => {
	vi.setSystemTime(HASTA - 5 * MIN);
	act(() => apuntarEnlace(HASTA));
	render(<AvisoEnlace />);
	await banda(TEXTO);

	act(() => useMainPresence.setState({ rechazo: "enlace", mainOnline: null }));
	await banda(null);
});

it("el plazo es del aparato, no de la sesión: sólo lo cambian otro vínculo u otro login", () => {
	act(() => apuntarEnlace(HASTA));
	expect(useEnlaceHandy.getState()).toEqual({ hastaMs: HASTA, generacion: 1 });
	act(() => apuntarEnlace(undefined));
	expect(useEnlaceHandy.getState()).toEqual({ hastaMs: null, generacion: 1 });
});

it("en la Main, o sin plazo, nunca", async () => {
	vi.setSystemTime(HASTA - 5 * MIN);
	act(() => apuntarEnlace(null));
	render(<AvisoEnlace />);
	await mirado(false);
	expect(screen.queryByRole("status")).toBeNull();

	act(() => {
		useMode.setState({ mode: "tpv" });
		apuntarEnlace(HASTA);
	});
	await mirado(true);
	expect(screen.queryByRole("status")).toBeNull();
});

it("con el reloj del móvil atrasado, avisa media hora antes según la hora de la nube", async () => {
	// El móvil va 45 minutos atrasado: cuando él marca las 20:00, en la nube son las 20:45 y al enlace
	// le quedan quince minutos. Sin corregir, la banda no saldría hasta que el móvil marcase las 20:30,
	// y la nube ya lo habría cortado a las 20:15 del móvil.
	reloj.desfaseMs = 45 * MIN;
	vi.setSystemTime(HASTA - 60 * MIN);
	act(() => apuntarEnlace(HASTA));
	render(<AvisoEnlace />);
	await banda(TEXTO);
});

it("con el reloj del móvil adelantado, no avisa antes de tiempo", async () => {
	// Dos horas adelantado: el móvil marca las 20:40, pero en la nube son las 18:40.
	reloj.desfaseMs = -120 * MIN;
	vi.setSystemTime(HASTA - 20 * MIN);
	act(() => apuntarEnlace(HASTA));
	render(<AvisoEnlace />);
	await mirado(true);
	// Que la medida ya ha llegado: un ciclo de microtareas más tarde sigue sin banda.
	await act(async () => {});
	expect(screen.queryByRole("status")).toBeNull();
	// Pasan dos horas (en la nube y en el móvil): en la nube son las 20:40 y faltan veinte minutos.
	act(() => vi.advanceTimersByTime(120 * MIN));
	await banda(TEXTO);
});