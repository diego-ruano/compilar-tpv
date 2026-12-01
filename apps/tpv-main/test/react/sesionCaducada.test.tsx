/** @vitest-environment jsdom */
// SEC-SESION (9.14): lo que ve quien usa la Handy cuando la nube da por terminada su sesión.
//
// Rust cierra la sesión (la suya y la credencial de la nube) y avisa con `sesion:caducada`; si lo que
// ha caducado es el enlace del aparato, además pone la presencia en «rechazada por el enlace». La
// pantalla tiene que volver al login diciendo por qué —sin otro logout, que ya lo hizo Rust, y sin un
// «Cargando…» que parpadee— y, con el enlace, enseñar la espera con «Vincular de nuevo» encima de lo que
// haya. Además, desde media hora antes, la banda que avisa de que el enlace se acaba.
//
// Corre el frontend real —AppBoot, App, Login, el puente del servicio nativo de la Handy
// (`socketHandy`), `useAuth`, HandyEsperandoMain— y sustituye sólo el IPC (`invoke`) y los eventos
// de Tauri (`listen`) por un backend de mentira.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { EstadoSocketHandy } from "@tpv/contracts";
import { createMemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "../../src/app/App";
import AppBoot from "../../src/app/AppBoot";
import { horaLocal } from "../../src/app/arranque/enlaceHandy";
import { MSG_ENLACE_CADUCADO } from "../../src/app/arranque/HandyEsperandoMain";
import { olvidarUsuariosDelLogin } from "../../src/features/login/usuariosDelLogin";
import { queryClient } from "../../src/shared/lib/queryClient";
import { useAuth } from "../../src/shared/stores/useAuth";
import { useEnlaceHandy } from "../../src/shared/stores/useEnlaceHandy";
import { useMainPresence } from "../../src/shared/stores/useMainPresence";
import { useMode } from "../../src/shared/stores/useMode";

const MSG_SESION = "Tu sesión ha caducado. Vuelve a entrar.";

const { invoke, listen, backend, eventos } = vi.hoisted(() => {
	const backend = {
		/** `AppState::sesion` */
		sesion: null as { id_usuario: string; rol: string } | null,
		/** `list_login_users` no contesta: si la pantalla esperase a la lista, se vería. */
		listaColgada: false,
		/** Lo que dice el login de hasta cuándo trabaja esta Handy. */
		enlaceHastaMs: null as number | null,
		llamadas: [] as string[],
	};
	const eventos = new Map<string, (e: { payload: unknown }) => void>();

	const hoy = () => {
		const d = new Date();
		return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
	};

	const invoke = async (comando: string, args?: any): Promise<unknown> => {
		backend.llamadas.push(comando);
		switch (comando) {
			case "get_device_mode":
				return "handy";
			case "logout":
				backend.sesion = null;
				return null;
			case "device_get_identity":
				return { deviceId: "dev-ficticio", devicePubkeyB64: "A".repeat(44) };
			case "handy_get_tenant":
				return "tenant-ficticio";
			case "handy_socket_estado":
				return {
					revision: 1, generacion: 1, conexion: 1, tenant_id: "tenant-ficticio",
					estado: "conectada", main_online: true, volcando: false, rechazo: null,
				};
			case "config_get_business_settings":
			case "config_get_ticket_settings":
			case "config_get_contact_settings":
				return {};
			case "setup_pendiente":
				return { pendiente: false, requiere_recuperacion: false, id_usuario: null, nombre: null };
			case "recovery_status":
				return { state: "ready" };
			case "list_login_users":
				if (backend.listaColgada) return new Promise(() => {});
				return [{ id_usuario: "u-cam", nombre: "Lucía", apellido: null, nombre_rol: "Camarero", sin_pin: false }];
			case "get_today_punch_status":
				return { fecha: hoy(), turno_partido: 0, partes: [{ parte: 1, entrada: "09:00", salida: null, estado: "ACTIVO" }] };
			case "login_user":
				if (args?.args?.pin !== "1234") throw { code: "validation", message: "PIN incorrecto" };
				backend.sesion = { id_usuario: "u-cam", rol: "Camarero" };
				return {
					id_usuario: "u-cam", id_trabajador: "t-cam", nombre: "Lucía", apellido: null, rol: "Camarero",
					email: "", requiere_setup: 0, enlace_hasta_ms: backend.enlaceHastaMs,
				};
			case "permisos_sesion":
				if (!backend.sesion) throw { code: "permiso_denegado", message: "Inicia sesión para hacer esto" };
				return { rol: backend.sesion.rol, permisos: ["servicio.vender"] };
			default:
				return null;
		}
	};

	const listen = async (nombre: string, callback: (e: { payload: unknown }) => void) => {
		eventos.set(nombre, callback);
		return () => eventos.delete(nombre);
	};

	return { invoke: vi.fn(invoke), listen: vi.fn(listen), backend, eventos };
});

vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("../../src/shared/lib/useMainSocket", () => ({ useMainSocket: () => {} }));
vi.mock("../../src/shared/lib/useImageUrl", () => ({ useImageUrl: () => "" }));
vi.mock("../../src/shared/ui/UpdateBanner", () => ({ default: () => null }));
vi.mock("../../src/app/layoutComponent/Titlebar", () => ({ default: () => null }));
vi.mock("../../src/app/arranque/useLicencia", () => ({
	useLicencia: () => ({ lic: null, gate: "loading", refrescarLicencia: async () => {}, refrescarGate: async () => {} }),
}));
vi.mock("../../src/app/layouts/layout", () => ({
	default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

/** Lo que el servicio nativo publica: la foto de la presencia, con lo que cambie. */
const foto = (cambio: Partial<EstadoSocketHandy>): EstadoSocketHandy => ({
	revision: 1, generacion: 1, conexion: 1, tenant_id: "tenant-ficticio",
	estado: "conectada", main_online: true, volcando: false, rechazo: null, ...cambio,
});

function emitir(evento: string, payload: unknown) {
	act(() => eventos.get(evento)!({ payload }));
}

const logouts = () => backend.llamadas.filter((c) => c === "logout").length;

function arrancarHandy() {
	render(
		<QueryClientProvider client={queryClient}>
			<AppBoot router={createMemoryRouter([
				{ path: "/", element: <App />, children: [{ index: true, element: <p>Venta rápida (ficticia)</p> }] },
			])} />
		</QueryClientProvider>,
	);
}

async function pulsar(nombre: string | RegExp) {
	const boton = await waitFor(() => {
		const b = screen.getByRole("button", { name: nombre });
		expect(b).toBeEnabled();
		return b;
	});
	fireEvent.click(boton);
}

/** Desde el login, con la lista pintada: Lucía, su PIN y «Entrar». */
async function entrarComoCamarero() {
	const usuario = await waitFor(() => {
		const b = screen.getAllByText("Lucía")[0].closest("button")!;
		expect(b).toBeEnabled();
		return b;
	});
	fireEvent.click(usuario);
	expect((await screen.findAllByText("Fichar salida")).length).toBeGreaterThan(0);
	for (const cifra of ["1", "2", "3", "4"]) await pulsar(cifra);
	await pulsar("Entrar");
	expect(await screen.findByText("Venta rápida (ficticia)")).toBeInTheDocument();
}

beforeEach(() => {
	backend.sesion = null;
	backend.listaColgada = false;
	backend.enlaceHastaMs = null;
	backend.llamadas = [];
	eventos.clear();
	olvidarUsuariosDelLogin();
	useMode.setState({ mode: "loading" });
	useAuth.setState({ role: "", idUsuario: null, nombre: null, idTrabajador: null, requiresSetup: false, email: null, motivoCierre: null });
	useMainPresence.setState({ generacion: -1, conexion: -1, tenantId: null, estadoConexion: "pausada", mainOnline: null, rechazo: null, volcando: false });
	useEnlaceHandy.setState({ hastaMs: null, generacion: null });
});

afterEach(() => {
	cleanup();
	queryClient.clear();
});

it("la sesión que caduca en la nube vuelve al login con el motivo, sin «Cargando» ni otro logout", async () => {
	arrancarHandy();
	await entrarComoCamarero();

	// La lista no va a llegar: si el login la esperase, se vería «Cargando usuarios...».
	backend.listaColgada = true;
	const antes = logouts();
	emitir("sesion:caducada", { codigo: "sesion_caducada", mensaje: MSG_SESION });

	expect(await screen.findByText(MSG_SESION)).toBeInTheDocument();
	expect(screen.queryByText("Venta rápida (ficticia)")).toBeNull();
	// La lista de antes, ya pintada, mientras se relee.
	expect(screen.getAllByText("Lucía").length).toBeGreaterThan(0);
	expect(screen.queryByText(/Cargando/)).toBeNull();
	// Rust ya la cerró: la pantalla no manda otro `logout`.
	expect(logouts()).toBe(antes);
	expect(useAuth.getState().role).toBe("");
});

it("con el enlace caducado, la espera pide volver a vincular encima del login, que dice por qué", async () => {
	arrancarHandy();
	await entrarComoCamarero();

	// Lo que hace Rust (`rechazo_de_la_nube`): la presencia, rechazada por el enlace, y el aviso.
	emitir("handy:estado", foto({ revision: 10, estado: "rechazada", main_online: null, rechazo: "enlace" }));
	emitir("sesion:caducada", { codigo: "enlace_caducado", mensaje: MSG_ENLACE_CADUCADO });

	expect(await screen.findByText("Hay que volver a vincular esta Handy")).toBeInTheDocument();
	// Debajo, sin desmontar el arranque, el login con el motivo (fuera de alcance mientras tanto).
	const motivo = await screen.findByText(MSG_ENLACE_CADUCADO);
	expect(motivo.closest("[inert]")).not.toBeNull();
	expect(screen.queryByText("Venta rápida (ficticia)")).toBeNull();

	await pulsar("Vincular de nuevo");
	expect(await screen.findByText("Conecta este Handy")).toBeInTheDocument();
});

it("desde media hora antes la banda avisa de que se acaba el enlace, y se va al vincular de nuevo", async () => {
	backend.enlaceHastaMs = Date.now() + 20 * 60_000;
	const texto = `Esta Handy deja de trabajar a las ${horaLocal(backend.enlaceHastaMs)}. Pide en la Main que la vuelvan a vincular.`;
	arrancarHandy();
	await entrarComoCamarero();
	expect(await screen.findByText(texto)).toBeInTheDocument();

	// Al cerrar la sesión sigue: es del aparato, y en el login también hace falta saberlo.
	act(() => useAuth.getState().logout());
	expect(await screen.findAllByText("Lucía")).not.toHaveLength(0);
	expect(screen.getByText(texto)).toBeInTheDocument();

	// Otro vínculo (la Handy vinculada de nuevo): la banda se va hasta que el login traiga el plazo nuevo.
	emitir("handy:estado", foto({ revision: 20, generacion: 2, conexion: 2 }));
	await waitFor(() => expect(screen.queryByText(texto)).toBeNull());
});

it("con el enlace lejos, no hay banda", async () => {
	backend.enlaceHastaMs = Date.now() + 8 * 60 * 60_000;
	arrancarHandy();
	await entrarComoCamarero();
	expect(useEnlaceHandy.getState().hastaMs).toBe(backend.enlaceHastaMs);
	expect(screen.queryByText(/deja de trabajar/)).toBeNull();
});
