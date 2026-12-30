import type { ReactNode } from 'react';

/**
 * Estructura compartida de las páginas legales públicas del portal
 * (`/terms` y `/privacy`): cabecera con marca que vuelve a `/`, bloque de
 * título, secciones y pie con enlaces discretos. Estas páginas NO requieren
 * sesión: se renderizan fuera del shell de pestañas y sin AuthProvider.
 */

/** Marca hexagonal dorada del portal (misma del TopNav, inline SVG). */
function HexMark() {
  return (
    <svg viewBox="0 0 64 64" className="h-9 w-9" aria-hidden="true">
      <polygon
        points="32,2 58,17 58,47 32,62 6,47 6,17"
        fill="#0B1120"
        stroke="#C8AA6E"
        strokeWidth="3"
      />
      <text
        x="32"
        y="43"
        fontSize="30"
        textAnchor="middle"
        fill="#0AC8B9"
        fontFamily="Georgia, serif"
      >
        L
      </text>
    </svg>
  );
}

interface SeccionProps {
  /** Numeración visible de la sección (p. ej. "1."). */
  numero: string;
  titulo: string;
  children: ReactNode;
}

/** Bloque de contenido numerado con el estilo de panel del portal. */
export function Seccion({ numero, titulo, children }: SeccionProps) {
  return (
    <section className="panel p-5">
      <h2 className="flex items-baseline gap-3 font-display text-lg font-bold tracking-wider text-gold-light">
        <span className="text-hextech">{numero}</span>
        {titulo}
      </h2>
      <div className="mt-3 flex flex-col gap-3 text-sm leading-relaxed text-parchment-dim">
        {children}
      </div>
    </section>
  );
}

interface ListaLegalProps {
  items: Array<{ titulo: string; detalle: string }>;
}

/** Lista con viñeta dorada: término destacado + explicación. */
export function ListaLegal({ items }: ListaLegalProps) {
  return (
    <ul className="flex flex-col gap-2.5">
      {items.map((item) => (
        <li key={item.titulo} className="flex gap-2.5">
          <span
            className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-gold"
            aria-hidden="true"
          />
          <span>
            <strong className="font-semibold text-parchment">{item.titulo}</strong>{' '}
            {item.detalle}
          </span>
        </li>
      ))}
    </ul>
  );
}

interface LegalLayoutProps {
  titulo: string;
  subtitulo: string;
  /** Fecha legible de la última revisión del documento. */
  actualizado: string;
  children: ReactNode;
}

export default function LegalLayout({
  titulo,
  subtitulo,
  actualizado,
  children,
}: LegalLayoutProps) {
  return (
    <div className="flex min-h-screen flex-col">
      {/* Cabecera: navegación limpia de regreso al portal (navegación completa). */}
      <header className="sticky top-0 z-40 border-b border-gold-dark/60 bg-rift-950/90 backdrop-blur">
        <div className="mx-auto flex h-16 w-full max-w-4xl items-center justify-between gap-4 px-4">
          <a href="/" className="flex items-center gap-3" aria-label="Volver al inicio del portal">
            <HexMark />
            <span className="flex flex-col items-start leading-tight">
              <span className="bg-gradient-to-b from-gold-light to-gold bg-clip-text font-display text-lg font-bold tracking-[0.25em] text-transparent">
                LIGOLEYEN
              </span>
              <span className="text-[9px] tracking-[0.4em] text-hextech">PORTAL · RUNATERRA</span>
            </span>
          </a>
          <a href="/" className="btn-ghost shrink-0">
            ← Volver al portal
          </a>
        </div>
      </header>

      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-10">
        <div className="animate-fade-up">
          <h1 className="section-title">{titulo}</h1>
          <p className="section-subtitle">{subtitulo}</p>
          <p className="mt-2 text-[11px] tracking-wider text-mist">
            Última actualización: {actualizado}
          </p>
        </div>
        <div className="mt-8 flex flex-col gap-5">{children}</div>
      </main>

      <footer className="border-t border-gold-dark/40 bg-rift-950/80 py-5 text-center text-[11px] tracking-[0.25em] text-mist">
        <p>LIGOLEYEN · PORTAL RUNATERRA — HECHO CON ⚔️ Y DEMASIADAS PARTIDAS EN LA GRIETA</p>
        <p className="mt-2">
          <a
            href="/terms"
            className="tracking-[0.15em] transition hover:text-gold-light hover:underline"
          >
            Términos del Servicio
          </a>
          <span className="mx-2 text-gold-dark" aria-hidden="true">
            ·
          </span>
          <a
            href="/privacy"
            className="tracking-[0.15em] transition hover:text-gold-light hover:underline"
          >
            Política de Privacidad
          </a>
        </p>
      </footer>
    </div>
  );
}
