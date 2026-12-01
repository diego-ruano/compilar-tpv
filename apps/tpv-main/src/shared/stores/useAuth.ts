import { commands } from "@tpv/client";
//shared/stores/useAuth.ts
//
// La sesión del frontend. SEC-01: **ya no es la única que existe**. El backend guarda la suya
// (`AppState::sesion`, puesta por `login_user`), que es la que comprueban los comandos gateados.
// Ésta sigue mandando en lo que la UI ENSEÑA; aquélla, en lo que la UI puede HACER.
//
// De ahí que `logout` avise a las dos: si sólo se limpiara ésta, la pantalla volvería al login
// con una sesión de administrador viva detrás.

import { create } from "zustand";
import { olvidarUsuariosDelLogin } from "../../features/login/usuariosDelLogin";
import { queryClient } from "../lib/queryClient";


export type AuthState = {
    // Estado de sesión
    role: string; // "" = no logueado
    idUsuario: string | null;
    nombre: string | null;
    idTrabajador: string | null;
    requiresSetup: boolean;
    email: string | null;
    /**
     * Por qué se cerró la sesión sin que nadie lo pidiera, para que el login lo diga (p. ej. el
     * usuario ya no está activo). `null` si no hay nada que decir. Lo borra el siguiente login.
     */
    motivoCierre: string | null;

    // Acciones
    setSession: (data: {
        role: string;
        idUsuario: string;
        nombre: string;
        idTrabajador: string | null;
        requiresSetup: boolean;
        email: string | null;
    }) => void;

    /** `motivo`: lo que el login tiene que decir al volver (ver `motivoCierre`). */
    logout: (motivo?: string) => void;
};

export const useAuth = create<AuthState>((set) => ({
    role: "",
    idUsuario: null,
    nombre: null,
    idTrabajador: null,
    requiresSetup: false,
    email: null,
    motivoCierre: null,

    setSession: ({
        role,
        idUsuario,
        nombre,
        idTrabajador,
        requiresSetup,
        email,
    }) =>
        set({
            role,
            idUsuario,
            nombre,
            idTrabajador,
            requiresSetup,
            email,
            motivoCierre: null,
        }),

    logout: (motivo) => {
        quitarSesionDeLaPantalla(motivo ?? null);

        // El store se limpia SIEMPRE y primero: es lo que devuelve la UI al login, y no puede
        // quedar colgado esperando al IPC. El aviso al backend va detrás y sin `await` —quien
        // llama a `logout()` (incluido el cierre por inactividad) no tiene nada que hacer con
        // el resultado— pero su fallo no se traga en silencio: una sesión que no se cierra en
        // el backend es exactamente lo que este comando existe para evitar. Lo registra `invocar`.
        void commands.logout().catch(() => {});
    },
}));

/** Quita la sesión de la pantalla y lo que tenga en caché, con el motivo que tenga que decir el login. */
function quitarSesionDeLaPantalla(motivo: string | null): void {
    queryClient.clear();
    useAuth.setState({ role: "", idUsuario: null, nombre: null, idTrabajador: null, requiresSetup: false, email: null, motivoCierre: motivo });
}

/**
 * El cambio de vínculo ya cerró la sesión en Rust. Retira su presentación sin enviar otro logout.
 *
 * El motivo del último cierre también se va: era del vínculo de antes. SEC-SESION: tras volver a
 * vincular una Handy a la que le caducó el enlace, el login seguía diciendo que había que vincularla.
 * Y la lista de quién entra que recordaba el login (`usuariosDelLogin`), que era de ese vínculo o de
 * esa base: la de otro negocio no se enseña ni un momento. Cerrar sesión (`logout`, `sesionCaducada`)
 * sí la conserva, para no pintar «Cargando usuarios...» al volver al login.
 */
export function limpiarSesionLocal(): void {
    quitarSesionDeLaPantalla(null);
    olvidarUsuariosDelLogin();
}

/**
 * SEC-SESION · La nube ha dado por terminada la sesión de quien usaba la Handy (evento
 * `sesion:caducada`: su sesión personal o el enlace del aparato) y Rust ya la ha cerrado. Se retira
 * la de la pantalla sin otro logout —el que la cerró ya es Rust— y el login dice por qué (`motivo`,
 * el mensaje del código, el mismo que da el worker).
 */
export function sesionCaducada(motivo: string): void {
    quitarSesionDeLaPantalla(motivo);
}
