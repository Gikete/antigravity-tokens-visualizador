#!/usr/bin/env bash
set -euo pipefail

UUID="antigravity-tokens@gikete"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SCRIPT_DIR}/${UUID}"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"

echo "==> Instalando extensión de GNOME Shell: ${UUID}"

# Verificar archivos de origen
if [[ ! -f "${SRC_DIR}/metadata.json" || ! -f "${SRC_DIR}/extension.js" ]]; then
    echo "Error: No se encontraron los archivos de la extensión en ${SRC_DIR}" >&2
    exit 1
fi

# Verificar Python 3.10+
if ! command -v python3 >/dev/null 2>&1; then
    echo "Error: Se requiere python3 (>= 3.10)." >&2
    exit 1
fi

python3 - <<'PY'
import sys
if sys.version_info < (3, 10):
    print(f"Error: Se requiere Python 3.10 o superior (encontrado {sys.version.split()[0]}).", file=sys.stderr)
    sys.exit(1)
PY

# Verificar versión de GNOME Shell (45+)
if command -v gnome-shell >/dev/null 2>&1; then
    SHELL_VER="$(gnome-shell --version | awk '{print $3}')"
    SHELL_MAJOR="${SHELL_VER%%.*}"
    if [[ "${SHELL_MAJOR}" =~ ^[0-9]+$ ]] && (( SHELL_MAJOR < 45 )); then
        echo "Aviso: Se detectó GNOME Shell ${SHELL_VER}. Esta extensión está diseñada para GNOME Shell 45+ (Ubuntu 23.10 / 24.04 LTS o superior)." >&2
    fi
else
    echo "Aviso: No se encontró 'gnome-shell' en el PATH. Asegúrate de usar Ubuntu con escritorio GNOME." >&2
fi

# Comprobar si agy está instalado
if ! command -v agy >/dev/null 2>&1 && [[ ! -x "${HOME}/.local/bin/agy" ]]; then
    echo "Aviso: No se detectó el comando 'agy' (Antigravity CLI). La extensión se instalará igual, pero necesitarás Antigravity CLI para mostrar datos."
fi

# Copiar archivos de la extensión
mkdir -p "${DEST_DIR}"
rm -rf "${DEST_DIR:?}/__pycache__"
cp -f \
    "${SRC_DIR}/metadata.json" \
    "${SRC_DIR}/extension.js" \
    "${SRC_DIR}/fetch_stats.py" \
    "${SRC_DIR}/stylesheet.css" \
    "${SRC_DIR}/antigravity-mark.svg" \
    "${DEST_DIR}/"
chmod +x "${DEST_DIR}/fetch_stats.py"

echo "✓ Archivos copiados en ${DEST_DIR}"

# Activar la extensión
ENABLED_NOW=false
if command -v gnome-extensions >/dev/null 2>&1; then
    if gnome-extensions enable "${UUID}" 2>/dev/null; then
        ENABLED_NOW=true
        echo "✓ Extensión activada correctamente."
    fi
fi

# Si es la primera instalación en Wayland, GNOME Shell no la reconoce hasta reiniciar sesión.
# La añadimos de forma segura a enabled-extensions en gsettings para que arranque automáticamente.
if [[ "${ENABLED_NOW}" == "false" ]] && command -v gsettings >/dev/null 2>&1; then
    python3 - "${UUID}" <<'PY'
import ast
import subprocess
import sys

uuid = sys.argv[1]
try:
    raw = subprocess.check_output(
        ["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
        text=True,
    ).strip()
    if raw.startswith("@as "):
        raw = raw[4:]
    exts = ast.literal_eval(raw)
    if not isinstance(exts, list):
        exts = []
    if uuid not in exts:
        exts.append(uuid)
        formatted = "[" + ", ".join(f"'{e}'" for e in exts) + "]"
        subprocess.run(
            ["gsettings", "set", "org.gnome.shell", "enabled-extensions", formatted],
            check=True,
        )
except Exception:
    sys.exit(0)
PY
fi

echo ""
echo "Instalación completada."
if [[ "${ENABLED_NOW}" == "false" ]]; then
    if [[ "${XDG_SESSION_TYPE:-}" == "x11" ]]; then
        echo "Reinicia GNOME Shell pulsando Alt+F2, escribe 'r' y pulsa Enter."
    else
        echo "Como estás en Wayland (o es la primera instalación), cierra sesión y vuelve a entrar para que aparezca en la barra superior."
    fi
fi
echo "Nota: Por defecto el indicador solo se muestra cuando tienes 'agy' abierto en una terminal (puedes cambiarlo desde el menú del indicador)."
