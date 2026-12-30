import LegalLayout, { ListaLegal, Seccion } from '../components/LegalLayout';

/**
 * Términos del Servicio (`/terms`): alcance del bot LOLSITOBOT en Discord,
 * uso responsable, disponibilidad sin SLA (Render), moderación/auditoría y
 * cambios del servicio. Página pública sin autenticación.
 */

/** ID de aplicación de Discord del bot LOLSITOBOT (dato público de Discord). */
const ID_APLICACION_BOT = '1557199455260909648';

export default function TermsView() {
  return (
    <LegalLayout
      titulo="Términos del Servicio"
      subtitulo="Condiciones de uso del bot LOLSITOBOT y del portal LIGOLEYEN · Runaterra."
      actualizado="30 de diciembre de 2026"
    >
      <Seccion numero="1." titulo="Alcance del servicio">
        <p>
          LOLSITOBOT es un bot de Discord (ID de aplicación{' '}
          <code className="rounded bg-rift-800/80 px-1.5 py-0.5 font-mono text-[12px] text-hextech-bright">
            {ID_APLICACION_BOT}
          </code>
          ) operado por la comunidad <strong className="text-parchment">LIGOLEYEN</strong>,
          junto con este portal web («Portal Runaterra»). El servicio ofrece a los miembros
          del servidor: vinculación de cuentas de Riot, ranking de SoloQ y Flex, reportes y
          analítica de partidas, gestión de Clash y torneos, eventos de servidor, multimedia
          (stickers, sonidos y banners) y un panel de administración.
        </p>
        <p>
          El servicio se presta «tal cual» (as is) para uso personal y no comercial dentro de
          la comunidad. Las funciones pueden variar según las APIs de terceros disponibles
          (Riot Games, Discord) y las decisiones del equipo de administración.
        </p>
      </Seccion>

      <Seccion numero="2." titulo="Uso responsable">
        <p>Al usar el bot o el portal te comprometes a no:</p>
        <ListaLegal
          items={[
            {
              titulo: 'Abusar de los comandos:',
              detalle:
                'hacer spam, inundar canales o ejecutar comandos de forma masiva o automatizada.',
            },
            {
              titulo: 'Sobrecargar el servicio:',
              detalle:
                'lanzar peticiones automatizadas, scraping o cualquier intento de eludir los límites de la API de Riot, de Discord o del propio portal.',
            },
            {
              titulo: 'Manipular el ranking:',
              detalle:
                'falsificar la vinculación de cuentas ajenas, comprar o vender cuentas, o alterar datos para falsear la clasificación.',
            },
            {
              titulo: 'Dañar a la comunidad:',
              detalle:
                'usar el bot para acosar, difamar o atacar a otros miembros, ni para difundir contenido ilegal o que incumpla las normas del servidor y los Términos de Servicio de Discord.',
            },
            {
              titulo: 'Intentar accesos no autorizados:',
              detalle:
                'escalar privilegios, acceder al panel de administración sin permiso o interferir con la infraestructura del servicio.',
            },
          ]}
        />
        <p>
          El incumplimiento puede suponer la revocación del acceso: desvinculación de la
          cuenta, expulsión del servidor, bloqueo del ID de Discord o restricción del uso de
          funciones concretas, a criterio del equipo de administración.
        </p>
      </Seccion>

      <Seccion numero="3." titulo="Disponibilidad sin garantía de SLA">
        <p>
          El bot y el portal se alojan en <strong className="text-parchment">Render</strong>,
          en una capa de servicio{' '}
          <strong className="text-parchment">sin acuerdo de nivel de servicio (SLA)</strong>.
          Por tanto, no garantizamos disponibilidad continua: pueden producirse caídas,
          reinicios, latencias, limitaciones de cuota o suspensiones temporales por
          mantenimiento.
        </p>
        <p>
          Además, el servicio depende de terceros (API de Riot Games, Discord, proveedor de
          base de datos y de multimedia): un cambio o caída de esos terceros puede degradar o
          desactivar funciones sin previo aviso. No se garantiza la recuperación de datos
          perdidos ni la continuidad del servicio, y no se ofrecen compensaciones por
          interrupciones.
        </p>
      </Seccion>

      <Seccion numero="4." titulo="Moderación y auditoría">
        <p>
          El equipo de administración puede moderar el uso del bot y del portal: enviar o
          eliminar mensajes en nombre del bot, gestionar la multimedia cargada, restablecer
          estados de Clash o de vinculación y ajustar la configuración del servicio.
        </p>
        <p>
          Estas acciones, junto con las publicaciones automáticas del bot, quedan registradas
          en <strong className="text-parchment">registros de auditoría</strong> internos para
          garantizar la trazabilidad de quién hizo qué y cuándo. La moderación se rige por las
          normas del servidor de Discord de la comunidad; las decisiones del equipo son
          finales salvo error evidente.
        </p>
      </Seccion>

      <Seccion numero="5." titulo="Cambios del servicio y de estos términos">
        <p>
          Podemos añadir, modificar, suspender o eliminar funciones (comandos, ranking,
          torneos, panel, integraciones) en cualquier momento para evolucionar el servicio.
        </p>
        <p>
          También podemos actualizar estos Términos. La versión vigente se publica siempre en
          esta página con su fecha de actualización, y los cambios relevantes se comunican por
          los canales habituales de la comunidad. El uso continuado del bot o del portal tras
          la publicación de una versión actualizada implica su aceptación.
        </p>
      </Seccion>

      <Seccion numero="6." titulo="Contacto">
        <p>
          Para dudas, incidencias o sugerencias sobre el servicio, usa los canales de la
          comunidad LIGOLEYEN en Discord o contacta con la administración por mensaje
          directo.
        </p>
        <p>
          El tratamiento de datos personales asociado al servicio se describe en la{' '}
          <a
            href="/privacy"
            className="text-hextech-bright underline decoration-hextech/50 underline-offset-4 transition hover:text-hextech"
          >
            Política de Privacidad
          </a>
          .
        </p>
      </Seccion>
    </LegalLayout>
  );
}
