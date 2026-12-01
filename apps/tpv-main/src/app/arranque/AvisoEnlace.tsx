// src/app/arranque/AvisoEnlace.tsx
//
// SEC-SESION (9.14) · La banda que avisa, desde media hora antes, de que esta Handy va a dejar de
// trabajar porque se le acaba el enlace de la vinculación. Hermana de `AvisoReloj`: cuelga por encima
// de la aplicación (también del login) y no bloquea nada. Qué se dice y desde cuándo, en `enlaceHandy.ts`.
//
// El plazo lo trae el login (`useEnlaceHandy`) y vale para el vínculo en el que se leyó: al vincular
// de nuevo la banda se va, y el login siguiente trae el plazo nuevo. Con el enlace ya rechazado no se
// enseña: lo dice la espera, con «Vincular de nuevo».

import { useEffect, useState } from "react";

import { enlaceDelVinculo, useEnlaceHandy } from "../../shared/stores/useEnlaceHandy";
import { useMainPresence } from "../../shared/stores/useMainPresence";
import { useMode } from "../../shared/stores/useMode";
import { textoAvisoEnlace } from "./enlaceHandy";

/** Cada cuánto se mira si ya toca avisar. Un temporizador hasta la hora exacta no vale: con 720 horas pasa del máximo de `setTimeout`. */
const CADA_MS = 30_000;

export default function AvisoEnlace() {
	const modo = useMode((s) => s.mode);
	const generacion = useMainPresence((s) => s.generacion);
	const rechazo = useMainPresence((s) => s.rechazo);
	const hastaMs = useEnlaceHandy((s) => enlaceDelVinculo(s, generacion));

	const [ahora, setAhora] = useState(() => Date.now());
	useEffect(() => {
		if (hastaMs === null) return;
		setAhora(Date.now());
		const temporizador = window.setInterval(() => setAhora(Date.now()), CADA_MS);
		return () => window.clearInterval(temporizador);
	}, [hastaMs]);

	if (modo !== "handy" || rechazo === "enlace") return null;
	const texto = textoAvisoEnlace(hastaMs, ahora);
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
