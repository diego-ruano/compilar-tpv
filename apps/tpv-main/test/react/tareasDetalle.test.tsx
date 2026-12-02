/** @vitest-environment jsdom */
// INC-20261030-010: el detalle de una tarea abierta desde la lista de gestión no puede pasar a la
// vista propia, con «Marcar como finalizada», cuando a quien la mira le quitan el permiso; ni
// quedarse abierto si la tarea ya no está en su lista.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tareas from "../../src/app/pages/Tareas";
import { useAuth } from "../../src/shared/stores/useAuth";

const { estado, consulta, mutacion, tarea, finalizar, finalizarOtra, leerAsignados, avisarDelFallo, actualizar } = vi.hoisted(() => ({
    finalizar: vi.fn(async (_: unknown): Promise<boolean> => true),
    actualizar: vi.fn(async (_: unknown): Promise<boolean> => true),
    finalizarOtra: vi.fn(async (_: unknown): Promise<boolean> => true),
    leerAsignados: vi.fn(async (_: unknown): Promise<unknown[]> => []),
    avisarDelFallo: vi.fn((_titulo: string, _e: unknown) => {}),
    estado: { gestiona: true, propias: true, admin: [] as unknown[], mias: [] as unknown[], trabajadores: [] as unknown[], asignados: [] as unknown[] },
    consulta: (data: unknown[]) => ({ data, isSuccess: true, isFetching: false, refetch: async () => ({}) }),
    mutacion: () => ({ mutateAsync: async () => true, isPending: false }),
    tarea: { ID_Tarea: "t1", Titulo: "Limpiar la barra", Descripcion: null, Fecha_Limite: null, Fecha_Creacion: "2026-10-30 10:00:00", Total_Asignados: 2, Total_Finalizadas: 0 },
}));
vi.mock("../../src/shared/lib/usePermisos", () => ({
    usePermisos: () => ({
        puede: (c: string) => (c === "tareas.gestionar" ? estado.gestiona : c === "tareas.propias" ? estado.propias : true),
    }),
}));
vi.mock("../../src/features/tareas/tareasQueries", () => ({
    useTrabajadores: () => consulta(estado.trabajadores),
    useTareasAdmin: () => consulta(estado.admin),
    useMisTareas: () => consulta(estado.mias),
    usePapelera: () => consulta([]),
    useCreateTarea: mutacion, useUpdateTarea: () => ({ mutateAsync: actualizar, isPending: false }),
    useSetAsignacionesTarea: mutacion,
    useDeleteTarea: mutacion, useRestaurarTarea: mutacion, useVaciarPapelera: mutacion,
    useMarcarTareaFinalizada: () => ({ mutateAsync: finalizar, isPending: false }),
    useFinalizarAsignacion: () => ({ mutateAsync: finalizarOtra, isPending: false, variables: undefined }),
}));
vi.mock("@tpv/client", () => ({
    commands: {
        tareasGetTareaById: async ({ id_tarea }: { id_tarea: string }) =>
            (estado.admin as { ID_Tarea: string }[]).find((t) => t.ID_Tarea === id_tarea) ?? tarea,
        tareasGetTareaAsignados: leerAsignados,
    },
    esError: (e: unknown, code: string) => (e as { code?: string } | null)?.code === code,
}));
// Como el de verdad, pero el aviso va a un espía: el título dice qué falló.
vi.mock("../../src/shared/lib/conAviso", () => ({
    conAviso: (fn: () => unknown, titulo = "No se ha podido completar la acción") => () => {
        Promise.resolve(fn()).catch((e: unknown) => avisarDelFallo(titulo, e));
    },
    avisarDelFallo,
}));

beforeEach(() => {
    leerAsignados.mockImplementation(async () => estado.asignados);
});

afterEach(() => {
    cleanup();
    finalizar.mockReset();
    finalizar.mockImplementation(async () => true);
    actualizar.mockReset();
    actualizar.mockImplementation(async () => true);
    finalizarOtra.mockReset();
    finalizarOtra.mockImplementation(async () => true);
    leerAsignados.mockReset();
    avisarDelFallo.mockClear();
    Object.assign(estado, { gestiona: true, propias: true, admin: [], mias: [], trabajadores: [], asignados: [] });
});

async function abrirComoGestor() {
    useAuth.setState({ idUsuario: "u", idTrabajador: "encargado", role: "encargado" });
    estado.admin = [tarea];
    const vista = render(<Tareas />);
    fireEvent.click(await screen.findByText("Limpiar la barra"));
    await screen.findByText(/Progreso:/);
    return vista;
}

it("al quitar el permiso de gestión con una tarea ajena abierta, el detalle se cierra", async () => {
    const { rerender } = await abrirComoGestor();
    estado.gestiona = false;
    rerender(<Tareas />);
    await waitFor(() => expect(screen.queryByText(/Progreso:/)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Marcar como finalizada" })).not.toBeInTheDocument();
});

it("si la tarea desaparece de la lista (la borró otro equipo), el detalle se cierra", async () => {
    const { rerender } = await abrirComoGestor();
    estado.admin = [];
    rerender(<Tareas />);
    await waitFor(() => expect(screen.queryByText(/Progreso:/)).not.toBeInTheDocument());
});

// TAR-INC-02: quitar la única asignación dejaba la tarea fuera de todas las listas.
it("una tarea sin asignados sale en Pendientes y no se guarda sin nadie", async () => {
    useAuth.setState({ idUsuario: "u", idTrabajador: "encargado", role: "encargado" });
    estado.trabajadores = [{ ID_Trabajador: "ana", ID_Usuario: "u1", Nombre: "Ana", Apellido: null, Puesto: "Sala", Email: "" }];
    estado.admin = [{ ...tarea, Total_Asignados: 0, Total_Finalizadas: 0 }];
    render(<Tareas />);
    expect(await screen.findByText("Sin asignar")).toBeInTheDocument();

    fireEvent.click(screen.getByText("Limpiar la barra"));
    await screen.findByText(/Progreso:/);
    const guardar = screen.getByRole("button", { name: "Guardar cambios" });
    expect(guardar).toBeDisabled();
    expect(screen.getByText("Asigna la tarea a alguien.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox"));
    expect(guardar).toBeEnabled();
});

// TAR-INC-03: el Encargado, con los dos permisos, abre sus tareas en el detalle de gestión, que no
// tenía cómo acabar la suya.
describe("quien gestiona y tiene la suya pendiente", () => {
    const asignacion = (ID_Trabajador: string, Estado: string) => ({
        ID_Trabajador, Nombre: ID_Trabajador, Apellido: null, Puesto: null,
        Asignada_At: "2026-10-30 10:00:00", Estado, Finalizada_At: null,
    });

    it("puede marcar la suya como finalizada desde el detalle de gestión", async () => {
        estado.asignados = [asignacion("encargado", "PENDIENTE"), asignacion("ana", "PENDIENTE")];
        await abrirComoGestor();
        fireEvent.click(await screen.findByRole("button", { name: "Marcar la mía como finalizada" }));
        await waitFor(() => expect(finalizar).toHaveBeenCalledWith({ id_tarea: "t1", id_trabajador: "encargado" }));
    });

    it.each([
        ["sin el permiso de las suyas", () => { estado.propias = false; estado.asignados = [asignacion("encargado", "PENDIENTE")]; }],
        ["si la suya ya está finalizada", () => { estado.asignados = [asignacion("encargado", "FINALIZADA")]; }],
        ["si no es suya", () => { estado.asignados = [asignacion("ana", "PENDIENTE")]; }],
    ])("no aparece %s", async (_, preparar) => {
        preparar();
        await abrirComoGestor();
        await screen.findAllByText(/Asignada:/);
        expect(screen.queryByRole("button", { name: "Marcar la mía como finalizada" })).not.toBeInTheDocument();
    });
});

// TAR-MEJ-01: una tarea con el límite pasado se veía igual que las demás en la lista.
it("una pendiente con el límite pasado lleva «Vencida»; la de más adelante, la acabada o sin límite, no", async () => {
    useAuth.setState({ idUsuario: "u", idTrabajador: "encargado", role: "encargado" });
    estado.admin = [
        { ...tarea, ID_Tarea: "a", Titulo: "Pasada", Fecha_Limite: "2020-01-01" },
        { ...tarea, ID_Tarea: "b", Titulo: "Lejana", Fecha_Limite: "2999-12-31" },
        { ...tarea, ID_Tarea: "c", Titulo: "Sin límite", Fecha_Limite: null },
        { ...tarea, ID_Tarea: "d", Titulo: "Acabada", Fecha_Limite: "2020-01-01", Total_Finalizadas: 2 },
    ];
    render(<Tareas />);
    await screen.findByText("Pasada");
    expect(screen.getAllByText("Vencida")).toHaveLength(1);
    expect(screen.getByText("Pasada").closest("button")).toHaveTextContent("Vencida");
});

// RI-28-AUD: quien gestiona las tareas marca finalizada la asignación de otro desde «Estado por
// trabajador»; la fila finalizada por otro dice por quién.
describe("finalizar la asignación de otro", () => {
    const fila = (ID_Trabajador: string, Estado: string, Finalizada_Por_Nombre: string | null = null) => ({
        ID_Trabajador, Nombre: ID_Trabajador, Apellido: null, Puesto: null,
        Asignada_At: "2026-10-30 10:00:00", Estado,
        Finalizada_At: Estado === "FINALIZADA" ? "2026-10-30 12:00:00" : null,
        Finalizada_Por_Nombre,
    });
    const botonDeFila = () => screen.queryAllByRole("button", { name: "Marcar como finalizada" });

    it("sale sólo en las pendientes ajenas: ni en la propia ni en las finalizadas", async () => {
        estado.asignados = [fila("encargado", "PENDIENTE"), fila("ana", "PENDIENTE"), fila("pedro", "FINALIZADA")];
        await abrirComoGestor();
        await screen.findByText("Estado por trabajador");
        expect(botonDeFila()).toHaveLength(1);
        // La propia conserva su botón de siempre.
        expect(screen.getByRole("button", { name: "Marcar la mía como finalizada" })).toBeInTheDocument();

        fireEvent.click(botonDeFila()[0]);
        await waitFor(() => expect(finalizarOtra).toHaveBeenCalledWith({ id_tarea: "t1", id_trabajador: "ana" }));
        expect(finalizar).not.toHaveBeenCalled();
    });

    it("no sale si las ajenas están finalizadas y sólo queda pendiente la propia", async () => {
        estado.asignados = [fila("encargado", "PENDIENTE"), fila("pedro", "FINALIZADA")];
        await abrirComoGestor();
        await screen.findByText("Estado por trabajador");
        expect(botonDeFila()).toHaveLength(0);
    });

    it("sin el permiso de gestionar no hay estado por trabajador ni botón de fila", async () => {
        estado.gestiona = false;
        useAuth.setState({ idUsuario: "u", idTrabajador: "ana", role: "camarero" });
        estado.mias = [{ ...tarea, Estado: "PENDIENTE", Asignada_At: "2026-10-30 10:00:00" }];
        render(<Tareas />);
        fireEvent.click(await screen.findByText("Limpiar la barra"));
        // El único «Marcar como finalizada» es el de la suya, que va por el comando de las propias.
        fireEvent.click(await screen.findByRole("button", { name: "Marcar como finalizada" }));
        await waitFor(() => expect(finalizar).toHaveBeenCalledWith({ id_tarea: "t1", id_trabajador: "ana" }));
        expect(screen.queryByText("Estado por trabajador")).not.toBeInTheDocument();
        expect(leerAsignados).not.toHaveBeenCalled();
        expect(finalizarOtra).not.toHaveBeenCalled();
    });

    it("tras finalizarla relee los asignados: la fila pasa a finalizada «por» quien la marcó", async () => {
        estado.asignados = [fila("ana", "PENDIENTE")];
        await abrirComoGestor();
        await screen.findByText("Estado por trabajador");
        expect(leerAsignados).toHaveBeenCalledTimes(1);

        estado.asignados = [fila("ana", "FINALIZADA", "Encargado Pérez")];
        fireEvent.click(botonDeFila()[0]);

        expect(await screen.findByText("por Encargado Pérez")).toBeInTheDocument();
        expect(finalizarOtra).toHaveBeenCalledWith({ id_tarea: "t1", id_trabajador: "ana" });
        expect(leerAsignados).toHaveBeenCalledTimes(2);
        expect(leerAsignados).toHaveBeenLastCalledWith({ id_tarea: "t1" });
        expect(botonDeFila()).toHaveLength(0);
        expect(avisarDelFallo).not.toHaveBeenCalled();
    });

    it("«por X» sólo cuando la finalizó otro", async () => {
        estado.asignados = [fila("ana", "FINALIZADA", "Pedro Ruiz"), fila("luis", "FINALIZADA", null)];
        await abrirComoGestor();
        expect(await screen.findByText("por Pedro Ruiz")).toBeInTheDocument();
        expect(screen.getAllByText(/^por /)).toHaveLength(1);
    });

    it("si ya estaba finalizada (conflict) avisa de qué falló y relee igualmente", async () => {
        const conflicto = { code: "conflict", message: "Esa tarea ya está finalizada." };
        finalizarOtra.mockImplementation(async () => { throw conflicto; });
        estado.asignados = [fila("ana", "PENDIENTE")];
        await abrirComoGestor();
        await screen.findByText("Estado por trabajador");

        estado.asignados = [fila("ana", "FINALIZADA", "Otra Encargada")];
        fireEvent.click(botonDeFila()[0]);

        await waitFor(() =>
            expect(avisarDelFallo).toHaveBeenCalledWith("No se pudo marcar la tarea como finalizada", conflicto),
        );
        expect(await screen.findByText("por Otra Encargada")).toBeInTheDocument();
        expect(leerAsignados).toHaveBeenCalledTimes(2);
    });
});

// RI-28-AUD (revisión): lo que pasa cuando la escritura de finalizar falla o tarda, y que lo que
// termina tarde no cierre otro detalle.
describe("finalizar y guardar sin pisar la pantalla", () => {
    const fila = (ID_Trabajador: string, Estado: string) => ({
        ID_Trabajador, Nombre: ID_Trabajador, Apellido: null, Puesto: null,
        Asignada_At: "2026-10-30 10:00:00", Estado,
        Finalizada_At: Estado === "FINALIZADA" ? "2026-10-30 12:00:00" : null,
        Finalizada_Por_Nombre: null,
    });
    const conflicto = { code: "conflict", message: "Esa tarea ya está finalizada." };

    async function abrirLaMia() {
        estado.gestiona = false;
        useAuth.setState({ idUsuario: "u", idTrabajador: "ana", role: "camarero" });
        estado.mias = [{ ...tarea, Estado: "PENDIENTE", Asignada_At: "2026-10-30 10:00:00" }];
        render(<Tareas />);
        fireEvent.click(await screen.findByText("Limpiar la barra"));
        return screen.findByRole("button", { name: "Marcar como finalizada" });
    }

    it("la propia ya finalizada (conflict) lo dice con su título y cierra el detalle", async () => {
        finalizar.mockImplementation(async () => { throw conflicto; });
        fireEvent.click(await abrirLaMia());
        await waitFor(() =>
            expect(avisarDelFallo).toHaveBeenCalledWith("No se pudo marcar la tarea como finalizada", conflicto),
        );
        await waitFor(() =>
            expect(screen.queryByRole("button", { name: "Marcar como finalizada" })).not.toBeInTheDocument(),
        );
    });

    it("con otro fallo avisa con el mismo título y el detalle sigue abierto para reintentar", async () => {
        const caido = { code: "internal", message: "Error interno" };
        finalizar.mockImplementation(async () => { throw caido; });
        fireEvent.click(await abrirLaMia());
        await waitFor(() =>
            expect(avisarDelFallo).toHaveBeenCalledWith("No se pudo marcar la tarea como finalizada", caido),
        );
        expect(screen.getByRole("button", { name: "Marcar como finalizada" })).toBeEnabled();
    });

    it("la fila de otro sigue en «Finalizando…» hasta que llega la relectura", async () => {
        estado.asignados = [fila("ana", "PENDIENTE"), fila("luis", "PENDIENTE")];
        await abrirComoGestor();
        await screen.findByText("Estado por trabajador");

        let soltar!: () => void;
        leerAsignados.mockImplementationOnce(
            () => new Promise((r) => { soltar = () => r([fila("ana", "FINALIZADA"), fila("luis", "PENDIENTE")]); }),
        );
        fireEvent.click(screen.getAllByRole("button", { name: "Marcar como finalizada" })[0]);
        await waitFor(() => expect(leerAsignados).toHaveBeenCalledTimes(2));
        expect(finalizarOtra).toHaveBeenCalledTimes(1);

        // La escritura ya respondió, pero hasta la relectura la fila no se puede volver a pulsar.
        expect(screen.getByRole("button", { name: "Finalizando…" })).toBeDisabled();
        expect(screen.getByRole("button", { name: "Marcar como finalizada" })).toBeDisabled();

        soltar();
        await waitFor(() => expect(screen.queryByRole("button", { name: "Finalizando…" })).not.toBeInTheDocument());
        expect(screen.getByRole("button", { name: "Marcar como finalizada" })).toBeEnabled();
        expect(finalizarOtra).toHaveBeenCalledTimes(1);
    });

    it("guardar una tarea, cerrarla con la «X» y abrir otra: al terminar el guardado, la otra sigue abierta", async () => {
        useAuth.setState({ idUsuario: "u", idTrabajador: "encargado", role: "encargado" });
        estado.admin = [tarea, { ...tarea, ID_Tarea: "t2", Titulo: "Fregar el suelo" }];
        estado.asignados = [fila("ana", "PENDIENTE")];
        render(<Tareas />);
        fireEvent.click(await screen.findByText("Limpiar la barra"));
        await screen.findByDisplayValue("Limpiar la barra");

        let soltar!: (ok: boolean) => void;
        actualizar.mockImplementationOnce(() => new Promise<boolean>((r) => { soltar = r; }));
        fireEvent.click(await screen.findByRole("button", { name: "Guardar cambios" }));
        await waitFor(() => expect(actualizar).toHaveBeenCalledTimes(1));

        fireEvent.click(screen.getByRole("button", { name: "Cerrar" }));
        fireEvent.click(await screen.findByText("Fregar el suelo"));
        await screen.findByDisplayValue("Fregar el suelo");

        soltar(true);
        await waitFor(() => expect(screen.queryByText("Guardando…")).not.toBeInTheDocument());
        expect(screen.getByText(/Progreso:/)).toBeInTheDocument();
        expect(screen.getByDisplayValue("Fregar el suelo")).toBeInTheDocument();
    });
});
