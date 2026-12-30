import LegalLayout, { ListaLegal, Seccion } from '../components/LegalLayout';

/**
 * Política de Privacidad (`/privacy`): datos tratados por el bot LOLSITOBOT y
 * el portal LIGOLEYEN, finalidad, retención, terceros y cómo solicitar la
 * eliminación de datos. Página pública sin autenticación.
 */

export default function PrivacyView() {
  return (
    <LegalLayout
      titulo="Política de Privacidad"
      subtitulo="Qué datos trata el bot LOLSITOBOT y el portal LIGOLEYEN, con qué fin y cómo eliminarlos."
      actualizado="30 de diciembre de 2026"
    >
      <Seccion numero="1." titulo="Responsable y alcance">
        <p>
          Esta política describe el tratamiento de datos personales realizado por el bot
          LOLSITOBOT y el portal web LIGOLEYEN · Runaterra, operados por la comunidad
          LIGOLEYEN en su servidor de Discord. Aplica cuando usas los comandos del bot en
          Discord, inicias sesión en este portal o participas en las funciones gestionadas
          (ranking, Clash, torneos, eventos).
        </p>
        <p>
          No vendemos datos personales ni los usamos para publicidad: solo tratamos los datos
          necesarios para el funcionamiento del servicio.
        </p>
      </Seccion>

      <Seccion numero="2." titulo="Datos que tratamos">
        <ListaLegal
          items={[
            {
              titulo: 'Cuenta de Discord:',
              detalle:
                'tu ID de usuario de Discord, nombre visible y avatar, recibidos al usar comandos del bot o al iniciar sesión en el portal con Discord OAuth2.',
            },
            {
              titulo: 'Identificadores de Riot vinculados:',
              detalle:
                'el Riot ID (GameName#Tag), el PUUID y las cuentas de League of Legends (principal/secundaria) o VALORANT que asocias a tu perfil con /vincular.',
            },
            {
              titulo: 'Estado de rango y partidas:',
              detalle:
                'rangos SoloQ/Flex (LP, victorias, derrotas), rachas, resúmenes y reportes de partidas consultados o publicados, y tu participación en Clash, torneos, eventos y equipos.',
            },
            {
              titulo: 'Registros de auditoría:',
              detalle:
                'acciones realizadas desde el panel /admin (mensajes enviados o eliminados, cargas de stickers, sonidos y banners, cambios de configuración) y eventos de publicación automática del bot.',
            },
            {
              titulo: 'Multimedia subida en /admin:',
              detalle:
                'imágenes, stickers y sonidos que los administradores cargan al panel, alojados en Cloudinary.',
            },
            {
              titulo: 'Sesión del portal:',
              detalle:
                'una cookie HttpOnly de sesión y, como respaldo si el navegador bloquea cookies, un token guardado en el almacenamiento local de tu navegador. No usamos cookies de seguimiento ni analítica de terceros.',
            },
          ]}
        />
      </Seccion>

      <Seccion numero="3." titulo="Finalidad del tratamiento">
        <p>Los datos se tratan exclusivamente para:</p>
        <ListaLegal
          items={[
            {
              titulo: 'Ranking y perfiles:',
              detalle:
                'mostrar la clasificación SoloQ/Flex, las rachas y los perfiles públicos del portal y del servidor.',
            },
            {
              titulo: 'Reportes y analítica:',
              detalle:
                'generar reportes de partidas, resúmenes y estadísticas de juego de las cuentas vinculadas.',
            },
            {
              titulo: 'Eventos y equipos:',
              detalle:
                'gestionar la inscripción y los equipos de Clash, torneos y eventos del servidor.',
            },
            {
              titulo: 'Seguridad y moderación:',
              detalle:
                'auditar las acciones de administración, prevenir abusos y aplicar las normas de la comunidad.',
            },
            {
              titulo: 'Sesión:',
              detalle: 'mantenerte identificado en el portal entre visitas.',
            },
          ]}
        />
      </Seccion>

      <Seccion numero="4." titulo="Conservación y eliminación">
        <p>
          Los datos de vinculación y de juego se conservan mientras la cuenta esté vinculada
          o resulten necesarios para el servicio. Puedes desvincular tus cuentas cuando
          quieras con{' '}
          <code className="rounded bg-rift-800/80 px-1.5 py-0.5 font-mono text-[12px] text-hextech-bright">
            /desvincular
          </code>{' '}
          en Discord; la administración también puede desvincular cuentas si procede.
        </p>
        <p>
          Los registros de auditoría y los reportes históricos se conservan durante un periodo
          razonable para garantizar la trazabilidad del servicio y luego se eliminan. Si
          abandonas el servidor, tus datos pueden conservarse para mantener la integridad del
          ranking histórico hasta que solicites su eliminación.
        </p>
      </Seccion>

      <Seccion numero="5." titulo="Terceros con los que trabajamos">
        <ListaLegal
          items={[
            {
              titulo: 'Discord:',
              detalle:
                'provee la autenticación (OAuth2), el bot y el contenido del servidor; se rige por su propia política de privacidad.',
            },
            {
              titulo: 'Riot Games:',
              detalle:
                'fuente de Riot IDs, PUUID, rangos y partidas vía su API oficial para desarrolladores, solo para las cuentas vinculadas.',
            },
            {
              titulo: 'Cloudflare Workers AI:',
              detalle:
                'genera textos creativos (roasts y resúmenes) a partir de contenido de juego; no se le envían datos de contacto ni identificadores personales.',
            },
            {
              titulo: 'Cloudinary:',
              detalle:
                'aloja la multimedia (stickers, sonidos, banners) subida por los administradores en /admin.',
            },
            {
              titulo: 'Neon PostgreSQL:',
              detalle:
                'aloja la base de datos del proyecto (vinculaciones, ranking, reportes, eventos y registros) como encargado del tratamiento.',
            },
            {
              titulo: 'Render:',
              detalle: 'aloja el proceso del bot y de este portal web.',
            },
          ]}
        />
        <p>
          Cada tercero trata los datos según sus propias condiciones y políticas; te
          recomendamos revisarlas. No cedemos datos personales a otros destinatarios.
        </p>
      </Seccion>

      <Seccion numero="6." titulo="Contacto y solicitud de eliminación">
        <p>
          Para ejercer tus derechos de acceso, rectificación o eliminación, o para cualquier
          duda sobre esta política, contacta con la administración de la comunidad LIGOLEYEN
          por mensaje directo en Discord o a través de los canales habilitados del servidor.
        </p>
        <p>
          Al solicitar la eliminación borraremos tus datos del servicio: la vinculación con
          Riot (Riot ID y PUUID), tu entrada en el ranking y los datos de juego asociados, y
          tu sesión en el portal. Ten en cuenta que tu cuenta de Discord y tu cuenta de Riot
          conservan sus propios datos en sus plataformas, gestionados por Discord y Riot
          Games respectivamente.
        </p>
        <p>
          Las condiciones de uso del servicio se detallan en los{' '}
          <a
            href="/terms"
            className="text-hextech-bright underline decoration-hextech/50 underline-offset-4 transition hover:text-hextech"
          >
            Términos del Servicio
          </a>
          .
        </p>
      </Seccion>
    </LegalLayout>
  );
}
