/** @vitest-environment jsdom */
// INC-20261030-014: quedarse sin Main bloqueaba el Handy sustituyendo la aplicación entera por la
// pantalla de espera. Al volver la Main, cada página empezaba de cero y se perdía lo que se estaba
// editando. Una vez ha trabajado con ese vínculo, la espera se pone encima y lo de debajo se queda.
import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { createMemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import AppBoot from "../../src/app/AppBoot";
import { MSG_ENLACE_CADUCADO } from "../../src/app/arranque/HandyEsperandoMain";
import { useMainPresence, type MotivoRechazo } from "../../src/shared/stores/useMainPresence";
import { useMode } from "../../src/shared/stores/useMode";

const emparejamiento = vi.hoisted(() => ({ volverAVincular: vi.fn() }));

vi.mock("@tpv/client", () => ({ commands: { logout: async () => {}, relojDesfase: async () => ({ desfaseMs: null }) } }));
vi.mock("../../src/shared/lib/useHandySocket", () => ({ useHandySocket: () => {} }));
vi.mock("../../src/shared/lib/useMainSocket", () => ({ useMainSocket: () => {} }));
vi.mock("../../src/shared/lib/useImageUrl", () => ({ useImageUrl: () => "" }));
vi.mock("../../src/shared/ui/UpdateBanner", () => ({ default: () => null }));
vi.mock("../../src/app/layoutComponent/Titlebar", () => ({ default: () => null }));
vi.mock("../../src/shared/stores/useEstadoSync", () => ({
    useEstadoSync: (sel: (s: unknown) => unknown) => sel({ hidratar: async () => {}, reintentar: () => {} }),
}));
vi.mock("../../src/app/arranque/useLicencia", () => ({
    useLicencia: () => ({ lic: null, gate: "loading", refrescarLicencia: async () => {}, refrescarGate: async () => {} }),
}));
vi.mock("../../src/app/arranque/useModoDispositivo", () => ({
    useModoDispositivo: () => ({ ocupado: false, error: null, elegir: () => {}, volverAlSelector: () => {} }),
}));
vi.mock("../../src/app/arranque/useEmparejamientoHandy", () => ({
    useEmparejamientoHandy: () => ({ estado: { step: "paired" }, volverAVincular: emparejamiento.volverAVincular }),
}));

/** Una página con un borrador sin guardar, como la ficha de un producto a medio editar. */
function Ficha() {
    const [nombre, setNombre] = useState("");
    return <input aria-label="Nombre del producto" value={nombre} onChange={(e) => setNombre(e.target.value)} />;
}

afterEach(() => cleanup());

function presencia(mainOnline: boolean | null, generacion = 1, rechazo: MotivoRechazo | null = null) {
    act(() => useMainPresence.setState({ mainOnline, volcando: false, rechazo, generacion }));
}

it("al quedarse sin Main, el borrador sigue ahí cuando vuelve", async () => {
    useMode.setState({ mode: "handy" });
    presencia(true);
    render(<AppBoot router={createMemoryRouter([{ path: "/", element: <Ficha /> }])} />);
    fireEvent.change(await screen.findByLabelText("Nombre del producto"), { target: { value: "Croquetas" } });

    presencia(false);
    expect(await screen.findByText("La Main no está activa")).toBeInTheDocument();
    presencia(true);
    await waitFor(() => expect(screen.queryByText("La Main no está activa")).not.toBeInTheDocument());

    expect(screen.getByLabelText("Nombre del producto")).toHaveValue("Croquetas");
});

it("con la espera encima, lo de debajo no se puede tocar", async () => {
    useMode.setState({ mode: "handy" });
    presencia(true);
    render(<AppBoot router={createMemoryRouter([{ path: "/", element: <Ficha /> }])} />);
    const campo = await screen.findByLabelText("Nombre del producto");
    presencia(false);
    await screen.findByText("La Main no está activa");
    expect(campo.closest("[inert]")).not.toBeNull();
});

it("un vínculo nuevo empieza sin nada que conservar: la espera es la pantalla entera", async () => {
    useMode.setState({ mode: "handy" });
    presencia(true, 1);
    render(<AppBoot router={createMemoryRouter([{ path: "/", element: <Ficha /> }])} />);
    await screen.findByLabelText("Nombre del producto");
    presencia(null, 2);
    expect(await screen.findByText("Conectando con la Main…")).toBeInTheDocument();
    expect(screen.queryByLabelText("Nombre del producto")).not.toBeInTheDocument();
});

/* ── SEC-SESION (9.14): el enlace caducado ────────────────────────────────────────────────────── */

it("con el enlace caducado trabajando, la espera encima pide volver a vincular y lo de debajo se conserva", async () => {
    emparejamiento.volverAVincular.mockClear();
    useMode.setState({ mode: "handy" });
    presencia(true);
    render(<AppBoot router={createMemoryRouter([{ path: "/", element: <Ficha /> }])} />);
    const campo = await screen.findByLabelText("Nombre del producto");
    fireEvent.change(campo, { target: { value: "Croquetas" } });

    presencia(null, 1, "enlace");
    expect(await screen.findByText("Hay que volver a vincular esta Handy")).toBeInTheDocument();
    expect(screen.getByText(new RegExp(MSG_ENLACE_CADUCADO.replace(/\./g, "\\.")))).toBeInTheDocument();
    // Encima, sin desmontar lo de debajo, que no se puede tocar.
    expect(campo.closest("[inert]")).not.toBeNull();
    expect(screen.getByLabelText("Nombre del producto")).toHaveValue("Croquetas");

    // «Vincular de nuevo» es la acción principal (la primera) y lleva a la vinculación.
    const botones = screen.getAllByRole("button");
    expect(botones[0]).toHaveTextContent("Vincular de nuevo");
    expect(botones[1]).toHaveTextContent("Reintentar conexión");
    fireEvent.click(botones[0]!);
    expect(emparejamiento.volverAVincular).toHaveBeenCalledOnce();
});

it("aunque la presencia dijera que hay Main, el enlace rechazado manda", async () => {
    useMode.setState({ mode: "handy" });
    presencia(true);
    render(<AppBoot router={createMemoryRouter([{ path: "/", element: <Ficha /> }])} />);
    await screen.findByLabelText("Nombre del producto");
    presencia(true, 1, "enlace");
    expect(await screen.findByText("Hay que volver a vincular esta Handy")).toBeInTheDocument();
});

it("sin haber trabajado con este vínculo, la espera del enlace es la pantalla entera", async () => {
    useMode.setState({ mode: "handy" });
    presencia(null, 3, "enlace");
    render(<AppBoot router={createMemoryRouter([{ path: "/", element: <Ficha /> }])} />);
    expect(await screen.findByText("Hay que volver a vincular esta Handy")).toBeInTheDocument();
    expect(screen.queryByLabelText("Nombre del producto")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button")[0]).toHaveTextContent("Vincular de nuevo");
});

it("lo que dice la espera del enlace es el mensaje de enlace_caducado, el de Rust y el del worker", () => {
    const leer = (ruta: string) => readFileSync(new URL(ruta, import.meta.url), "utf8");
    const rust = leer("../../../../crates/tpv-contracts/src/errors.rs").match(/pub const ENLACE_CADUCADO: &str = "([^"]+)";/);
    // En el worker, la de `MENSAJES` (las otras entradas con esa clave son el propio identificador).
    const worker = [...leer("../../../cloud-worker-licensing/src/lib/errorCodes.ts").matchAll(/enlace_caducado: "([^"]+)"/g)].map((m) => m[1]);
    expect(rust?.[1]).toBe(MSG_ENLACE_CADUCADO);
    expect(worker).toContain(MSG_ENLACE_CADUCADO);
});
