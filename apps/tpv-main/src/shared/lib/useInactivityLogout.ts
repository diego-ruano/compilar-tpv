// shared/lib/useInactivityLogout.ts
//
// Auto-logout por inactividad: si NADIE interactúa con la app durante `minutos`, se cierra la
// sesión y se vuelve al login (útil para puestos desatendidos). Cualquier interacción real
// (puntero, teclado, rueda, táctil, movimiento de ratón) reinicia el temporizador, de modo que a
// quien está trabajando no se le echa a mitad de faena.
//
// Solo actúa con sesión iniciada (`role` no vacío). Al cerrar sesión, `useAuth.logout()` pone
// `role=""` y el gate de `App` (`if (!role) return <Login/>`) muestra el login automáticamente.
//
// SEC-SESION (9.15): el temporizador solo no basta. En Android, con la aplicación en segundo plano
// (el móvil en el bolsillo), la WebView para o retrasa los temporizadores, y al volver la pantalla
// seguía «dentro» con la sesión de la nube ya caducada (allí, 15 minutos sin peticiones): el primer
// toque fallaba con `sesion_caducada` y lo que se hacía se perdía. Por eso se lleva la cuenta de lo
// que lleva sin actividad y, al volver a primer plano (`visibilitychange`), al recuperar el foco y
// antes de reprogramar por una actividad nueva, si el plazo ya ha pasado se cierra en el acto.
//
// Esa cuenta va con dos relojes (`relojDeInactividad`). Con la pantalla a la vista, el monótono
// (`performance.now()`): corregir la hora del equipo (Windows o Android ajustando por la red, el caso
// que vigila AvisoReloj) no puede echar a quien está cobrando. Con la aplicación oculta, el de pared
// (`Date.now()`): el monótono se para con el equipo dormido, que es justo el móvil en el bolsillo.

import { useEffect } from "react";

import { useAuth } from "../stores/useAuth";

/** Minutos de inactividad total antes de cerrar sesión. Ajustable (podría venir de Configuración). */
const INACTIVITY_MINUTES = 10;

// Eventos que cuentan como "actividad". `mousemove` es el más sensible (reinicia ante cualquier
// movimiento), así que basta con estar usando la app para no caer nunca en el timeout.
const ACTIVITY_EVENTS = [
  "pointerdown",
  "keydown",
  "wheel",
  "touchstart",
  "mousemove",
] as const;

/**
 * Cuánto lleva la aplicación sin actividad: lo que pasa a la vista, con el reloj monótono; lo que pasa
 * oculta, con el de pared. Un reloj de pared que va hacia atrás no resta, y uno que salta hacia
 * delante con la pantalla a la vista no cuenta.
 */
export function relojDeInactividad(
  relojes: { monotono: () => number; pared: () => number },
  ocultaAlEmpezar: boolean,
) {
  // Lo contado de los tramos ya cerrados desde la última actividad.
  let acumulado = 0;
  // Desde cuándo está a la vista (monótono), o desde cuándo oculta (pared).
  let vistaDesde = relojes.monotono();
  let ocultaDesde: number | null = ocultaAlEmpezar ? relojes.pared() : null;

  const tramoOculto = (desde: number) => Math.max(0, relojes.pared() - desde);

  return {
    /** Una actividad: la cuenta empieza de cero. */
    actividad() {
      acumulado = 0;
      vistaDesde = relojes.monotono();
      ocultaDesde = null;
    },
    /** La aplicación pasa a segundo plano. */
    ocultar() {
      if (ocultaDesde !== null) return;
      acumulado += Math.max(0, relojes.monotono() - vistaDesde);
      ocultaDesde = relojes.pared();
    },
    /** Vuelve a primer plano. */
    mostrar() {
      if (ocultaDesde === null) return;
      acumulado += tramoOculto(ocultaDesde);
      ocultaDesde = null;
      vistaDesde = relojes.monotono();
    },
    /** Lo que lleva sin actividad, en ms. */
    transcurrido(): number {
      return (
        acumulado +
        (ocultaDesde !== null ? tramoOculto(ocultaDesde) : Math.max(0, relojes.monotono() - vistaDesde))
      );
    },
  };
}

export function useInactivityLogout(minutes: number = INACTIVITY_MINUTES): void {
  const role = useAuth((s) => s.role);

  useEffect(() => {
    // Sin sesión no hay nada que cerrar.
    if (!role) return;

    const ms = Math.max(1, minutes) * 60_000;
    let temporizador: number | null = null;
    const reloj = relojDeInactividad(
      { monotono: () => performance.now(), pared: () => Date.now() },
      document.visibilityState === "hidden",
    );
    let cerrada = false;

    const quitarTemporizador = () => {
      if (temporizador !== null) window.clearTimeout(temporizador);
      temporizador = null;
    };

    const cerrar = () => {
      if (cerrada) return;
      cerrada = true;
      quitarTemporizador();
      useAuth.getState().logout();
    };

    /** ¿Ha pasado el plazo desde la última actividad? */
    const plazoPasado = () => reloj.transcurrido() >= ms;

    /** El temporizador, para lo que le queda al plazo. */
    const reprogramar = () => {
      quitarTemporizador();
      temporizador = window.setTimeout(cerrar, Math.max(0, ms - reloj.transcurrido()));
    };

    // `mousemove` dispara muy a menudo; throttle a ~1/s para no reprogramar el timeout sin parar.
    const onActivity = () => {
      if (reloj.transcurrido() < 1000) return;
      // Antes de reprogramar: si el plazo ya ha pasado (el temporizador no saltó a su hora), esta
      // actividad no lo alarga, se cierra.
      if (plazoPasado()) {
        cerrar();
        return;
      }
      reloj.actividad();
      reprogramar();
    };

    // Al volver a primer plano o recuperar el foco, sin esperar a que alguien toque nada. Lo que
    // estuvo oculta cuenta: si no ha pasado el plazo, el temporizador sólo espera lo que le queda.
    const alCambiarVisibilidad = () => {
      if (document.visibilityState === "hidden") {
        reloj.ocultar();
        return;
      }
      reloj.mostrar();
      if (plazoPasado()) cerrar();
      else reprogramar();
    };
    const alEnfocar = () => {
      if (plazoPasado()) cerrar();
    };

    ACTIVITY_EVENTS.forEach((e) =>
      window.addEventListener(e, onActivity, { passive: true }),
    );
    document.addEventListener("visibilitychange", alCambiarVisibilidad);
    window.addEventListener("focus", alEnfocar);
    reprogramar(); // arranca el reloj al montar / al iniciar sesión

    return () => {
      ACTIVITY_EVENTS.forEach((e) => window.removeEventListener(e, onActivity));
      document.removeEventListener("visibilitychange", alCambiarVisibilidad);
      window.removeEventListener("focus", alEnfocar);
      quitarTemporizador();
    };
  }, [role, minutes]);
}
