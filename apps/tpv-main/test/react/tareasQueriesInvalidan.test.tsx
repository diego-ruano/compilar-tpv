/** @vitest-environment jsdom */
// RI-28-AUD (revisión): finalizar una tarea que otro ya finalizó (`conflict`) o que ya no está
// asignada (`not_found`) dice que lo que hay en caché está viejo. Los dos hooks invalidan la feature
// también cuando la escritura falla; antes sólo en `onSuccess`, y la lista, el progreso y el detalle
// se quedaban con la tarea pendiente.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";

const { marcar, finalizarOtra } = vi.hoisted(() => ({
    marcar: vi.fn(async (_: unknown): Promise<boolean> => true),
    finalizarOtra: vi.fn(async (_: unknown): Promise<boolean> => true),
}));
vi.mock("@tpv/client", () => ({
    commands: { tareasMarcarTareaFinalizada: marcar, tareasFinalizarAsignacion: finalizarOtra },
}));

import { useFinalizarAsignacion, useMarcarTareaFinalizada } from "../../src/features/tareas/tareasQueries";

const casos = [
    ["useMarcarTareaFinalizada", useMarcarTareaFinalizada, marcar],
    ["useFinalizarAsignacion", useFinalizarAsignacion, finalizarOtra],
] as const;

for (const [nombre, hook, comando] of casos) {
    it.each([
        ["conflict", "Esa tarea ya está finalizada."],
        ["not_found", "Esa tarea ya no está asignada a ti. Actualiza la lista."],
    ])(`${nombre} invalida las tareas también cuando falla con %s`, async (code, message) => {
        const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
        const invalidar = vi.spyOn(qc, "invalidateQueries");
        const envoltorio = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        );
        comando.mockImplementationOnce(async () => { throw { code, message }; });

        const { result } = renderHook(() => hook(), { wrapper: envoltorio });
        await expect(result.current.mutateAsync({ id_tarea: "t1", id_trabajador: "ana" })).rejects.toEqual({ code, message });

        expect(invalidar).toHaveBeenCalledWith({ queryKey: ["tareas"] });
    });

    it(`${nombre} invalida las tareas cuando va bien`, async () => {
        const qc = new QueryClient();
        const invalidar = vi.spyOn(qc, "invalidateQueries");
        const envoltorio = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={qc}>{children}</QueryClientProvider>
        );
        const { result } = renderHook(() => hook(), { wrapper: envoltorio });
        await result.current.mutateAsync({ id_tarea: "t1", id_trabajador: "ana" });
        expect(invalidar).toHaveBeenCalledWith({ queryKey: ["tareas"] });
    });
}
