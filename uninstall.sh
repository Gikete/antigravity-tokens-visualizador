#!/usr/bin/env bash
set -euo pipefail

UUID="antigravity-tokens@gikete"
DEST_DIR="${HOME}/.local/share/gnome-shell/extensions/${UUID}"
CONFIG_DIR="${HOME}/.config/antigravity-tokens"
CACHE_DIR="${HOME}/.cache/antigravity-tokens"

echo "==> Desinstalando extensión: ${UUID}"

if command -v gnome-extensions >/dev/null 2>&1; then
    gnome-extensions disable "${UUID}" 2>/dev/null || true
fi

if [[ -d "${DEST_DIR}" ]]; then
    rm -rf "${DEST_DIR}"
    echo "✓ Eliminada carpeta ${DEST_DIR}"
else
    echo "La extensión no estaba instalada en ${DEST_DIR}."
fi

if [[ "${1:-}" == "--purge" ]]; then
    rm -rf "${CONFIG_DIR}" "${CACHE_DIR}"
    echo "✓ Configuración y caché eliminadas."
else
    echo "La configuración en ${CONFIG_DIR} se ha conservado (usa './uninstall.sh --purge' para borrarla también)."
fi

echo "Desinstalación completada."
