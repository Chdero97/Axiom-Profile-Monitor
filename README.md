# PPMS — Control de perfiles de hornos

La aplicación utiliza un servidor Node.js. El estado compartido (hornos, perfiles, perfiladoras e historial) y los PDF nuevos se guardan en Supabase. Los usuarios y sesiones se guardan en SQLite en el servidor; el navegador conserva una copia local del estado después de cada guardado exitoso.

## Datos y seguridad

- Solo el servidor usa la clave privilegiada de Supabase. La aplicación web nunca recibe esa clave.
- Las tablas de Supabase tienen RLS habilitado y acceso revocado para `anon` y `authenticated`; el servidor valida la sesión y los permisos antes de modificar el estado.
- El estado de la aplicación y los PDFs nuevos quedan en Supabase. Las cuentas/sesiones y la configuración del servidor siguen en SQLite.
- Los datos que existían únicamente en el navegador o SQLite no se migran automáticamente. Esta configuración empieza con el estado vacío de Supabase; conserva cualquier información anterior hasta verificar qué necesitas.
- Para un despliegue de producción, usa HTTPS y almacenamiento persistente para SQLite (`DATA_DIR` o `DB_PATH`). Configura credenciales y variables desde el gestor de secretos del proveedor, no en el código.
- `HOST=127.0.0.1` limita el servidor a la propia computadora. Para permitir acceso desde otros equipos, configura el host/red según tu entorno y protege el acceso con HTTPS y las reglas de red de tu organización.
