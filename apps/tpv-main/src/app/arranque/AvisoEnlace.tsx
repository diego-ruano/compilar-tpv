// src/app/arranque/AvisoEnlace.tsx
//
// SEC-SESION (9.14) · La banda que avisa, desde media hora antes, de que esta Handy va a dejar de
// trabajar porque se le acaba el enlace de la vinculación. Hermana de `AvisoReloj`: cuelga por encima
// de la aplicación (también del login) y no bloquea nada. Qué se dice y desde cuándo, en `enlaceHandy.ts`.
//
// El plazo lo trae el login (`useEnlaceHandy`) y vale para el vínculo en el que se leyó: al vincular
// de nuevo la banda se va, y el login siguiente trae el plazo nuevo. Con el enlace ya rechazado no se
// enseña: lo dice la espera, con «Vincular de nuevo».
//
// El plazo es una hora de la nube, y el móvil de un camarero puede llevar la suya mal puesta: «ahora»
// se corrige con el desfase que mide RELOJ-01 (`commands.relojDesfase()`, como `AvisoReloj`, sin salir
// a la red). Hasta que contesta no se dice nada, para no enseñar un momento una banda que no toca; si no
// hay medida, o falla, la hora del aparato.

import { useEffect, useState } from "react";
import { commands } from "@tpv/client";

import { enlaceDelVinculo, useEnlaceHandy } from "../../shared/stores/useEnlaceHandy";
import { useMainPresence } from "../../shared/stores/useMainPresence";
import { useMode } from "../../shared/stores/useMode";
import { ahoraEnLaNube, textoAvisoEnlace } from "./enlaceHandy";

/** Cada cuánto se mira si ya toca avisar. Un temporizador hasta la hora exacta no vale: con 720 horas pasa del máximo de `setTimeout`. */
const CADA_MS = 30_000;

export default function AvisoEnlace() {
	const modo = useMode((s) => s.mode);
	const generacion = useMainPresence((s) => s.generacion);
	const rechazo = useMainPresence((s) => s.rechazo);
	const hastaMs = useEnlaceHandy((s) => enlaceDelVinculo(s, generacion));

	const [ahora, setAhora] = useState(() => Date.now());
	/** `undefined`: todavía no se ha leído. */
	const [desfaseMs, setDesfaseMs] = useState<number | null | undefined>(undefined);
	useEffect(() => {
		if (hastaMs === null) return;
		let vivo = true;
		const mirar = () => {
			setAhora(Date.now());
			commands.relojDesfase()
				.then((r) => {
					if (vivo) setDesfaseMs(r.desfaseMs);
				})
				.catch(() => {
					// Ya lo registró `invocar`. Sin medida se usa la hora del aparato; se vuelve a mirar luego.
					if (vivo) setDesfaseMs((antes) => antes ?? null);
				});
		};
		mirar();
		const temporizador = window.setInterval(mirar, CADA_MS);
		return () => {
			vivo = false;
			window.clearInterval(temporizador);
		};
	}, [hastaMs]);

	if (modo !== "handy" || rechazo === "enlace" || desfaseMs === undefined) return null;
	const texto = textoAvisoEnlace(hastaMs, ahoraEnLaNube(ahora, desfaseMs));
	if (!texto) return null;

	return (
		<div
			className="w-full px-4 py-2 text-center text-sm font-medium bg-warning-soft text-fg border-b border-warning"
			role="status"
		>
			{texto}
		</div>
	);
}
