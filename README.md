# Antigravity Tokens (GNOME Shell Extension)

Extensión minimalista para la barra superior de **Ubuntu (GNOME Shell)** que muestra en tiempo real el consumo de tokens, el porcentaje de contexto utilizado y la cuota restante de **Antigravity CLI (`agy`)**.

## Funciones

- **Indicador en la barra superior** junto al menú de ajustes rápidos con tres modos configurables: solo tokens, solo porcentaje de cuota (`5h`) o ambos (`tokens · %`).
- **Gráfico donut interactivo** con desglose de tokens de **Input**, **Caché** y **Output**.
- **Vista de Sesión y Hoy**: cambia entre los tokens y tiempo activo de la sesión actual o el acumulado del día.
- **Uso de ventana de contexto**: porcentaje y barra de progreso del contexto usado en la conversación activa.
- **Cuota restante (5 horas y Semanal)**: barra de progreso, porcentaje usado/restante y cuenta atrás hasta el próximo reinicio.
- **Avisos de límite**: notificaciones nativas de GNOME y cambio de color en la barra superior (ámbar/rojo) cuando baja la cuota o se llena el contexto.
- **Modo discreto**: opción para mostrarse solo cuando tienes `agy` abierto en una terminal (activado por defecto).

## Requisitos

- **Ubuntu 24.04 LTS o superior** (GNOME Shell `45`–`49`).
- **Python 3.10+** (incluido por defecto en Ubuntu 24.04+; no requiere paquetes externos).
- **[Antigravity CLI (`agy`)](https://antigravity.google/)** instalado y con sesión iniciada.

## Instalación

```bash
git clone https://github.com/Gikete/antigravity-tokens-gnome.git
cd antigravity-tokens-gnome
chmod +x install.sh uninstall.sh
./install.sh
```

> **Importante (Wayland):** En Ubuntu 24.04+ con Wayland, tras instalar la extensión por primera vez necesitas **cerrar sesión y volver a iniciar sesión** para que GNOME Shell la cargue.
> Si usas **X11**, basta con pulsar `Alt+F2`, escribir `r` y pulsar `Enter`.

### ¿No ves el icono tras reiniciar sesión?

1. Por defecto está activada la opción **"Solo con terminal abierta"**, así que el icono aparecerá en cuanto ejecutes `agy` en una terminal.
2. También puedes comprobar el estado de la extensión con:
   ```bash
   gnome-extensions info antigravity-tokens@gikete
   gnome-extensions enable antigravity-tokens@gikete
   ```

## Actualizar

```bash
cd antigravity-tokens-gnome
git pull
./install.sh
```

## Desinstalación

```bash
cd antigravity-tokens-gnome
./uninstall.sh
```

Para borrar también la configuración y la caché local:

```bash
./uninstall.sh --purge
```

## Licencia

[MIT](LICENSE)
