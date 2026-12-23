import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import GObject from 'gi://GObject';
import Cairo from 'cairo';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const POLL_INTERVAL_SEC = 2;
const QUOTA_POLL_INTERVAL_SEC = 120;
const QUOTA_STALE_MS = 60_000;

const QUOTA_WARN_REMAINING = 0.20;
const QUOTA_CRIT_REMAINING = 0.10;
const QUOTA_RESET_REMAINING = 0.25;

const CTX_WARN_PCT = 75;
const CTX_CRIT_PCT = 90;
const CTX_RESET_PCT = 65;

// Antigravity brand palette: Input (amber), Cache (Antigravity blue), Output (green)
const COLORS = {
    input: [0.961, 0.651, 0.137],   // #f5a623
    cache: [0.200, 0.529, 1.000],   // #3387ff
    output: [0.306, 0.784, 0.420],  // #4ec86b
    warn: [0.961, 0.651, 0.137],    // #f5a623
    crit: [1.000, 0.361, 0.361],    // #ff5c5c
    track: [1.0, 1.0, 1.0, 0.075],
    barTrack: [1.0, 1.0, 1.0, 0.085],
    idleArc: [0.200, 0.529, 1.000, 0.35],
};

function formatTokens(n) {
    const val = Math.max(0, Number(n) || 0);
    if (val >= 1_000_000)
        return `${(val / 1_000_000).toFixed(val >= 10_000_000 ? 1 : 2)}M`;
    if (val >= 1_000)
        return `${(val / 1_000).toFixed(val >= 100_000 ? 0 : 1)}k`;
    return `${Math.round(val)}`;
}

function formatPercent(part, total) {
    if (!total || total <= 0)
        return '0%';
    const pct = Math.round((part / total) * 100);
    if (pct === 0 && part > 0)
        return '<1%';
    return `${pct}%`;
}

function formatDuration(totalSec) {
    const sec = Math.max(0, Math.round(Number(totalSec) || 0));
    if (sec === 0)
        return '0m';
    if (sec < 60)
        return `${sec}s`;
    const totalMin = Math.floor(sec / 60);
    if (totalMin < 60)
        return `${totalMin}m`;
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function formatResetTime(isoStr) {
    if (!isoStr)
        return '';
    const target = new Date(isoStr);
    const targetMs = target.getTime();
    if (!Number.isFinite(targetMs))
        return '';

    const diffMs = targetMs - Date.now();
    if (diffMs <= 0)
        return '↻ ahora';

    const totalMin = Math.max(1, Math.ceil(diffMs / 60_000));
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;

    let rel;
    if (days > 0)
        rel = hours > 0 ? `${days}d ${hours}h` : `${days}d`;
    else if (hours > 0)
        rel = mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    else
        rel = `${mins}m`;

    if (diffMs < 86_400_000) {
        const hh = String(target.getHours()).padStart(2, '0');
        const mm = String(target.getMinutes()).padStart(2, '0');
        return `↻ ${rel} · ${hh}:${mm}`;
    }
    return `↻ ${rel}`;
}

function drawRoundedPill(cr, x, y, width, height) {
    const w = Math.max(0, width);
    const h = Math.max(0, height);
    if (w <= 0 || h <= 0)
        return;
    const r = Math.min(h / 2, w / 2);
    cr.newSubPath();
    cr.arc(x + r, y + r, r, Math.PI / 2, Math.PI * 1.5);
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
    cr.closePath();
    cr.fill();
}

function drawProgressBar(cr, width, height, fraction, rgb) {
    cr.setSourceRGBA(...COLORS.barTrack);
    drawRoundedPill(cr, 0, 0, width, height);

    const frac = Math.max(0, Math.min(1, Number(fraction) || 0));
    if (frac <= 0)
        return;

    const fillW = Math.max(height, width * frac);
    cr.setSourceRGBA(rgb[0], rgb[1], rgb[2], 0.94);
    drawRoundedPill(cr, 0, 0, Math.min(width, fillW), height);
}

function drawDonut(cr, width, height, stats) {
    const size = Math.min(width, height);
    const cx = width / 2;
    const cy = height / 2;
    const lineWidth = Math.max(6, size * 0.056);
    const radius = Math.max(4, (size - lineWidth) / 2 - 2.0);

    // Subtle background track
    cr.setLineWidth(lineWidth);
    cr.setLineCap(Cairo.LineCap.BUTT);
    cr.setSourceRGBA(...COLORS.track);
    cr.arc(cx, cy, radius, 0, Math.PI * 2);
    cr.stroke();

    const inp = Math.max(0, stats?.input || 0);
    const cache = Math.max(0, stats?.cache || 0);
    const out = Math.max(0, stats?.output || 0);
    const total = inp + cache + out;

    if (total <= 0) {
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setSourceRGBA(...COLORS.idleArc);
        cr.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 0.32);
        cr.stroke();
        return;
    }

    const rawSegments = [
        { key: 'input', value: inp, color: COLORS.input },
        { key: 'cache', value: cache, color: COLORS.cache },
        { key: 'output', value: out, color: COLORS.output },
    ].filter(s => s.value > 0);

    if (rawSegments.length === 1) {
        const seg = rawSegments[0];
        cr.setLineCap(Cairo.LineCap.BUTT);
        cr.setSourceRGBA(seg.color[0], seg.color[1], seg.color[2], 0.94);
        cr.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2);
        cr.stroke();
        return;
    }

    const minShare = 0.032;
    let shares = rawSegments.map(s => Math.max(minShare, s.value / total));
    const shareSum = shares.reduce((a, b) => a + b, 0);
    shares = shares.map(s => s / shareSum);

    const fullCircle = Math.PI * 2;
    const capAngle = (lineWidth / 2) / radius;
    const gapAngle = 0.065 + capAngle * 2.0;

    let cursor = -Math.PI / 2;
    cr.setLineCap(Cairo.LineCap.ROUND);

    for (let i = 0; i < rawSegments.length; i++) {
        const seg = rawSegments[i];
        const sweep = shares[i] * fullCircle;
        const start = cursor + gapAngle / 2;
        const end = cursor + sweep - gapAngle / 2;

        cr.setSourceRGBA(seg.color[0], seg.color[1], seg.color[2], 0.94);
        if (end > start + 0.01) {
            cr.arc(cx, cy, radius, start, end);
            cr.stroke();
        } else {
            const mid = cursor + sweep / 2;
            const px = cx + Math.cos(mid) * radius;
            const py = cy + Math.sin(mid) * radius;
            cr.arc(px, py, lineWidth / 2, 0, fullCircle);
            cr.fill();
        }
        cursor += sweep;
    }
}

function drawToggle(cr, width, height, isOn) {
    const r = height / 2;
    if (isOn)
        cr.setSourceRGBA(0.200, 0.529, 1.000, 0.92);
    else
        cr.setSourceRGBA(1.0, 1.0, 1.0, 0.16);

    cr.newSubPath();
    cr.arc(r, r, r, Math.PI / 2, Math.PI * 1.5);
    cr.arc(width - r, r, r, -Math.PI / 2, Math.PI / 2);
    cr.closePath();
    cr.fill();

    const thumbR = Math.max(2, r - 2.2);
    const thumbX = isOn ? width - r : r;
    cr.setSourceRGBA(1.0, 1.0, 1.0, isOn ? 0.98 : 0.78);
    cr.arc(thumbX, r, thumbR, 0, Math.PI * 2);
    cr.fill();
}

function getConfigPath() {
    return GLib.build_filenamev([
        GLib.get_user_config_dir(),
        'antigravity-tokens',
        'config.json',
    ]);
}

function loadConfig() {
    const defaults = {
        onlyWhenOpen: true,
        viewMode: 'session',
        panelMode: 'both',
        alertsEnabled: true,
    };
    try {
        const file = Gio.File.new_for_path(getConfigPath());
        if (!file.query_exists(null))
            return defaults;
        const [ok, contents] = file.load_contents(null);
        if (!ok)
            return defaults;
        const parsed = JSON.parse(new TextDecoder('utf-8').decode(contents));
        const validPanelModes = new Set(['tokens', 'quota', 'both']);
        return {
            onlyWhenOpen: parsed.onlyWhenOpen !== false,
            viewMode: parsed.viewMode === 'today' ? 'today' : 'session',
            panelMode: validPanelModes.has(parsed.panelMode) ? parsed.panelMode : 'both',
            alertsEnabled: parsed.alertsEnabled !== false,
        };
    } catch (_e) {
        return defaults;
    }
}

function saveConfig(cfg) {
    try {
        const path = getConfigPath();
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        const file = Gio.File.new_for_path(path);
        const bytes = new TextEncoder().encode(JSON.stringify(cfg, null, 2));
        file.replace_contents(
            bytes,
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
    } catch (_e) {
        // Ignore persistence errors
    }
}

function quotaColorForRemaining(rem) {
    if (rem <= QUOTA_CRIT_REMAINING)
        return COLORS.crit;
    if (rem <= QUOTA_WARN_REMAINING)
        return COLORS.warn;
    return COLORS.cache;
}

function contextColorForPct(pct) {
    if (pct >= CTX_CRIT_PCT)
        return COLORS.crit;
    if (pct >= CTX_WARN_PCT)
        return COLORS.warn;
    return COLORS.cache;
}

const AntigravityTokenIndicator = GObject.registerClass(
class AntigravityTokenIndicator extends PanelMenu.Button {
    _init(extensionPath) {
        super._init(0.5, 'Antigravity Tokens', false);

        this._extensionPath = extensionPath;
        this._scriptPath = GLib.build_filenamev([extensionPath, 'fetch_stats.py']);
        this._brandIcon = new Gio.FileIcon({
            file: Gio.File.new_for_path(
                GLib.build_filenamev([extensionPath, 'antigravity-mark.svg'])
            ),
        });

        this._config = loadConfig();
        this._destroyed = false;
        this._statsPending = false;
        this._quotaPending = false;
        this._lastQuotaFetchMs = 0;
        this._cancellable = new Gio.Cancellable();

        // Alert deduplication latches (0 = ok, 1 = warn, 2 = crit)
        this._alertState = {
            quota: {},
            context: 0,
        };

        this._data = {
            terminal_open: false,
            active_sessions: 0,
            session: {
                input: 0,
                cache: 0,
                output: 0,
                total: 0,
                turns: 0,
                context: 0,
                context_limit: 1_000_000,
                context_used_pct: 0,
                duration_sec: 0,
                model: '—',
                model_raw: '',
            },
            today: {
                input: 0,
                cache: 0,
                output: 0,
                total: 0,
                turns: 0,
                duration_sec: 0,
            },
        };

        this._quota = {
            ok: false,
            loading: true,
            buckets: [],
            other_buckets: [],
        };

        this._buildPanelWidget();
        this._buildPopupMenu();

        this.visible = !this._config.onlyWhenOpen;

        this._menuOpenSignalId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._fetchLocalStats();
                if (Date.now() - this._lastQuotaFetchMs > QUOTA_STALE_MS)
                    this._fetchQuota();
                else
                    this._renderQuota();
            }
        });

        this._fetchLocalStats();
        this._fetchQuota();

        this._pollTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_SEC, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._fetchLocalStats();
            return GLib.SOURCE_CONTINUE;
        });

        this._quotaTimerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, QUOTA_POLL_INTERVAL_SEC, () => {
            if (this._destroyed)
                return GLib.SOURCE_REMOVE;
            this._fetchQuota();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _buildPanelWidget() {
        this._panelBox = new St.BoxLayout({
            style_class: 'agy-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const icon = new St.Icon({
            gicon: this._brandIcon,
            icon_size: 14,
            style_class: 'agy-panel-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._panelLabel = new St.Label({
            text: '0',
            style_class: 'agy-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._panelBox.add_child(icon);
        this._panelBox.add_child(this._panelLabel);
        this.add_child(this._panelBox);
    }

    _buildPopupMenu() {
        const cardSection = new PopupMenu.PopupMenuSection();

        const root = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-popup-container',
            x_expand: true,
        });

        // Header: Antigravity mark + title + status dot + refresh
        const header = new St.BoxLayout({
            style_class: 'agy-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const brandIcon = new St.Icon({
            gicon: this._brandIcon,
            icon_size: 15,
            style_class: 'agy-header-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const title = new St.Label({
            text: 'Antigravity',
            style_class: 'agy-title',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._statusDot = new St.Widget({
            style_class: 'agy-status-dot agy-status-dot-idle',
            y_align: Clutter.ActorAlign.CENTER,
        });

        const spacer = new St.Widget({ x_expand: true });

        const refreshBtn = new St.Button({
            style_class: 'agy-refresh-btn',
            can_focus: true,
            child: new St.Icon({
                icon_name: 'view-refresh-symbolic',
                icon_size: 12,
            }),
        });
        refreshBtn.connect('clicked', () => {
            this._fetchLocalStats();
            this._fetchQuota();
        });

        header.add_child(brandIcon);
        header.add_child(title);
        header.add_child(this._statusDot);
        header.add_child(spacer);
        header.add_child(refreshBtn);
        root.add_child(header);

        // Hero sleek donut with centered token total
        const donutBin = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'agy-donut-wrapper',
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._heroDonut = new St.DrawingArea({
            style_class: 'agy-donut-canvas',
            x_expand: true,
            y_expand: true,
        });
        this._heroDonut.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                drawDonut(cr, w, h, this._getActiveStats());
            } finally {
                cr.$dispose();
            }
        });

        const centerOverlay = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-donut-center',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._heroTotalLabel = new St.Label({
            text: '0',
            style_class: 'agy-donut-total',
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._heroSubLabel = new St.Label({
            text: 'tokens',
            style_class: 'agy-donut-sub',
            x_align: Clutter.ActorAlign.CENTER,
        });

        centerOverlay.add_child(this._heroTotalLabel);
        centerOverlay.add_child(this._heroSubLabel);
        donutBin.add_child(this._heroDonut);
        donutBin.add_child(centerOverlay);
        root.add_child(donutBin);

        // Mode switcher (Sesión / Hoy)
        const modeBar = new St.BoxLayout({
            style_class: 'agy-mode-switcher',
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._btnSession = new St.Button({
            label: 'Sesión',
            style_class: 'agy-mode-btn',
            can_focus: true,
        });
        this._btnSession.connect('clicked', () => this._setViewMode('session'));

        this._btnToday = new St.Button({
            label: 'Hoy',
            style_class: 'agy-mode-btn',
            can_focus: true,
        });
        this._btnToday.connect('clicked', () => this._setViewMode('today'));

        modeBar.add_child(this._btnSession);
        modeBar.add_child(this._btnToday);
        root.add_child(modeBar);

        // Compact Metrics Strip: Tiempo de uso + Contexto utilizado (%)
        const metricsRow = new St.BoxLayout({
            style_class: 'agy-metrics-row',
            x_expand: true,
        });

        // Metric 1: Tiempo de uso
        const timeCard = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-metric-card',
            x_expand: true,
        });
        const timeCaption = new St.Label({
            text: 'Tiempo de uso',
            style_class: 'agy-metric-caption',
        });
        this._timeValueLabel = new St.Label({
            text: '0m',
            style_class: 'agy-metric-value',
        });
        this._timeSubLabel = new St.Label({
            text: '0 turnos',
            style_class: 'agy-metric-sub',
        });
        timeCard.add_child(timeCaption);
        timeCard.add_child(this._timeValueLabel);
        timeCard.add_child(this._timeSubLabel);

        // Metric 2: Contexto utilizado (%)
        const ctxCard = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-metric-card',
            x_expand: true,
        });
        const ctxCaption = new St.Label({
            text: 'Contexto usado',
            style_class: 'agy-metric-caption',
        });
        this._ctxValueLabel = new St.Label({
            text: '0%',
            style_class: 'agy-metric-value',
        });
        this._ctxBarFraction = 0;
        this._ctxBarColor = COLORS.cache;
        this._ctxBarCanvas = new St.DrawingArea({
            style_class: 'agy-mini-bar',
            x_expand: true,
        });
        this._ctxBarCanvas.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                drawProgressBar(cr, w, h, this._ctxBarFraction, this._ctxBarColor);
            } finally {
                cr.$dispose();
            }
        });
        this._ctxSubLabel = new St.Label({
            text: '0 / 1M',
            style_class: 'agy-metric-sub',
        });
        ctxCard.add_child(ctxCaption);
        ctxCard.add_child(this._ctxValueLabel);
        ctxCard.add_child(this._ctxBarCanvas);
        ctxCard.add_child(this._ctxSubLabel);

        metricsRow.add_child(timeCard);
        metricsRow.add_child(ctxCard);
        root.add_child(metricsRow);

        // Compact recessed token breakdown card
        const breakdown = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-breakdown-card',
            x_expand: true,
        });

        this._inputRow = this._createLegendRow('Input', 'agy-dot-input');
        this._cacheRow = this._createLegendRow('Caché', 'agy-dot-cache');
        this._outputRow = this._createLegendRow('Output', 'agy-dot-output');

        breakdown.add_child(this._inputRow.actor);
        breakdown.add_child(this._cacheRow.actor);
        breakdown.add_child(this._outputRow.actor);
        root.add_child(breakdown);

        // Quota Card: Remaining %, Used %, Reset countdown & time
        const quotaCard = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-quota-card',
            x_expand: true,
        });

        const quotaHeader = new St.BoxLayout({
            style_class: 'agy-quota-header',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const quotaTitle = new St.Label({
            text: 'Cuota',
            style_class: 'agy-section-title',
            x_expand: true,
        });
        this._quotaGroupLabel = new St.Label({
            text: 'Cargando…',
            style_class: 'agy-quota-group',
        });
        quotaHeader.add_child(quotaTitle);
        quotaHeader.add_child(this._quotaGroupLabel);
        quotaCard.add_child(quotaHeader);

        this._quota5hRow = this._createQuotaRow('5 horas');
        this._quotaWeeklyRow = this._createQuotaRow('Semanal');
        quotaCard.add_child(this._quota5hRow.actor);
        quotaCard.add_child(this._quotaWeeklyRow.actor);
        root.add_child(quotaCard);

        // Footer controls: Top bar mode, Alerts toggle, Terminal-only toggle
        root.add_child(new St.Widget({ style_class: 'agy-divider', x_expand: true }));

        const footerBox = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-footer-box',
            x_expand: true,
        });

        // Top bar metric selector
        const panelModeRow = new St.BoxLayout({
            style_class: 'agy-footer-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const panelModeLabel = new St.Label({
            text: 'Barra superior',
            style_class: 'agy-footer-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const panelModePill = new St.BoxLayout({
            style_class: 'agy-mini-switcher',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._btnPanelTokens = new St.Button({
            label: 'Tokens',
            style_class: 'agy-mini-btn',
            can_focus: true,
        });
        this._btnPanelTokens.connect('clicked', () => this._setPanelMode('tokens'));

        this._btnPanelQuota = new St.Button({
            label: 'Cuota',
            style_class: 'agy-mini-btn',
            can_focus: true,
        });
        this._btnPanelQuota.connect('clicked', () => this._setPanelMode('quota'));

        this._btnPanelBoth = new St.Button({
            label: 'Ambos',
            style_class: 'agy-mini-btn',
            can_focus: true,
        });
        this._btnPanelBoth.connect('clicked', () => this._setPanelMode('both'));

        panelModePill.add_child(this._btnPanelTokens);
        panelModePill.add_child(this._btnPanelQuota);
        panelModePill.add_child(this._btnPanelBoth);
        panelModeRow.add_child(panelModeLabel);
        panelModeRow.add_child(panelModePill);
        footerBox.add_child(panelModeRow);

        // Toggle: Avisos de límite
        const alertsToggle = this._createToggleRow(
            'Avisos de límite',
            () => Boolean(this._config.alertsEnabled),
            () => {
                this._config.alertsEnabled = !this._config.alertsEnabled;
                saveConfig(this._config);
            }
        );
        this._alertsToggleCanvas = alertsToggle.canvas;
        footerBox.add_child(alertsToggle.button);

        // Toggle: Solo con terminal abierta
        const openToggle = this._createToggleRow(
            'Solo con terminal abierta',
            () => Boolean(this._config.onlyWhenOpen),
            () => {
                this._config.onlyWhenOpen = !this._config.onlyWhenOpen;
                saveConfig(this._config);
                this._updateVisibility();
            }
        );
        this._toggleCanvas = openToggle.canvas;
        footerBox.add_child(openToggle.button);

        root.add_child(footerBox);

        cardSection.actor.add_child(root);
        this.menu.addMenuItem(cardSection);

        this._syncModeButtons();
        this._syncPanelModeButtons();
    }

    _createToggleRow(labelText, getValue, onToggle) {
        const row = new St.BoxLayout({
            style_class: 'agy-footer-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: labelText,
            style_class: 'agy-footer-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const canvas = new St.DrawingArea({
            style_class: 'agy-toggle-canvas',
            y_align: Clutter.ActorAlign.CENTER,
        });
        canvas.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                drawToggle(cr, w, h, getValue());
            } finally {
                cr.$dispose();
            }
        });
        row.add_child(label);
        row.add_child(canvas);

        const button = new St.Button({
            style_class: 'agy-footer-btn',
            can_focus: true,
            x_expand: true,
            child: row,
        });
        button.connect('clicked', () => {
            onToggle();
            canvas.queue_repaint();
        });
        return { button, canvas };
    }

    _createLegendRow(labelText, dotClass) {
        const actor = new St.BoxLayout({
            style_class: 'agy-row',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const dot = new St.Widget({
            style_class: `agy-dot ${dotClass}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: labelText,
            style_class: 'agy-row-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const value = new St.Label({
            text: '0',
            style_class: 'agy-row-val',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const pct = new St.Label({
            text: '0%',
            style_class: 'agy-row-pct',
            y_align: Clutter.ActorAlign.CENTER,
        });
        actor.add_child(dot);
        actor.add_child(label);
        actor.add_child(value);
        actor.add_child(pct);
        return { actor, value, pct };
    }

    _createQuotaRow(defaultLabel) {
        const actor = new St.BoxLayout({
            vertical: true,
            style_class: 'agy-quota-item',
            x_expand: true,
        });

        const topRow = new St.BoxLayout({
            style_class: 'agy-quota-top',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: defaultLabel,
            style_class: 'agy-quota-label',
            x_expand: true,
        });
        const reset = new St.Label({
            text: '',
            style_class: 'agy-quota-reset',
        });
        topRow.add_child(label);
        topRow.add_child(reset);

        const state = {
            usedFraction: 0,
            color: COLORS.cache,
        };
        const bar = new St.DrawingArea({
            style_class: 'agy-quota-bar',
            x_expand: true,
        });
        bar.connect('repaint', area => {
            const cr = area.get_context();
            try {
                const [w, h] = area.get_surface_size();
                drawProgressBar(cr, w, h, state.usedFraction, state.color);
            } finally {
                cr.$dispose();
            }
        });

        const bottomRow = new St.BoxLayout({
            style_class: 'agy-quota-bottom',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const usedLabel = new St.Label({
            text: '— usado',
            style_class: 'agy-quota-used',
            x_expand: true,
        });
        const remLabel = new St.Label({
            text: '— restante',
            style_class: 'agy-quota-rem',
        });
        bottomRow.add_child(usedLabel);
        bottomRow.add_child(remLabel);

        actor.add_child(topRow);
        actor.add_child(bar);
        actor.add_child(bottomRow);

        return { actor, label, reset, bar, usedLabel, remLabel, state };
    }

    _setViewMode(mode) {
        if (this._config.viewMode === mode)
            return;
        this._config.viewMode = mode;
        saveConfig(this._config);
        this._syncModeButtons();
        this._render();
    }

    _setPanelMode(mode) {
        if (this._config.panelMode === mode)
            return;
        this._config.panelMode = mode;
        saveConfig(this._config);
        this._syncPanelModeButtons();
        this._renderPanel();
    }

    _syncModeButtons() {
        const isSession = this._config.viewMode === 'session';
        this._btnSession.style_class = isSession ? 'agy-mode-btn agy-mode-btn-active' : 'agy-mode-btn';
        this._btnToday.style_class = !isSession ? 'agy-mode-btn agy-mode-btn-active' : 'agy-mode-btn';
    }

    _syncPanelModeButtons() {
        const m = this._config.panelMode;
        this._btnPanelTokens.style_class = m === 'tokens' ? 'agy-mini-btn agy-mini-btn-active' : 'agy-mini-btn';
        this._btnPanelQuota.style_class = m === 'quota' ? 'agy-mini-btn agy-mini-btn-active' : 'agy-mini-btn';
        this._btnPanelBoth.style_class = m === 'both' ? 'agy-mini-btn agy-mini-btn-active' : 'agy-mini-btn';
    }

    _getActiveStats() {
        if (this._config.viewMode === 'today')
            return this._data.today;
        if (!this._data.terminal_open && this._data.session.total === 0)
            return this._data.today;
        return this._data.session;
    }

    _getActiveQuotaBuckets() {
        if (!this._quota.ok)
            return [];
        const modelRaw = (this._data.session?.model_raw || '').toLowerCase();
        const isThirdParty = modelRaw.includes('claude') || modelRaw.includes('gpt');
        if (isThirdParty && this._quota.other_buckets?.length)
            return this._quota.other_buckets;
        return this._quota.buckets || [];
    }

    _computeAlertSeverity() {
        let level = 0; // 0 = ok, 1 = warn, 2 = crit

        const buckets = this._getActiveQuotaBuckets();
        for (const b of buckets) {
            if (typeof b.remaining !== 'number')
                continue;
            if (b.remaining <= QUOTA_CRIT_REMAINING)
                level = Math.max(level, 2);
            else if (b.remaining <= QUOTA_WARN_REMAINING)
                level = Math.max(level, 1);
        }

        if (this._data.terminal_open) {
            const ctxPct = Number(this._data.session?.context_used_pct) || 0;
            if (ctxPct >= CTX_CRIT_PCT)
                level = Math.max(level, 2);
            else if (ctxPct >= CTX_WARN_PCT)
                level = Math.max(level, 1);
        }

        return level;
    }

    _notify(title, body) {
        if (!this._config.alertsEnabled)
            return;
        try {
            Main.notify(title, body);
        } catch (_e) {
            // Ignore notification failures
        }
    }

    _checkAlerts() {
        const buckets = this._getActiveQuotaBuckets();
        for (const b of buckets) {
            if (typeof b.remaining !== 'number')
                continue;
            const key = b.id || b.window || b.label;
            const prev = this._alertState.quota[key] || 0;
            const remPct = Math.round(b.remaining * 100);
            const usedPct = Math.round((1 - b.remaining) * 100);
            const resetStr = formatResetTime(b.reset_time);
            let resetNote = '';
            if (resetStr === '↻ ahora')
                resetNote = ' Reinicio inminente.';
            else if (resetStr)
                resetNote = ` Reinicio ${resetStr.replace('↻ ', 'en ')}.`;

            if (b.remaining <= QUOTA_CRIT_REMAINING) {
                if (prev < 2) {
                    this._alertState.quota[key] = 2;
                    this._notify(
                        `Antigravity · Cuota ${b.label} crítica`,
                        `Queda ${remPct}% restante (${usedPct}% utilizado).${resetNote}`
                    );
                }
            } else if (b.remaining <= QUOTA_WARN_REMAINING) {
                if (prev < 1) {
                    this._alertState.quota[key] = 1;
                    this._notify(
                        `Antigravity · Cuota ${b.label} baja`,
                        `Queda ${remPct}% restante (${usedPct}% utilizado).${resetNote}`
                    );
                }
            } else if (b.remaining > QUOTA_RESET_REMAINING) {
                this._alertState.quota[key] = 0;
            }
        }

        if (this._data.terminal_open) {
            const ctxPct = Number(this._data.session?.context_used_pct) || 0;
            const prevCtx = this._alertState.context || 0;
            if (ctxPct >= CTX_CRIT_PCT) {
                if (prevCtx < 2) {
                    this._alertState.context = 2;
                    this._notify(
                        `Antigravity · Contexto al ${Math.round(ctxPct)}%`,
                        'La ventana de contexto está casi llena. Usa /compact para liberar espacio.'
                    );
                }
            } else if (ctxPct >= CTX_WARN_PCT) {
                if (prevCtx < 1) {
                    this._alertState.context = 1;
                    this._notify(
                        `Antigravity · Contexto al ${Math.round(ctxPct)}%`,
                        'Has utilizado gran parte del contexto de la sesión. Considera usar /compact.'
                    );
                }
            } else if (ctxPct < CTX_RESET_PCT) {
                this._alertState.context = 0;
            }
        }
    }

    _updateVisibility() {
        this.visible = !this._config.onlyWhenOpen || Boolean(this._data.terminal_open);
    }

    _renderPanel() {
        const stats = this._getActiveStats();
        const total = stats.total || 0;
        const tokText = formatTokens(total);

        const buckets = this._getActiveQuotaBuckets();
        const b5h = buckets.find(b => b.window === '5h') || buckets[0] || null;
        const quotaText = b5h ? `${Math.round(b5h.remaining * 100)}%` : '—';

        if (this._config.panelMode === 'tokens')
            this._panelLabel.text = tokText;
        else if (this._config.panelMode === 'quota')
            this._panelLabel.text = quotaText;
        else
            this._panelLabel.text = b5h ? `${tokText} · ${quotaText}` : tokText;

        const severity = this._computeAlertSeverity();
        if (severity === 2) {
            this._panelBox.style_class = 'agy-panel-box agy-panel-box-crit';
            this._panelLabel.style_class = 'agy-panel-label agy-panel-label-crit';
        } else if (severity === 1) {
            this._panelBox.style_class = 'agy-panel-box agy-panel-box-warn';
            this._panelLabel.style_class = 'agy-panel-label agy-panel-label-warn';
        } else {
            this._panelBox.style_class = 'agy-panel-box';
            this._panelLabel.style_class = 'agy-panel-label';
        }
    }

    _renderQuotaRow(rowWidget, bucket) {
        if (!bucket) {
            rowWidget.actor.visible = false;
            return;
        }
        rowWidget.actor.visible = true;

        const rem = Math.max(0, Math.min(1, Number(bucket.remaining) || 0));
        const used = Math.max(0, Math.min(1, 1 - rem));
        const remPct = Math.round(rem * 100);
        const usedPct = Math.round(used * 100);

        rowWidget.label.text = bucket.label || 'Cuota';
        rowWidget.reset.text = formatResetTime(bucket.reset_time);
        rowWidget.usedLabel.text = `${usedPct}% usado`;
        rowWidget.remLabel.text = `${remPct}% restante`;

        if (rem <= QUOTA_CRIT_REMAINING)
            rowWidget.remLabel.style_class = 'agy-quota-rem agy-text-crit';
        else if (rem <= QUOTA_WARN_REMAINING)
            rowWidget.remLabel.style_class = 'agy-quota-rem agy-text-warn';
        else
            rowWidget.remLabel.style_class = 'agy-quota-rem';

        rowWidget.state.usedFraction = used;
        rowWidget.state.color = quotaColorForRemaining(rem);
        rowWidget.bar.queue_repaint();
    }

    _renderQuota() {
        const buckets = this._getActiveQuotaBuckets();
        if (this._quota.loading && !this._quota.ok) {
            this._quotaGroupLabel.text = 'Cargando…';
            this._quota5hRow.actor.visible = true;
            this._quotaWeeklyRow.actor.visible = false;
            this._quota5hRow.reset.text = '';
            this._quota5hRow.usedLabel.text = '— usado';
            this._quota5hRow.remLabel.text = '— restante';
            this._quota5hRow.state.usedFraction = 0;
            this._quota5hRow.bar.queue_repaint();
            return;
        }

        if (!this._quota.ok || buckets.length === 0) {
            this._quotaGroupLabel.text = 'Sin datos';
            this._quota5hRow.actor.visible = false;
            this._quotaWeeklyRow.actor.visible = false;
            return;
        }

        this._quotaGroupLabel.text = buckets[0].group || 'Gemini';
        const b5h = buckets.find(b => b.window === '5h') || buckets[0] || null;
        const bWeekly = buckets.find(b => b.window === 'weekly') || buckets[1] || null;

        this._renderQuotaRow(this._quota5hRow, b5h);
        this._renderQuotaRow(this._quotaWeeklyRow, bWeekly);
    }

    _render() {
        const stats = this._getActiveStats();
        const total = stats.total || 0;

        this._statusDot.style_class = this._data.terminal_open
            ? 'agy-status-dot agy-status-dot-active'
            : 'agy-status-dot agy-status-dot-idle';

        this._heroTotalLabel.text = formatTokens(total);
        const showingToday = this._config.viewMode === 'today' || (!this._data.terminal_open && this._data.session.total === 0);
        this._heroSubLabel.text = showingToday ? 'tokens hoy' : 'tokens sesión';
        this._heroDonut.queue_repaint();

        // Metrics strip: Tiempo de uso + Contexto utilizado (%)
        this._timeValueLabel.text = formatDuration(stats.duration_sec || 0);
        const turns = stats.turns || 0;
        this._timeSubLabel.text = turns === 1 ? '1 turno' : `${turns} turnos`;

        const ctx = this._data.session?.context || 0;
        const ctxLimit = this._data.session?.context_limit || 1_000_000;
        const ctxPct = Number(this._data.session?.context_used_pct) || 0;
        const ctxPctRounded = ctxPct > 0 && ctxPct < 1 ? '<1%' : `${Math.round(ctxPct)}%`;

        this._ctxValueLabel.text = ctxPctRounded;
        if (ctxPct >= CTX_CRIT_PCT)
            this._ctxValueLabel.style_class = 'agy-metric-value agy-text-crit';
        else if (ctxPct >= CTX_WARN_PCT)
            this._ctxValueLabel.style_class = 'agy-metric-value agy-text-warn';
        else
            this._ctxValueLabel.style_class = 'agy-metric-value';

        this._ctxSubLabel.text = `${formatTokens(ctx)} / ${formatTokens(ctxLimit)}`;
        this._ctxBarFraction = Math.max(0, Math.min(1, ctxPct / 100));
        this._ctxBarColor = contextColorForPct(ctxPct);
        this._ctxBarCanvas.queue_repaint();

        // Token breakdown
        this._inputRow.value.text = formatTokens(stats.input);
        this._inputRow.pct.text = formatPercent(stats.input, total);

        this._cacheRow.value.text = formatTokens(stats.cache);
        this._cacheRow.pct.text = formatPercent(stats.cache, total);

        this._outputRow.value.text = formatTokens(stats.output);
        this._outputRow.pct.text = formatPercent(stats.output, total);

        this._renderQuota();
        this._renderPanel();
        this._checkAlerts();
        this._updateVisibility();
    }

    _fetchLocalStats() {
        if (this._statsPending || this._destroyed)
            return;
        this._statsPending = true;

        try {
            const proc = Gio.Subprocess.new(
                ['python3', this._scriptPath],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    if (!this._destroyed && stdout && stdout.trim()) {
                        this._data = JSON.parse(stdout);
                        this._render();
                    }
                } catch (_e) {
                    // Ignore cancellation or transient parse errors
                } finally {
                    this._statsPending = false;
                }
            });
        } catch (_e) {
            this._statsPending = false;
        }
    }

    _fetchQuota() {
        if (this._quotaPending || this._destroyed)
            return;
        this._quotaPending = true;

        try {
            const proc = Gio.Subprocess.new(
                ['python3', this._scriptPath, '--quota'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [, stdout] = p.communicate_utf8_finish(res);
                    if (!this._destroyed && stdout && stdout.trim()) {
                        const parsed = JSON.parse(stdout);
                        this._quota = {
                            ok: Boolean(parsed.ok),
                            loading: false,
                            buckets: parsed.buckets || [],
                            other_buckets: parsed.other_buckets || [],
                        };
                        this._lastQuotaFetchMs = Date.now();
                        this._renderQuota();
                        this._renderPanel();
                        this._checkAlerts();
                    }
                } catch (_e) {
                    if (!this._destroyed) {
                        this._quota.loading = false;
                        this._renderQuota();
                    }
                } finally {
                    this._quotaPending = false;
                }
            });
        } catch (_e) {
            this._quotaPending = false;
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._pollTimerId) {
            GLib.source_remove(this._pollTimerId);
            this._pollTimerId = null;
        }
        if (this._quotaTimerId) {
            GLib.source_remove(this._quotaTimerId);
            this._quotaTimerId = null;
        }
        if (this._menuOpenSignalId && this.menu) {
            this.menu.disconnect(this._menuOpenSignalId);
            this._menuOpenSignalId = null;
        }
        super.destroy();
    }
});

export default class AntigravityTokensExtension extends Extension {
    enable() {
        this._indicator = new AntigravityTokenIndicator(this.path);
        const pos = this._getPositionBeforeQuickSettings();
        Main.panel.addToStatusArea(this.uuid, this._indicator, pos, 'right');

        this._repositionIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._repositionIdleId = null;
            this._ensureAdjacentToQuickSettings();
            return GLib.SOURCE_REMOVE;
        });
    }

    _getPositionBeforeQuickSettings() {
        const rightBox = Main.panel._rightBox;
        const qs = Main.panel.statusArea.quickSettings;
        if (rightBox && qs && qs.container) {
            const idx = rightBox.get_children().indexOf(qs.container);
            if (idx >= 0)
                return idx;
        }
        return 0;
    }

    _ensureAdjacentToQuickSettings() {
        if (!this._indicator || !this._indicator.container)
            return;
        const rightBox = Main.panel._rightBox;
        const qs = Main.panel.statusArea.quickSettings;
        if (!rightBox || !qs || !qs.container)
            return;
        const children = rightBox.get_children();
        const myIdx = children.indexOf(this._indicator.container);
        const qsIdx = children.indexOf(qs.container);
        if (myIdx >= 0 && qsIdx >= 0 && myIdx !== qsIdx - 1) {
            const targetIdx = myIdx < qsIdx ? qsIdx - 1 : qsIdx;
            rightBox.set_child_at_index(this._indicator.container, targetIdx);
        }
    }

    disable() {
        if (this._repositionIdleId) {
            GLib.source_remove(this._repositionIdleId);
            this._repositionIdleId = null;
        }
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
