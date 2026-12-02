/** @vitest-environment jsdom */
// La pantalla de fichar y entrar (`Login.tsx`), con un backend de mentira en lugar del IPC.
//
// - AUT-INC-01: «Mostrar PIN» es de quien lo pulsó; el siguiente trabajador teclea oculto.
// - TRA-INC-04: lo que hacen otros equipos (la réplica) se ve sin volver a tocar nada.
// - AUT-INC-02: si la jornada es de ayer lo dice el backend.
// - SEC-SESION (9.8): «Partido» es de la pantalla hasta que lo guarda un fichaje, con su PIN; sin
//   fichaje que lo lleve, «Guardar turno», y al entrar se guarda antes. Nunca manda la fecha.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import Login from "../../src/app/pages/Login";
import { olvidarUsuariosDelLogin } from "../../src/features/login/usuariosDelLogin";
import { useSyncSignal } from "../../src/shared/stores/useSyncSignal";
import { ToastProvider } from "../../src/shared/toast";

type Parte = { parte: number; entrada: string | null; salida: string | null; estado: string | null };
type Estado = { fecha: string; turno_partido: number; partes: Parte[]; jornada_anterior?: boolean };

const { invoke, backend } = vi.hoisted(() => {
    const backend = {
        usuarios: [] as { id_usuario: string; nombre: string; apellido: null; nombre_rol: string; sin_pin: boolean }[],
        estados: new Map<string, Estado>(),
        /** Lo que contesta `punch`: el estado nuevo o un error. */
        punch: null as null | ((args: { id_usuario: string; tipo?: string | null; turno_partido?: boolean | null }) => Estado),
        llamadas: [] as { comando: string; args: any }[],
        /** Si está, cada lectura del fichaje espera a lo que devuelva (y falla si rechaza). */
        pausaEstado: null as null | (() => Promise<void>),
    };
    const invoke = async (comando: string, args?: any): Promise<unknown> => {
        backend.llamadas.push({ comando, args: args?.args ?? args });
        switch (comando) {
            case "list_login_users":
                return backend.usuarios;
            case "get_today_punch_status":
                if (backend.pausaEstado) await backend.pausaEstado();
                return backend.estados.get(args.args.id_usuario);
            case "punch": {
                if (!backend.punch) throw { code: "internal", message: "sin punch" };
                const st = backend.punch(args.args);
                backend.estados.set(args.args.id_usuario, st);
                return st;
            }
            case "login_user":
                return {
                    id_usuario: args.args.id_usuario,
                    id_trabajador: null,
                    nombre: "Ana",
                    apellido: null,
                    rol: "Camarero",
                    email: "",
                    requiere_setup: 0,
                    enlace_hasta_ms: null,
                };
            default:
                return null;
        }
    };
    return { invoke: vi.fn(invoke), backend };
});

vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke }));
vi.mock("../../src/app/layoutComponent/Titlebar", () => ({ default: () => null }));

const sinFichar = (fecha = "2026-11-18"): Estado => ({
    fecha,
    turno_partido: 0,
    partes: [{ parte: 1, entrada: null, salida: null, estado: null }],
});
const conEntrada = (fecha = "2026-11-18"): Estado => ({
    fecha,
    turno_partido: 0,
    partes: [{ parte: 1, entrada: "09:00", salida: null, estado: "ABIERTO" }],
});

beforeEach(() => {
    backend.usuarios = [
        { id_usuario: "u-ana", nombre: "Ana", apellido: null, nombre_rol: "Camarero", sin_pin: false },
        { id_usuario: "u-luis", nombre: "Luis", apellido: null, nombre_rol: "Camarero", sin_pin: false },
    ];
    backend.estados = new Map([
        ["u-ana", sinFichar()],
        ["u-luis", sinFichar()],
    ]);
    backend.punch = null;
    backend.llamadas = [];
    backend.pausaEstado = null;
    // Cada caso pinta el login desde cero: sin la lista que dejó el anterior (SEC-SESION).
    olvidarUsuariosDelLogin();
});
afterEach(cleanup);

function pintarLogin() {
    render(
        <ToastProvider>
            <MemoryRouter>
                <Login />
            </MemoryRouter>
        </ToastProvider>,
    );
}

async function elegir(nombre: string) {
    const boton = await waitFor(() => {
        const b = screen.getAllByRole("button", { name: new RegExp(nombre) })[0];
        expect(b).toBeEnabled();
        return b;
    });
    fireEvent.click(boton);
}

async function teclear(pin: string) {
    for (const d of pin) {
        const tecla = await waitFor(() => {
            const b = screen.getByRole("button", { name: d });
            expect(b).toBeEnabled();
            return b;
        });
        fireEvent.click(tecla);
    }
}

async function pulsar(nombre: string | RegExp) {
    const boton = await waitFor(() => {
        const b = screen.getAllByRole("button", { name: nombre })[0];
        expect(b).toBeEnabled();
        return b;
    });
    fireEvent.click(boton);
}

it("«Mostrar PIN» no pasa al siguiente trabajador ni sobrevive al fichaje (AUT-INC-01)", async () => {
    pintarLogin();
    await elegir("Ana");
    await pulsar("Mostrar PIN");
    await screen.findByRole("button", { name: "Ocultar PIN" });

    // Otro trabajador: el ojo vuelve a estar cerrado.
    await elegir("Luis");
    await screen.findByRole("button", { name: "Mostrar PIN" });
    expect(screen.queryByRole("button", { name: "Ocultar PIN" })).toBeNull();

    // «Cambiar usuario» también.
    await pulsar("Mostrar PIN");
    await screen.findByRole("button", { name: "Ocultar PIN" });
    await pulsar("Cambiar usuario");
    await screen.findByRole("button", { name: "Mostrar PIN" });

    // Y tras fichar, para quien teclee después en el mismo equipo.
    backend.punch = () => conEntrada();
    await elegir("Ana");
    await pulsar("Mostrar PIN");
    await teclear("1234");
    await pulsar("Fichar entrada");
    await screen.findAllByRole("button", { name: "Fichar salida" });
    await screen.findByRole("button", { name: "Mostrar PIN" });
});

/** Llega un cambio replicado que ha tocado `tablas`. */
function llegaCambio(tablas: string[]) {
    act(() =>
        useSyncSignal
            .getState()
            .bump({ ids: [], touchedComanda: false, uncertain: false, touchedCatalog: false }, tablas),
    );
}

const lecturas = (comando: string) => backend.llamadas.filter((l) => l.comando === comando).length;

it("un trabajador dado de alta en otro equipo aparece sin «Cargando» (TRA-INC-04)", async () => {
    pintarLogin();
    await screen.findAllByRole("button", { name: /Ana/ });

    backend.usuarios = [
        ...backend.usuarios,
        { id_usuario: "u-marta", nombre: "Marta", apellido: null, nombre_rol: "Cocinero", sin_pin: false },
    ];
    // Un cambio de otra cosa no relee la lista.
    llegaCambio(["productos"]);
    expect(lecturas("list_login_users")).toBe(1);

    llegaCambio(["usuarios"]);
    await screen.findAllByRole("button", { name: /Marta/ });
    expect(screen.queryByText("Cargando usuarios...")).toBeNull();
});

it("quien deja de poder entrar deja de estar seleccionado (TRA-INC-04)", async () => {
    pintarLogin();
    await elegir("Luis");
    await screen.findAllByRole("button", { name: "Fichar entrada" });

    backend.usuarios = backend.usuarios.filter((u) => u.id_usuario !== "u-luis");
    llegaCambio(["usuarios"]);
    await waitFor(() => expect(screen.queryAllByRole("button", { name: /Luis/ })).toHaveLength(0));
    expect(screen.getByText("Sin usuario")).toBeInTheDocument();
});

it("la entrada fichada en otro equipo cambia el botón a «Fichar salida» (TRA-INC-04)", async () => {
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada" });
    const antes = lecturas("get_today_punch_status");

    backend.estados.set("u-ana", conEntrada());
    llegaCambio(["comandas"]);
    expect(lecturas("get_today_punch_status")).toBe(antes);

    llegaCambio(["fichajes"]);
    await screen.findAllByRole("button", { name: "Fichar salida" });
    // Sin pasar por «Cargando...» mientras relee.
    expect(screen.queryByText("Cargando...")).toBeNull();
});

it("la réplica a mitad de la primera lectura no ofrece «Fichar entrada» a quien ya la fichó", async () => {
    // Lo vio la tanda E2E al volver a entrar en un equipo mientras bajaban sus cambios: la lectura de
    // la selección quedaba atrás por la de la réplica, «Cargando...» se apagaba sin estado y, hasta que
    // llegaba la segunda, el botón decía «Fichar entrada».
    backend.estados.set("u-ana", conEntrada());
    const pendientes: Array<() => void> = [];
    backend.pausaEstado = () => new Promise<void>((seguir) => pendientes.push(seguir));
    pintarLogin();
    await elegir("Ana");
    await waitFor(() => expect(pendientes).toHaveLength(1));

    llegaCambio(["fichajes"]);
    await waitFor(() => expect(pendientes).toHaveLength(2));

    // Vuelve la de la selección, que ya no es la última: no pinta nada y el fichaje sigue sin saberse.
    await act(async () => pendientes[0]());
    expect(screen.queryAllByRole("button", { name: "Fichar entrada" })).toHaveLength(0);
    expect(screen.getAllByText("Cargando...").length).toBeGreaterThan(0);

    await act(async () => pendientes[1]());
    await screen.findAllByRole("button", { name: "Fichar salida" });
    expect(screen.queryByText("Cargando...")).toBeNull();
});

it("si la primera lectura falla después de que la de la réplica haya traído el fichaje, éste se queda", async () => {
    backend.estados.set("u-ana", conEntrada());
    const pendientes: Array<{ seguir: () => void; fallar: (e: unknown) => void }> = [];
    backend.pausaEstado = () => new Promise<void>((seguir, fallar) => pendientes.push({ seguir, fallar }));
    pintarLogin();
    await elegir("Ana");
    await waitFor(() => expect(pendientes).toHaveLength(1));

    llegaCambio(["fichajes"]);
    await waitFor(() => expect(pendientes).toHaveLength(2));
    // La de la réplica trae el fichaje; la de la selección sigue en vuelo («Cargando...» hasta que vuelva).
    await act(async () => pendientes[1].seguir());

    // La de la selección, ya atrás, falla: ni borra lo que trajo la otra ni lo avisa.
    await act(async () => pendientes[0].fallar({ code: "internal", message: "La base no contesta." }));
    await screen.findAllByRole("button", { name: "Fichar salida" });
    expect(screen.queryByText("Cargando...")).toBeNull();
    expect(screen.queryByText("No se pudo comprobar el fichaje")).toBeNull();
});

it("si no se puede leer el fichaje, ofrece fichar en vez de quedarse en «Cargando...»", async () => {
    backend.pausaEstado = () => Promise.reject({ code: "internal", message: "La base no contesta." });
    pintarLogin();
    await elegir("Ana");
    await screen.findByText("No se pudo comprobar el fichaje");
    await screen.findAllByRole("button", { name: "Fichar entrada" });
    expect(screen.queryByText("Cargando...")).toBeNull();
});

it("tras un fichaje rechazado relee el estado y deja de ofrecer el botón de antes (TRA-INC-04)", async () => {
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada" });

    // Otra Handy ya ha fichado la entrada y el aviso todavía no ha llegado.
    backend.estados.set("u-ana", conEntrada());
    backend.punch = () => {
        throw { code: "conflict", message: "Tienes un fichaje abierto. Ficha salida antes de fichar entrada." };
    };
    await teclear("1234");
    await pulsar("Fichar entrada");
    await screen.findAllByRole("button", { name: "Fichar salida" });
});

it("«Jornada de ayer» lo dice el backend, no el reloj del dispositivo (AUT-INC-02)", async () => {
    // Una jornada de hoy del negocio que, para el reloj de este dispositivo, es de otro día.
    backend.estados.set("u-ana", { ...conEntrada("1999-01-01"), jornada_anterior: false });
    backend.estados.set("u-luis", { ...conEntrada("1999-01-01"), jornada_anterior: true });
    pintarLogin();

    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar salida" });
    expect(screen.getByText("Fichaje de hoy")).toBeInTheDocument();
    expect(screen.queryByText("Jornada de ayer")).toBeNull();

    await elegir("Luis");
    await screen.findByText("Jornada de ayer");
});

/** La casilla «Partido» (la primera: la de la vista estrecha; las dos cambian lo mismo). */
async function casilla() {
    return waitFor(() => {
        const c = screen.getAllByRole("checkbox")[0] as HTMLInputElement;
        expect(c).toBeEnabled();
        return c;
    });
}

const fichajes = () => backend.llamadas.filter((l) => l.comando === "punch").map((l) => l.args);

const primeraParteCerrada = (turno_partido: number): Estado => ({
    fecha: "2026-11-18",
    turno_partido,
    partes: [{ parte: 1, entrada: "09:00", salida: "13:00", estado: "CERRADO" }],
});

it("marcar «Partido» no guarda nada: lo lleva el fichaje, sin la fecha de lo que hay a la vista", async () => {
    // Lo que había en pantalla era de ayer; pasada la medianoche se marca antes de fichar.
    backend.estados.set("u-ana", sinFichar("1999-01-01"));
    backend.punch = () => ({ ...conEntrada(), turno_partido: 1 });
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada" });

    fireEvent.click(await casilla());
    expect((await casilla()).checked).toBe(true);
    expect(fichajes()).toEqual([]);
    expect(screen.getByText("Sin guardar: se guarda al fichar o al entrar.")).toBeInTheDocument();

    await teclear("1234");
    await pulsar("Fichar entrada");
    await screen.findAllByRole("button", { name: "Fichar salida" });
    expect(fichajes()).toEqual([{ id_usuario: "u-ana", pin: "1234", tipo: "entrada", turno_partido: true }]);
    expect(screen.queryByText(/Sin guardar/)).toBeNull();
});

it("tras la primera salida, marcar «Partido» ofrece la segunda entrada, que lo lleva (replica-y-do-1)", async () => {
    backend.estados.set("u-ana", primeraParteCerrada(0));
    backend.punch = () => ({
        ...primeraParteCerrada(1),
        partes: [...primeraParteCerrada(1).partes, { parte: 2, entrada: "17:00", salida: null, estado: "ABIERTO" }],
    });
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichaje completado" });

    fireEvent.click(await casilla());
    await teclear("1234");
    await pulsar("Fichar entrada (2ª)");
    await screen.findAllByRole("button", { name: "Fichar salida (2ª)" });
    expect(fichajes()).toEqual([{ id_usuario: "u-ana", pin: "1234", tipo: "entrada", turno_partido: true }]);
});

it("desmarcarlo tras la primera salida: «Guardar turno» lo manda solo, sin fichaje (replica-y-do-1)", async () => {
    backend.estados.set("u-ana", primeraParteCerrada(1));
    backend.punch = () => primeraParteCerrada(0);
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada (2ª)" });

    fireEvent.click(await casilla());
    // Sin fichaje pendiente, el botón guarda la casilla.
    await screen.findAllByRole("button", { name: "Guardar turno" });
    expect(screen.getByText("Pendiente: guardar turno")).toBeInTheDocument();
    await teclear("1234");
    await pulsar("Guardar turno");
    await screen.findAllByRole("button", { name: "Fichaje completado" });
    expect(fichajes()).toEqual([{ id_usuario: "u-ana", pin: "1234", tipo: null, turno_partido: false }]);
    expect((await casilla()).checked).toBe(false);
});

it("volver a dejarla como estaba no guarda nada", async () => {
    backend.estados.set("u-ana", primeraParteCerrada(1));
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada (2ª)" });

    fireEvent.click(await casilla());
    await screen.findAllByRole("button", { name: "Guardar turno" });
    fireEvent.click(await casilla());
    await screen.findAllByRole("button", { name: "Fichar entrada (2ª)" });
    expect(screen.queryByText(/Sin guardar/)).toBeNull();
});

it("la casilla tocada se olvida al cambiar de usuario", async () => {
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada" });
    fireEvent.click(await casilla());
    expect((await casilla()).checked).toBe(true);

    await elegir("Luis");
    await screen.findAllByRole("button", { name: "Fichar entrada" });
    expect((await casilla()).checked).toBe(false);
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar entrada" });
    expect((await casilla()).checked).toBe(false);
    expect(fichajes()).toEqual([]);
});

it("«Entrar» guarda antes la casilla que no ha llevado ningún fichaje, con el mismo PIN", async () => {
    backend.estados.set("u-ana", conEntrada());
    backend.punch = () => ({ ...conEntrada(), turno_partido: 1 });
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar salida" });

    fireEvent.click(await casilla());
    await teclear("1234");
    await pulsar(/Entrar/);
    await waitFor(() => expect(lecturas("login_user")).toBe(1));
    const orden = backend.llamadas.map((l) => l.comando).filter((c) => c === "punch" || c === "login_user");
    expect(orden).toEqual(["punch", "login_user"]);
    expect(fichajes()).toEqual([{ id_usuario: "u-ana", pin: "1234", tipo: null, turno_partido: true }]);
});

it("si no se puede guardar la casilla, no entra", async () => {
    backend.estados.set("u-ana", conEntrada());
    backend.punch = () => {
        throw { code: "validation", message: "PIN incorrecto" };
    };
    pintarLogin();
    await elegir("Ana");
    await screen.findAllByRole("button", { name: "Fichar salida" });

    fireEvent.click(await casilla());
    await teclear("9999");
    await pulsar(/Entrar/);
    await screen.findByText("No se pudo guardar el turno partido");
    expect(lecturas("login_user")).toBe(0);
});
