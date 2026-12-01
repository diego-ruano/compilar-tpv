// src/lib/rechazosDeSesion.ts
//
// SEC-SESION · Los dos rechazos de una Handy que no son del aparato, con su identificador y su estado
// en un solo sitio para todo lo que los emite (los middlewares de la sesión personal, el canje del
// ticket del socket, la comprobación de la persona del TenantHub y la guarda del lote):
//
//   · `sesion_caducada`: la sesión personal no vale (falta, se ha cerrado, lleva demasiado sin usarse,
//     ha pasado su tope o ha cambiado el PIN). La Handy borra la credencial y vuelve al login.
//   · `enlace_caducado`: el enlace para trabajar del aparato ha caducado. La Handy cierra la sesión y
//     ofrece volver a vincularla en la Main.
//
// Los dos con 403, nunca 401: el 401 es del aparato, y el cliente lo trata como «renueva el token».
// Sus frases están en `MENSAJES` (`lib/errorCodes.ts`) y sus códigos en el catálogo compartido.

import { HubError } from "./errorHttp";

/** La sesión personal de la Handy no vale: 403 `sesion_caducada`. */
export function sesionCaducada(): HubError {
	return new HubError("sesion_caducada", 403);
}

/** El enlace para trabajar del aparato ha caducado: 403 `enlace_caducado`. */
export function enlaceCaducado(): HubError {
	return new HubError("enlace_caducado", 403);
}
