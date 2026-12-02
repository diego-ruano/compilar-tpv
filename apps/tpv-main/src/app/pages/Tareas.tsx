// src/app/pages/Tareas.tsx
import React, { useEffect, useMemo, useRef, useState } from "react";
import { commands, esError } from "@tpv/client";
import type { TareaAsignadoRow, TrabajadorUI } from "@tpv/contracts";
import {
  useCreateTarea,
  useDeleteTarea,
  useFinalizarAsignacion,
  useMarcarTareaFinalizada,
  useMisTareas,
  usePapelera,
  useRestaurarTarea,
  useSetAsignacionesTarea,
  useTareasAdmin,
  useTrabajadores,
  useUpdateTarea,
  useVaciarPapelera,
} from "../../features/tareas/tareasQueries";
import { useAuth } from "../../shared/stores/useAuth";
import { usePermisos } from "../../shared/lib/usePermisos";
import { ListChecks, Plus, X, Trash2, RotateCcw } from "lucide-react";
import { avisarDelFallo, conAviso } from "../../shared/lib/conAviso";
import { diaDeFecha, hoyEnElNegocio } from "../../shared/lib/diaDelNegocio";
import { useBusinessSettings } from "../../shared/stores/useBusinessSettings";

type TareaUI = {
  ID_Tarea: string;
  Titulo: string;
  Descripcion: string | null;
  Fecha_Creacion?: string;
  Fecha_Limite: string | null;
  Asignada_At?: string;
  Estado?: "PENDIENTE" | "FINALIZADA";
  Finalizada_At?: string | null;
  Total_Asignados?: number;
  Total_Finalizadas?: number;
};

/** El título del aviso cuando falla marcar una tarea (la propia o la de otro) como finalizada. */
const NO_SE_PUDO_FINALIZAR = "No se pudo marcar la tarea como finalizada";

function fmtFechaHora(s?: string | null) {
  if (!s) return "";
  return s.replace("T", " ");
}

function isTodayLocalFromSqlDateTime(dt?: string | null) {
  if (!dt) return false;
  const d = dt.slice(0, 10);
  const today = new Date();
  const y = today.getFullYear();
  const m = String(today.getMonth() + 1).padStart(2, "0");
  const day = String(today.getDate()).padStart(2, "0");
  return d === `${y}-${m}-${day}`;
}

function Column({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="w-full min-w-0 rounded-2xl border border-border bg-surface p-3 shadow-sm sm:rounded-3xl sm:p-4 lg:p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="truncate text-base font-semibold sm:text-lg lg:text-xl">
          {title}
        </h3>
      </div>
      <div className="flex flex-col gap-2.5 sm:gap-3">{children}</div>
    </div>
  );
}

/** TAR-MEJ-01: la fecha límite ya pasó (`hoy` es el día del negocio, `YYYY-MM-DD`). */
function estaVencida(fechaLimite: string | null | undefined, hoy: string) {
  const dia = diaDeFecha(fechaLimite);
  return dia !== null && dia < hoy;
}

function Card({
  title,
  subtitle,
  done,
  vencida,
  onClick,
}: {
  title: string;
  subtitle?: string;
  done?: boolean;
  vencida?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full rounded-xl border border-border bg-surface p-3 text-left shadow-sm transition hover:shadow-md active:scale-[0.99] sm:rounded-2xl sm:p-3.5 lg:p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            {done ? (
              <span className="mt-1 inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-accent" />
            ) : (
              <span className="mt-1 inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-warning" />
            )}

            <p
              className={`min-w-0 truncate text-sm font-medium sm:text-[0.95rem] lg:text-base ${
                done ? "line-through text-fg-subtle" : ""
              }`}
              title={title}
            >
              {title}
            </p>

            {vencida ? (
              <span className="shrink-0 rounded-full bg-danger-soft px-2 py-0.5 text-xs font-semibold text-danger">
                Vencida
              </span>
            ) : null}
          </div>

          {subtitle ? (
            <p className="mt-1 line-clamp-2 text-xs text-fg-muted sm:text-sm">
              {subtitle}
            </p>
          ) : null}
        </div>
      </div>
    </button>
  );
}

function Modal({
  open,
  onClose,
  children,
  title,
  amplio = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  /** Formularios a dos columnas: más ancho para que quepan sin desplazarse. */
  amplio?: boolean;
}) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[999] overflow-y-auto bg-black/50">
      <div className="flex min-h-full items-start justify-center p-2 sm:p-4 md:items-center">
        <div
          className={`flex max-h-[calc(100dvh-1rem)] w-full flex-col overflow-hidden rounded-2xl border border-border bg-surface text-fg shadow-xl sm:max-h-[calc(100dvh-2rem)] sm:rounded-3xl ${amplio ? "max-w-5xl" : "max-w-3xl"}`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border p-3 sm:p-4 lg:p-5">
            <h2 className="break-words text-base font-semibold leading-tight text-fg sm:text-lg lg:text-xl">
              {title}
            </h2>

            <button
              aria-label="Cerrar"
              className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-xl border border-border text-fg-muted transition hover:bg-surface-2 hover:text-fg"
              onClick={onClose}
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4 lg:p-5">
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function Tareas() {
  const { idTrabajador: id_trabajador } = useAuth();
  const permisos = usePermisos();
  const isAdmin = permisos.puede("tareas.gestionar");
  const veLasPropias = permisos.puede("tareas.propias");

  // Lecturas cacheadas (TanStack Query). El admin necesita trabajadores + tareas de admin;
  // el no-admin sólo sus tareas. Cada query se habilita según el rol.
  const trabajadoresQuery = useTrabajadores(isAdmin);
  const tareasAdminQuery = useTareasAdmin(isAdmin);
  const misTareasQuery = useMisTareas(id_trabajador, !isAdmin);

  // Escrituras como mutaciones (invalidan la caché de "tareas" en onSuccess).
  const createTareaM = useCreateTarea();
  const updateTareaM = useUpdateTarea();
  const setAsignacionesM = useSetAsignacionesTarea();
  const deleteTareaM = useDeleteTarea();
  const marcarFinalizadaM = useMarcarTareaFinalizada();
  const finalizarAsignacionM = useFinalizarAsignacion();

  // Papelera (TAR-05). La lista solo se pide con la modal abierta: es una vista puntual, no algo
  // que deba viajar en cada carga de la pagina.
  const [modalPapelera, setModalPapelera] = useState(false);
  const papeleraQuery = usePapelera(isAdmin && modalPapelera);
  const restaurarTareaM = useRestaurarTarea();
  const vaciarPapeleraM = useVaciarPapelera();
  const [confirmVaciar, setConfirmVaciar] = useState(false);
  const papelera = (papeleraQuery.data ?? []) as TareaUI[];

  const trabajadores = useMemo<TrabajadorUI[]>(
    () => trabajadoresQuery.data ?? [],
    [trabajadoresQuery.data],
  );
  const tareasAdmin = useMemo<TareaUI[]>(
    () => (tareasAdminQuery.data ?? []) as TareaUI[],
    [tareasAdminQuery.data],
  );
  const misTareas = useMemo<TareaUI[]>(
    () => (misTareasQuery.data ?? []) as TareaUI[],
    [misTareasQuery.data],
  );

  // «Cargando…» sólo en la primera carga de la(s) query(s) activa(s): al releer tras una escritura
  // (cada una invalida la feature) la lista se queda donde estaba y se cambia cuando llega la nueva,
  // sin parpadear. Cada botón de escritura se deshabilita por su cuenta mientras está en curso.
  const loading = isAdmin
    ? trabajadoresQuery.isLoading || tareasAdminQuery.isLoading
    : misTareasQuery.isLoading;

  const [modalNueva, setModalNueva] = useState(false);
  const [modalDetalle, setModalDetalle] = useState(false);
  const [selected, setSelected] = useState<TareaUI | null>(null);

  const [confirmAccion, setConfirmAccion] = useState<
    | { tipo: "borrar_tarea"; tarea: TareaUI }
    | null
  >(null);
  const [confirmando, setConfirmando] = useState(false);

  const [titulo, setTitulo] = useState("");
  const [descripcion, setDescripcion] = useState("");
  const [fecha_limite, setFechaLimite] = useState<string>("");
  const [idsAsignados, setIdsAsignados] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const [adminEditTitulo, setAdminEditTitulo] = useState("");
  const [adminEditDescripcion, setAdminEditDescripcion] = useState("");
  const [adminEditFechaLimite, setAdminEditFechaLimite] =
    useState<string>("");
  const [adminEditIdsAsignados, setAdminEditIdsAsignados] = useState<string[]>(
    [],
  );
  const [adminDetalleAsignados, setAdminDetalleAsignados] = useState<TareaAsignadoRow[]>([]);
  const [adminSaving, setAdminSaving] = useState(false);
  const [adminDeleting, setAdminDeleting] = useState(false);

  const zonaDelNegocio = useBusinessSettings((st) => st.zona_horaria);
  const hoy = hoyEnElNegocio(zonaDelNegocio);

  const tareasPendientes = useMemo(() => {
    const src = isAdmin ? tareasAdmin : misTareas;
    if (isAdmin) {
      // TAR-INC-02: una tarea que se quedó sin nadie asignado (antes se podía) sale aquí, para
      // asignarla o borrarla; si no, no estaba en ninguna lista.
      return src.filter(
        (t) =>
          (t.Total_Asignados ?? 0) === 0 ||
          (t.Total_Asignados ?? 0) > (t.Total_Finalizadas ?? 0),
      );
    }
    return src.filter((t) => (t.Estado ?? "PENDIENTE") === "PENDIENTE");
  }, [isAdmin, tareasAdmin, misTareas]);

  const tareasFinalizadasHoy = useMemo(() => {
    const src = isAdmin ? tareasAdmin : misTareas;

    if (isAdmin) {
      return src.filter(
        (t) =>
          (t.Total_Asignados ?? 0) > 0 &&
          (t.Total_Finalizadas ?? 0) === (t.Total_Asignados ?? 0),
      );
    }

    return src.filter(
      (t) =>
        (t.Estado ?? "PENDIENTE") === "FINALIZADA" &&
        isTodayLocalFromSqlDateTime(t.Finalizada_At ?? null),
    );
  }, [isAdmin, tareasAdmin, misTareas]);

  const cerrarDetalle = () => {
    setModalDetalle(false);
    setSelected(null);
    setConfirmAccion(null);
  };

  // Cada vez que se abre el detalle cuenta como una apertura nueva. Lo que termina de escribir
  // después (guardar, borrar, finalizar) sólo cierra el detalle si sigue siendo el mismo: con la
  // lista ya visible mientras se escribe, se puede cerrar con la «X» y abrir otra tarea, y cerrarlo
  // a ciegas tiraba lo que se estaba editando en ésa.
  const apertura = useRef(0);
  const cerrarSiSigueAbierto = (laMisma: number) => {
    if (apertura.current === laMisma) cerrarDetalle();
  };

  // INC-20261030-010: el detalle se pinta distinto para quien gestiona y para quien sólo ve las
  // suyas. Al quitar el permiso con el modal abierto, la tarea que se había abierto desde la lista
  // de gestión pasaba a la vista propia con «Marcar como finalizada», aunque no fuera suya. Abierta
  // con un permiso, el modal se cierra si el permiso cambia.
  const [detalleComoGestor, setDetalleComoGestor] = useState<boolean | null>(null);
  useEffect(() => {
    if (modalDetalle && detalleComoGestor !== null && detalleComoGestor !== isAdmin) cerrarDetalle();
  }, [isAdmin, modalDetalle, detalleComoGestor]);

  // Re-sincroniza la tarea seleccionada (modal de detalle) cuando la lista cacheada cambia
  // tras una invalidación/refetch, para que progreso/estado mostrados queden frescos. Si la lista
  // ya ha llegado y la tarea no está (la borraron, o ya no es tuya), el modal se cierra.
  useEffect(() => {
    if (!selected) return;
    if (!(isAdmin ? tareasAdminQuery.isSuccess : misTareasQuery.isSuccess)) return;
    const src = isAdmin ? tareasAdmin : misTareas;
    const fresh = src.find((t) => t.ID_Tarea === selected.ID_Tarea);
    if (!fresh) {
      cerrarDetalle();
      return;
    }
    if (fresh !== selected) {
      setSelected({ ...selected, ...fresh });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tareasAdmin, misTareas]);

  const toggleAsignado = (id: string) => {
    setIdsAsignados((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const crearTarea = async () => {
    if (!titulo.trim()) return;
    if (!idsAsignados.length) return;

    setSaving(true);
    try {
      const ok = await createTareaM.mutateAsync({
        titulo: titulo.trim(),
        descripcion: descripcion.trim() || null,
        fecha_limite: fecha_limite?.trim() || null,
        ids_trabajadores: idsAsignados,
      });

      if (ok) {
        setTitulo("");
        setDescripcion("");
        setFechaLimite("");
        setIdsAsignados([]);
        setModalNueva(false);
        // La invalidación en onSuccess recachea la lista sola.
      }
    } finally {
      setSaving(false);
    }
  };

  const finalizar = async () => {
    if (!selected) return;
    if (!id_trabajador) return;
    const laMisma = apertura.current;

    try {
      await marcarFinalizadaM.mutateAsync({
        id_tarea: selected.ID_Tarea,
        id_trabajador,
      });
    } catch (e) {
      // RI-28-AUD: ya estaba finalizada (otro la acabó, o un segundo toque). Se dice, pero lo que
      // se quería ya está hecho: el detalle se cierra igual, y la invalidación (también en el
      // error) trae la lista de verdad. Lo demás lo avisa el botón (`conAviso`).
      if (!esError(e, "conflict")) throw e;
      avisarDelFallo(NO_SE_PUDO_FINALIZAR, e);
    }

    cerrarSiSigueAbierto(laMisma);
  };

  // La tarea del detalle abierto: una lectura que llega tarde (de otra tarea, o con el modal ya
  // cerrado) no pisa lo que se está mirando.
  const tareaAbierta = useRef<string | null>(null);
  useEffect(() => {
    tareaAbierta.current = modalDetalle ? (selected?.ID_Tarea ?? null) : null;
  }, [modalDetalle, selected]);

  /** Vuelve a pedir el «Estado por trabajador» de la tarea; si falla, lo dice y deja lo que había. */
  const releerAsignados = async (idTarea: string) => {
    try {
      const asigs = await commands.tareasGetTareaAsignados({ id_tarea: idTarea });
      if (tareaAbierta.current === idTarea) setAdminDetalleAsignados(asigs);
    } catch (e) {
      avisarDelFallo("No se pudo volver a leer el estado de la tarea", e);
    }
  };

  // RI-28-AUD: quien gestiona marca finalizada la asignación de otro. El comando recibe el
  // destinatario; quien la finaliza lo pone el backend desde la sesión. Se relee el estado por
  // trabajador haya ido bien o no: si otro la acabó antes (conflict, «Esa tarea ya está
  // finalizada.»), la fila tiene que enseñarlo. La lista, el progreso y los contadores los refresca
  // la invalidación de la mutación, que también la hace cuando falla. La fila sigue en
  // «Finalizando…» hasta que llega la relectura: antes, el botón se rehabilitaba en cuanto
  // respondía la escritura, y un segundo toque daba un conflict de algo que había salido bien.
  const [finalizandoDe, setFinalizandoDe] = useState<string | null>(null);
  const finalizarAsignacionDe = async (idDestino: string) => {
    if (!selected) return;
    const idTarea = selected.ID_Tarea;
    setFinalizandoDe(idDestino);
    try {
      await finalizarAsignacionM.mutateAsync({ id_tarea: idTarea, id_trabajador: idDestino });
    } finally {
      await releerAsignados(idTarea);
      setFinalizandoDe(null);
    }
  };

  const openDetalle = async (t: TareaUI) => {
    apertura.current += 1;
    setConfirmAccion(null);
    setSelected(t);
    setDetalleComoGestor(isAdmin);
    setModalDetalle(true);
    // Lo de la tarea abierta antes no vale para ésta mientras llega lo suyo.
    setAdminDetalleAsignados([]);

    if (!isAdmin) return;

    try {
      // `getTareaById` y `getTareaAsignados` son lecturas puntuales para el formulario de
      // detalle (no cacheadas): se dejan como llamada directa. La lista de trabajadores ya
      // está cacheada, así que sólo refrescamos esa query.
      const [tarea, , asigs] = await Promise.all([
        commands.tareasGetTareaById({ id_tarea: t.ID_Tarea }),
        trabajadoresQuery.refetch(),
        commands.tareasGetTareaAsignados({ id_tarea: t.ID_Tarea }),
      ]);

      setAdminDetalleAsignados(asigs);

      const finalTitulo = (tarea as any)?.Titulo ?? t.Titulo ?? "";
      const finalDesc = (tarea as any)?.Descripcion ?? t.Descripcion ?? "";
      const finalLimite = (tarea as any)?.Fecha_Limite ?? t.Fecha_Limite ?? "";

      setAdminEditTitulo(finalTitulo);
      setAdminEditDescripcion(finalDesc || "");
      setAdminEditFechaLimite(finalLimite || "");

      const ids = (asigs ?? [])
        .map((a: any) => String(a.ID_Trabajador ?? "").trim())
        .filter((s: string) => s.length > 0);

      setAdminEditIdsAsignados(ids);
    } catch {
      setAdminEditTitulo(t.Titulo ?? "");
      setAdminEditDescripcion(t.Descripcion ?? "");
      setAdminEditFechaLimite(t.Fecha_Limite ?? "");
      setAdminEditIdsAsignados([]);
      setAdminDetalleAsignados([]);
    }
  };

  const toggleAsignadoAdmin = (idTrab: string) => {
    setAdminEditIdsAsignados((prev) =>
      prev.includes(idTrab) ? prev.filter((x) => x !== idTrab) : [...prev, idTrab],
    );
  };

  const guardarCambiosAdmin = async () => {
    if (!selected) return;
    if (!adminEditTitulo.trim()) return;
    if (!adminEditIdsAsignados.length) return;

    const laMisma = apertura.current;
    setAdminSaving(true);
    try {
      await updateTareaM.mutateAsync({
        id_tarea: selected.ID_Tarea,
        titulo: adminEditTitulo.trim(),
        descripcion: adminEditDescripcion.trim() || null,
        fecha_limite: adminEditFechaLimite?.trim() || null,
      });

      await setAsignacionesM.mutateAsync({
        id_tarea: selected.ID_Tarea,
        ids_trabajadores: adminEditIdsAsignados,
      });

      cerrarSiSigueAbierto(laMisma);
      // La invalidación en onSuccess recachea la lista sola.
    } finally {
      setAdminSaving(false);
    }
  };

  const borrarTareaAdmin = () => {
    if (!selected) return;
    setConfirmAccion({ tipo: "borrar_tarea", tarea: selected });
  };

  const confirmarBorrarTareaAdmin = async () => {
    if (!confirmAccion || confirmAccion.tipo !== "borrar_tarea") return;

    const laMisma = apertura.current;
    setConfirmando(true);
    setAdminDeleting(true);
    try {
      await deleteTareaM.mutateAsync(confirmAccion.tarea.ID_Tarea);

      cerrarSiSigueAbierto(laMisma);
      // La invalidación en onSuccess recachea la lista sola.
    } finally {
      setAdminDeleting(false);
      setConfirmando(false);
    }
  };

  // TAR-INC-03: quien gestiona ve el detalle de gestión, que no tenía cómo acabar su propia
  // asignación. Si además tiene el permiso de las suyas y la suya está pendiente, puede acabarla
  // desde ahí (el comando toma al trabajador de la sesión).
  const miAsignacionPendiente =
    isAdmin &&
    veLasPropias &&
    !!id_trabajador &&
    adminDetalleAsignados.some(
      (a) => a.ID_Trabajador === id_trabajador && a.Estado === "PENDIENTE",
    );

  const modalTitle = isAdmin
    ? adminEditTitulo?.trim() || selected?.Titulo || "Detalle de tarea"
    : (selected?.Titulo ?? "Detalle de tarea");

  return (
    <div className="flex min-h-full w-full flex-col gap-4 bg-bg p-3 pt-3 sm:p-6 sm:pt-4 lg:p-10 lg:pt-5">
      <div className="flex w-full items-center justify-between gap-3 rounded-2xl border border-border bg-surface p-4 shadow-sm">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid size-11 shrink-0 place-items-center rounded-2xl bg-accent-soft text-accent">
            <ListChecks className="size-6" aria-hidden />
          </div>
          <div className="min-w-0">
            <h2 className="text-xl font-bold text-fg sm:text-2xl">Tareas</h2>
            <p className="text-sm text-fg-muted">
              {isAdmin ? "Crea y asigna tareas al equipo." : "Tus tareas asignadas."}
            </p>
          </div>
        </div>

        {isAdmin ? (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setModalPapelera(true)}
              title="Papelera"
              aria-label="Papelera"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-border px-3 py-2 text-sm font-semibold text-fg-muted transition hover:bg-surface-2 hover:text-fg active:scale-[0.98]"
            >
              <Trash2 className="size-4" aria-hidden />
              <span className="hidden sm:inline">Papelera</span>
            </button>

            <button
              type="button"
              onClick={() => setModalNueva(true)}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-xl bg-accent px-3 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-accent-hover active:scale-[0.98]"
            >
              <Plus className="size-4" aria-hidden />
              <span className="hidden xs:inline">Crear tarea</span>
            </button>
          </div>
        ) : null}
      </div>

      {loading ? (
        <div className="px-1 text-sm text-fg-muted sm:text-base">Cargando…</div>
      ) : (
        <div className="grid w-full grid-cols-1 gap-3 pb-2 sm:gap-4 lg:grid-cols-2 lg:gap-5">
          <div className="order-1 min-w-0 lg:order-2">
            <Column title={isAdmin ? "Completadas" : "Completadas hoy"}>
              {tareasFinalizadasHoy.length ? (
                tareasFinalizadasHoy.map((t) => {
                  const done = true;
                  const subtitle = isAdmin
                    ? `${t.Total_Finalizadas ?? 0}/${t.Total_Asignados ?? 0} finalizadas`
                    : (t.Descripcion ?? "");
                  return (
                    <Card
                      key={t.ID_Tarea}
                      title={t.Titulo}
                      subtitle={subtitle}
                      done={done}
                      onClick={conAviso(() => openDetalle(t))}
                    />
                  );
                })
              ) : (
                <p className="text-sm text-fg-subtle sm:text-base">
                  {isAdmin ? "Aún no hay tareas completadas." : "Hoy no has completado tareas."}
                </p>
              )}
            </Column>
          </div>

          <div className="order-2 min-w-0 lg:order-1">
            <Column title="Pendientes">
              {tareasPendientes.length ? (
                tareasPendientes.map((t) => {
                  const subtitle = !isAdmin
                    ? (t.Descripcion ?? "")
                    : (t.Total_Asignados ?? 0) === 0
                      ? "Sin asignar"
                      : `${t.Total_Finalizadas ?? 0}/${t.Total_Asignados ?? 0} finalizadas`;

                  const done =
                    !isAdmin && (t.Estado ?? "PENDIENTE") === "FINALIZADA";

                  return (
                    <Card
                      key={t.ID_Tarea}
                      title={t.Titulo}
                      subtitle={subtitle}
                      done={done}
                      vencida={!done && estaVencida(t.Fecha_Limite, hoy)}
                      onClick={conAviso(() => openDetalle(t))}
                    />
                  );
                })
              ) : (
                <p className="text-sm text-fg-subtle sm:text-base">No hay tareas pendientes.</p>
              )}
            </Column>
          </div>
        </div>
      )}

      <Modal open={modalNueva} onClose={() => setModalNueva(false)} title="Crear tarea" amplio>
        <div className="flex flex-col gap-3 sm:gap-4">
          <div className="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
              <div>
                <p className="mb-1 text-sm text-fg-muted">Nombre</p>
                <input
                  value={titulo}
                  onChange={(e) => setTitulo(e.target.value)}
                  className="w-full rounded-xl border border-border px-3 py-2.5 text-sm sm:rounded-2xl sm:text-base"
                  placeholder="Ej: Limpiar terraza"
                />
              </div>

              <div>
                <p className="mb-1 text-sm text-fg-muted">Descripción</p>
                <textarea
                  value={descripcion}
                  onChange={(e) => setDescripcion(e.target.value)}
                  className="min-h-[96px] w-full rounded-xl border border-border px-3 py-2.5 text-sm sm:min-h-[110px] sm:rounded-2xl sm:text-base"
                  placeholder="Detalles de la tarea…"
                />
              </div>

              <div>
                <p className="mb-1 text-sm text-fg-muted">Fecha límite</p>
                <input
                  type="date"
                  value={fecha_limite}
                  onChange={(e) => setFechaLimite(e.target.value)}
                  className="w-full rounded-xl border border-border px-3 py-2.5 text-sm sm:w-auto sm:rounded-2xl sm:text-base"
                />
              </div>
            </div>

            <div className="min-w-0">
              <div>
                <p className="mb-2 text-sm text-fg-muted">Asignar a</p>

                <div className="flex max-h-[240px] flex-col gap-2 overflow-auto rounded-xl border border-border p-2 sm:rounded-2xl sm:p-3">
                  {trabajadores.map((tr) => {
                    const checked = idsAsignados.includes(tr.ID_Trabajador);
                    return (
                      <label
                        key={tr.ID_Trabajador}
                        className="flex cursor-pointer flex-col gap-1 rounded-lg p-2 hover:bg-surface-2 sm:flex-row sm:items-center sm:gap-2"
                      >
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleAsignado(tr.ID_Trabajador)}
                          />
                          <span className="font-medium">
                            {tr.Nombre} {tr.Apellido ?? ""}
                          </span>
                        </div>
                        <span className="pl-6 text-sm text-fg-subtle sm:pl-0">
                          {tr.Puesto ?? tr.Email}
                        </span>
                      </label>
                    );
                  })}

                  {!trabajadores.length ? (
                    <p className="text-sm text-fg-subtle">No hay trabajadores en la BD.</p>
                  ) : null}
                </div>
              </div>
            </div>
          </div>

          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:justify-end">
            <button
              onClick={() => setModalNueva(false)}
              className="w-full rounded-xl bg-surface-2 px-4 py-2.5 hover:bg-surface-3 sm:w-auto sm:rounded-2xl"
              disabled={saving}
            >
              Cancelar
            </button>
            <button
              onClick={conAviso(crearTarea)}
              className="w-full rounded-xl bg-accent px-4 py-2.5 text-white hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
              disabled={saving || !titulo.trim() || !idsAsignados.length}
            >
              {saving ? "Guardando…" : "Crear"}
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={modalDetalle}
        onClose={() => {
          setModalDetalle(false);
          setSelected(null);
          setConfirmAccion(null);
        }}
        title={modalTitle}
        // Quien no administra sólo ve la descripción y un botón: le basta el ancho normal.
        amplio={isAdmin}
      >
        {!selected ? null : (
          <div className="flex flex-col gap-3 sm:gap-4">
            {!isAdmin ? (
              <>
                {selected.Descripcion ? (
                  <div>
                    <p className="mb-1 text-sm text-fg-muted">Descripción</p>
                    <p className="text-sm sm:text-base">{selected.Descripcion}</p>
                  </div>
                ) : (
                  <p className="text-sm text-fg-subtle">Sin descripción.</p>
                )}

                <div className="flex flex-col gap-1 text-sm">
                  <p className="text-fg-muted">
                    <b>Asignada:</b> {fmtFechaHora(selected.Asignada_At ?? "")}
                  </p>
                  <p className="text-fg-muted">
                    <b>Fecha límite:</b> {selected.Fecha_Limite ?? "—"}
                  </p>

                  {selected.Estado === "FINALIZADA" ? (
                    <p className="text-fg-muted">
                      <b>Finalizada:</b> {fmtFechaHora(selected.Finalizada_At ?? "")}
                    </p>
                  ) : null}
                </div>

                <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:justify-end">
                  {selected.Estado === "FINALIZADA" ? (
                    <button
                      className="w-full cursor-default rounded-xl bg-accent px-4 py-2.5 text-white opacity-90 sm:w-auto sm:rounded-2xl"
                      disabled
                    >
                      ✅ Finalizada
                    </button>
                  ) : (
                    <button
                      onClick={conAviso(finalizar, NO_SE_PUDO_FINALIZAR)}
                      className="w-full rounded-xl bg-accent px-4 py-2.5 text-white hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
                      // Antes la lista entera se tapaba con «Cargando…» mientras se escribía; ahora
                      // sólo este botón, para no mandarla dos veces (la segunda sería un conflict).
                      disabled={!id_trabajador || marcarFinalizadaM.isPending}
                    >
                      Marcar como finalizada
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-col gap-3 sm:gap-4">
                  <div className="grid grid-cols-1 gap-3 sm:gap-4 lg:grid-cols-2">
                    <div className="flex min-w-0 flex-col gap-3 sm:gap-4">
                      <div>
                        <p className="mb-1 text-sm text-fg-muted">Nombre</p>
                        <input
                          value={adminEditTitulo}
                          onChange={(e) => setAdminEditTitulo(e.target.value)}
                          className="w-full rounded-xl border border-border px-3 py-2.5 text-sm sm:rounded-2xl sm:text-base"
                        />
                      </div>

                      <div>
                        <p className="mb-1 text-sm text-fg-muted">Descripción</p>
                        <textarea
                          value={adminEditDescripcion}
                          onChange={(e) => setAdminEditDescripcion(e.target.value)}
                          className="min-h-[96px] w-full rounded-xl border border-border px-3 py-2.5 text-sm sm:min-h-[110px] sm:rounded-2xl sm:text-base"
                        />
                      </div>

                      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between lg:gap-4">
                        <div className="flex-1">
                          <p className="mb-1 text-sm text-fg-muted">Fecha límite</p>
                          <input
                            type="date"
                            value={adminEditFechaLimite ?? ""}
                            onChange={(e) => setAdminEditFechaLimite(e.target.value)}
                            className="w-full rounded-xl border border-border px-3 py-2.5 text-sm sm:w-auto sm:rounded-2xl sm:text-base"
                          />
                        </div>

                        <div className="text-sm text-fg-muted lg:text-right">
                          <p>
                            <b>Creada:</b>{" "}
                            {selected.Fecha_Creacion ? fmtFechaHora(selected.Fecha_Creacion) : "—"}
                          </p>
                          <p>
                            <b>Progreso:</b> {selected.Total_Finalizadas ?? 0}/{selected.Total_Asignados ?? 0}
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div>
                        <p className="mb-2 text-sm text-fg-muted">
                          Asignación (asignados / no asignados)
                        </p>

                        <div className="flex max-h-[220px] flex-col gap-2 overflow-y-auto rounded-xl border border-border p-2 sm:rounded-2xl sm:p-3">
                          {trabajadores.map((tr) => {
                            const checked = adminEditIdsAsignados.includes(tr.ID_Trabajador);
                            return (
                              <label
                                key={tr.ID_Trabajador}
                                className="flex cursor-pointer flex-col gap-2 rounded-lg p-2 hover:bg-surface-2 sm:flex-row sm:items-center sm:gap-2"
                              >
                                <div className="flex items-center gap-2">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => toggleAsignadoAdmin(tr.ID_Trabajador)}
                                  />
                                  <span className="font-medium">
                                    {tr.Nombre} {tr.Apellido ?? ""}
                                  </span>
                                </div>

                                <span className="pl-6 text-sm text-fg-subtle sm:pl-0">
                                  {tr.Puesto ?? tr.Email}
                                </span>

                                <span className="text-xs rounded-full bg-surface-2 px-2 py-1 sm:ml-auto">
                                  {checked ? "Asignado" : "No asignado"}
                                </span>
                              </label>
                            );
                          })}

                          {!trabajadores.length ? (
                            <p className="text-sm text-fg-subtle">No hay trabajadores.</p>
                          ) : null}
                        </div>

                        <p className="mt-2 text-sm text-fg-subtle">
                          {adminEditIdsAsignados.length
                            ? `Asignados: ${adminEditIdsAsignados.length}`
                            : "Asigna la tarea a alguien."}
                        </p>

                        {adminDetalleAsignados.length ? (
                          <div className="mt-3 rounded-xl border border-border p-3 sm:rounded-2xl sm:p-4">
                            <p className="mb-2 text-sm font-semibold sm:text-base">Estado por trabajador</p>

                            <div className="flex flex-col gap-2.5">
                              {adminDetalleAsignados.map((a) => (
                                <div
                                  key={a.ID_Trabajador}
                                  className="flex flex-col gap-2 rounded-xl bg-surface-2 p-2.5 sm:bg-transparent sm:p-0 lg:flex-row lg:items-center lg:justify-between lg:gap-3 text-sm"
                                >
                                  <div className="min-w-0">
                                    <p className="truncate font-medium">
                                      {a.Nombre} {a.Apellido ?? ""}
                                    </p>
                                    <p className="text-fg-subtle">
                                      Asignada: {fmtFechaHora(a.Asignada_At)}
                                    </p>
                                  </div>

                                  <div className="lg:text-right">
                                    <p
                                      className={`inline-flex rounded-full px-2 py-1 text-xs ${
                                        a.Estado === "FINALIZADA"
                                          ? "bg-accent text-white"
                                          : "bg-warning text-white"
                                      }`}
                                    >
                                      {a.Estado}
                                    </p>
                                    {a.Finalizada_At ? (
                                      <p className="mt-1 text-fg-subtle">
                                        Fin: {fmtFechaHora(a.Finalizada_At)}
                                      </p>
                                    ) : null}
                                    {/* RI-28-AUD: sólo viene cuando no la finalizó el propio asignado. */}
                                    {a.Estado === "FINALIZADA" && a.Finalizada_Por_Nombre ? (
                                      <p className="text-fg-subtle">
                                        por {a.Finalizada_Por_Nombre}
                                      </p>
                                    ) : null}
                                    {/* RI-28-AUD: la de otro, pendiente; la propia va por «Marcar la mía». */}
                                    {a.Estado === "PENDIENTE" && a.ID_Trabajador !== id_trabajador ? (
                                      <button
                                        type="button"
                                        onClick={conAviso(
                                          () => finalizarAsignacionDe(a.ID_Trabajador),
                                          NO_SE_PUDO_FINALIZAR,
                                        )}
                                        className="mt-1 rounded-lg border border-accent px-2.5 py-1 text-xs font-semibold text-accent hover:bg-accent-soft disabled:opacity-60"
                                        disabled={adminSaving || adminDeleting || finalizandoDe !== null}
                                      >
                                        {finalizandoDe === a.ID_Trabajador
                                          ? "Finalizando…"
                                          : "Marcar como finalizada"}
                                      </button>
                                    ) : null}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-col gap-2 sm:gap-3 lg:flex-row lg:items-center lg:justify-between">
                    <button
                      onClick={borrarTareaAdmin}
                      className="inline-flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-danger px-4 py-2.5 text-white shadow-sm transition hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
                      disabled={adminSaving || adminDeleting}
                    >
                      <Trash2 className="size-4" aria-hidden />
                      {adminDeleting ? "Borrando…" : "Borrar"}
                    </button>

                    <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
                      <button
                        onClick={() => {
                          setModalDetalle(false);
                          setSelected(null);
                          setConfirmAccion(null);
                        }}
                        className="w-full rounded-xl bg-surface-2 px-4 py-2.5 hover:bg-surface-3 sm:w-auto sm:rounded-2xl"
                        disabled={adminSaving || adminDeleting}
                      >
                        Cancelar
                      </button>
                      {miAsignacionPendiente ? (
                        <button
                          onClick={conAviso(finalizar, NO_SE_PUDO_FINALIZAR)}
                          className="w-full rounded-xl border border-accent px-4 py-2.5 font-semibold text-accent hover:bg-accent-soft disabled:opacity-60 sm:w-auto sm:rounded-2xl"
                          disabled={adminSaving || adminDeleting || marcarFinalizadaM.isPending}
                        >
                          Marcar la mía como finalizada
                        </button>
                      ) : null}
                      <button
                        onClick={conAviso(guardarCambiosAdmin)}
                        className="w-full rounded-xl bg-accent px-4 py-2.5 text-white hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
                        disabled={
                          adminSaving ||
                          adminDeleting ||
                          !adminEditTitulo.trim() ||
                          !adminEditIdsAsignados.length
                        }
                      >
                        {adminSaving ? "Guardando…" : "Guardar cambios"}
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={!!confirmAccion}
        onClose={() => {
          if (confirmando) return;
          setConfirmAccion(null);
        }}
        title="Borrar tarea"
      >
        <div className="text-sm text-fg-muted sm:text-base">
          <p>
            ¿Seguro que quieres borrar la tarea{" "}
            <span className="font-semibold text-fg">
              "{confirmAccion?.tarea?.Titulo ?? ""}"
            </span>
            ?
          </p>
          <p className="mt-2 text-sm text-fg-muted">
            Se moverá a la papelera: desaparece de la lista de todos, pero podrás
            restaurarla desde ahí mientras no la vacíes.
          </p>
        </div>

        <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            onClick={() => setConfirmAccion(null)}
            className="w-full rounded-xl bg-surface-2 px-4 py-2.5 hover:bg-surface-3 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
            disabled={confirmando}
          >
            Cancelar
          </button>
          <button
            onClick={conAviso(confirmarBorrarTareaAdmin)}
            className="w-full rounded-xl bg-danger px-4 py-2.5 text-white hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
            disabled={confirmando}
          >
            {confirmando ? "Borrando…" : "Confirmar"}
          </button>
        </div>
      </Modal>

      <Modal
        open={modalPapelera}
        onClose={() => {
          if (vaciarPapeleraM.isPending) return;
          setModalPapelera(false);
        }}
        title="Papelera"
      >
        {papeleraQuery.isLoading ? (
          <p className="text-sm text-fg-muted sm:text-base">Cargando…</p>
        ) : papelera.length === 0 ? (
          <p className="text-sm text-fg-subtle sm:text-base">
            La papelera está vacía.
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {papelera.map((t) => (
              <div
                key={t.ID_Tarea}
                className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2 p-3 sm:rounded-2xl"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-fg sm:text-base">
                    {t.Titulo}
                  </p>
                  {t.Descripcion ? (
                    <p className="line-clamp-2 text-xs text-fg-muted sm:text-sm">
                      {t.Descripcion}
                    </p>
                  ) : null}
                  <p className="mt-0.5 text-xs text-fg-subtle">
                    {t.Total_Finalizadas ?? 0}/{t.Total_Asignados ?? 0} finalizadas
                    {t.Fecha_Limite ? " \u00b7 límite " + t.Fecha_Limite : ""}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => restaurarTareaM.mutate(t.ID_Tarea)}
                  disabled={restaurarTareaM.isPending || vaciarPapeleraM.isPending}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-border px-3 py-2 text-sm font-semibold text-fg transition hover:bg-surface-3 disabled:opacity-60"
                >
                  <RotateCcw className="size-4" aria-hidden />
                  Restaurar
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            onClick={() => setModalPapelera(false)}
            disabled={vaciarPapeleraM.isPending}
            className="w-full rounded-xl bg-surface-2 px-4 py-2.5 hover:bg-surface-3 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
          >
            Cerrar
          </button>
          <button
            onClick={() => setConfirmVaciar(true)}
            disabled={papelera.length === 0 || vaciarPapeleraM.isPending}
            className="w-full rounded-xl bg-danger px-4 py-2.5 text-white hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
          >
            Vaciar papelera
          </button>
        </div>
      </Modal>

      <Modal
        open={confirmVaciar}
        onClose={() => {
          if (vaciarPapeleraM.isPending) return;
          setConfirmVaciar(false);
        }}
        title="Vaciar papelera"
      >
        <div className="text-sm text-fg-muted sm:text-base">
          <p>
            ¿Seguro que quieres vaciar la papelera
            {papelera.length
              ? " (" + papelera.length + " tarea" + (papelera.length === 1 ? "" : "s") + ")"
              : ""}
            ?
          </p>
          <p className="mt-2 text-sm text-fg-muted">
            Esto sí borra de verdad: las tareas y sus asignaciones se pierden para
            todos y no se pueden recuperar.
          </p>
        </div>

        <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <button
            onClick={() => setConfirmVaciar(false)}
            disabled={vaciarPapeleraM.isPending}
            className="w-full rounded-xl bg-surface-2 px-4 py-2.5 hover:bg-surface-3 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
          >
            Cancelar
          </button>
          <button
            onClick={conAviso(async () => {
              await vaciarPapeleraM.mutateAsync();
              setConfirmVaciar(false);
            })}
            disabled={vaciarPapeleraM.isPending}
            className="w-full rounded-xl bg-danger px-4 py-2.5 text-white hover:opacity-90 disabled:opacity-60 sm:w-auto sm:rounded-2xl"
          >
            {vaciarPapeleraM.isPending ? "Vaciando…" : "Vaciar"}
          </button>
        </div>
      </Modal>
    </div>
  );
}
