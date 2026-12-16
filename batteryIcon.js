// The bar's battery item with the charge written inside the battery, like the
// macOS menu bar's "show percentage": BatteryGlyph draws it with Cairo and
// Pango, BatteryMonitor reads the charge from UPower's display device.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import PangoCairo from 'gi://PangoCairo';
import St from 'gi://St';

// The drawing's own coordinate space: 28 x 14, a 25 x 14 body and a 2 px
// terminal nub. The actor's size comes from stylesheet.css (28 x 14 logical px,
// which St multiplies by the scale factor but not by text scaling), and
// vfunc_repaint scales this space onto whatever surface it gets.
const WIDTH = 28;
const HEIGHT = 14;
const BODY_WIDTH = 25;
const BODY_RADIUS = 3.5;
const NUB_X = 26;
const NUB_WIDTH = 2;
const NUB_HEIGHT = 5;

const BOLT_WIDTH = 5;
const BOLT_HEIGHT = 9;
const BOLT_GAP = 1.5;
const BODY_PADDING = 2;
// Digit sizes (absolute px) tried from the largest; with a bolt, never below 8.
const TEXT_SIZES = [10, 9, 8, 7];
const MIN_SIZE_WITH_BOLT = 8;

const REST_ALPHA = 0.35;
const NUB_ALPHA = 0.5;
const CHARGING_COLOR = [0x34, 0xc7, 0x59];
const LOW_COLOR = [0xff, 0x3b, 0x30];
const LOW_LEVEL = 20;
const DARK_TEXT = [0, 0, 0, 0.85];
const LIGHT_TEXT = [1, 1, 1, 0.95];
// Light digits over the faint part get a thin dark edge (one device pixel wide,
// half of it hidden under the digit) so they hold on a bright wallpaper.
const EDGE_COLOR = [0, 0, 0, 0.55];

// WCAG relative luminance of an sRGB colour with 0..1 channels.
function luminance([r, g, b]) {
    const lin = v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

// Black or white digits, whichever contrasts more with `fill` (0..1 channels).
function textOn(fill) {
    const l = luminance(fill);
    return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? DARK_TEXT : LIGHT_TEXT;
}

function roundedRect(cr, x, y, w, h, r) {
    cr.newSubPath();
    cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
    cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
    cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
    cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
    cr.closePath();
}

function boltPath(cr, x, y) {
    cr.newPath();
    cr.moveTo(x + 3.4, y);
    cr.lineTo(x, y + 5.2);
    cr.lineTo(x + 2.2, y + 5.2);
    cr.lineTo(x + 1.6, y + BOLT_HEIGHT);
    cr.lineTo(x + BOLT_WIDTH, y + 3.4);
    cr.lineTo(x + 2.8, y + 3.4);
    cr.closePath();
}

// A horizontal battery, 28 x 14 logical px, with the charge in digits inside.
// The body is filled over the charged part and faintly over the rest. The fill
// is green with a bolt only while UPower says CHARGING; red at 20 % or less
// when not charging; otherwise the bar's text colour (also when fully charged
// or plugged in but held by a charge threshold). The digits are drawn twice,
// each time clipped to one part, so they contrast with what lies under them:
// dark on the solid fill, the text colour (with a thin dark edge) on the faint
// part.
export const BatteryGlyph = GObject.registerClass(
class BatteryGlyph extends St.DrawingArea {
    _init() {
        super._init({
            // Size from the stylesheet, so St applies the scale factor.
            style_class: 'dynland-battery-glyph',
            x_expand: false,
            y_expand: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._percentage = 0;
        this._charging = false;
        // A scale-factor or text-scale change re-creates the theme: redraw.
        const context = St.ThemeContext.get_for_stage(global.stage);
        context.connectObject(
            'changed', () => this.queue_repaint(),
            'notify::scale-factor', () => this.queue_repaint(), this);
    }

    /**
     * @param {number} percentage charge, 0 to 100
     * @param {boolean} charging whether it draws the charging look
     */
    update(percentage, charging) {
        const value = Math.max(0, Math.min(100, Math.round(Number(percentage) || 0)));
        charging = !!charging;
        if (value === this._percentage && charging === this._charging)
            return;
        this._percentage = value;
        this._charging = charging;
        this.queue_repaint();
    }

    vfunc_style_changed() {
        super.vfunc_style_changed();
        this.queue_repaint();
    }

    // Digits (and the bolt) as one centred group; draws nothing else.
    _layoutContent(cr, font, text, withBolt) {
        const make = size => {
            const layout = PangoCairo.create_layout(cr);
            const description = font.copy();
            description.set_weight(Pango.Weight.BOLD);
            description.set_absolute_size(size * Pango.SCALE);
            layout.set_font_description(description);
            layout.set_text(text, -1);
            // Unrounded ink box, in the 28 x 14 space.
            const [ink] = layout.get_extents();
            return {
                layout,
                ink: {
                    x: ink.x / Pango.SCALE, y: ink.y / Pango.SCALE,
                    width: ink.width / Pango.SCALE, height: ink.height / Pango.SCALE,
                },
            };
        };
        const room = BODY_WIDTH - 2 * BODY_PADDING;
        const extra = BOLT_WIDTH + BOLT_GAP;
        for (const bolt of withBolt ? [true, false] : [false]) {
            for (const size of TEXT_SIZES) {
                if (bolt && size < MIN_SIZE_WITH_BOLT)
                    break;
                const made = make(size);
                if (made.ink.width + (bolt ? extra : 0) <= room || size === TEXT_SIZES[TEXT_SIZES.length - 1])
                    return {...made, bolt, total: made.ink.width + (bolt ? extra : 0)};
            }
        }
        return null;
    }

    vfunc_repaint() {
        const cr = this.get_context();
        try {
            this._paint(cr);
        } finally {
            cr.$dispose();
        }
    }

    _paint(cr) {
        // Draw in the 28 x 14 space whatever the surface size (logical px,
        // already multiplied by St's scale factor); the font is in the same
        // space, so the digits grow with the rest.
        const [w, h] = this.get_surface_size();
        if (!w || !h)
            return;
        cr.scale(w / WIDTH, h / HEIGHT);
        // Device pixels per unit of the 28 x 14 space: our scale times the
        // surface's device scale (St's resource scale, which userToDevice
        // leaves out); positions rounded with it land on whole device pixels.
        const [deviceScale] = cr.getTarget().getDeviceScale();
        const s = cr.userToDeviceDistance(1, 0)[0] * (deviceScale || 1);
        const snap = v => Math.round(v * s) / s;

        const node = this.get_theme_node();
        const fg = node.get_foreground_color();
        const rgb = [fg.red / 255, fg.green / 255, fg.blue / 255];
        const fgAlpha = fg.alpha / 255;

        const low = !this._charging && this._percentage <= LOW_LEVEL;
        const fillRgb = this._charging ? CHARGING_COLOR.map(v => v / 255)
            : low ? LOW_COLOR.map(v => v / 255) : rgb;
        const fillEnd = BODY_WIDTH * this._percentage / 100;

        // Body: faint everywhere, solid over the charged part (left to right).
        cr.save();
        roundedRect(cr, 0, 0, BODY_WIDTH, HEIGHT, BODY_RADIUS);
        cr.clip();
        cr.setSourceRGBA(...rgb, REST_ALPHA * fgAlpha);
        cr.rectangle(0, 0, BODY_WIDTH, HEIGHT);
        cr.fill();
        if (fillEnd > 0) {
            cr.setSourceRGBA(...fillRgb, this._charging || low ? 1 : fgAlpha);
            cr.rectangle(0, 0, fillEnd, HEIGHT);
            cr.fill();
        }
        cr.restore();

        cr.setSourceRGBA(...rgb, NUB_ALPHA * fgAlpha);
        roundedRect(cr, NUB_X, (HEIGHT - NUB_HEIGHT) / 2, NUB_WIDTH, NUB_HEIGHT, 1);
        cr.fill();

        const content = this._layoutContent(cr, node.get_font(), String(this._percentage), this._charging);
        if (!content)
            return;
        const {layout, ink, bolt, total} = content;
        // Glyph origins and the bolt on whole device pixels, so they stay
        // sharp; each moves by at most half a device pixel from the centre.
        const left = (BODY_WIDTH - total) / 2;
        const boltX = snap(left);
        const boltY = snap((HEIGHT - BOLT_HEIGHT) / 2);
        const textX = snap(left + (bolt ? BOLT_WIDTH + BOLT_GAP : 0) - ink.x);
        const textY = snap(HEIGHT / 2 - (ink.y + ink.height / 2));
        const paint = (color, edge) => {
            if (edge) {
                // Stroke the outlines first; the fill on top hides the inner
                // half, leaving half a device pixel of dark around the shape.
                cr.setSourceRGBA(...EDGE_COLOR);
                cr.setLineWidth(1 / s);
                cr.newPath();
                if (bolt)
                    boltPath(cr, boltX, boltY);
                cr.moveTo(textX, textY);
                PangoCairo.layout_path(cr, layout);
                cr.stroke();
            }
            cr.setSourceRGBA(color[0], color[1], color[2], color[3]);
            if (bolt) {
                boltPath(cr, boltX, boltY);
                cr.fill();
            }
            cr.moveTo(textX, textY);
            PangoCairo.show_layout(cr, layout);
        };
        // Over the solid fill: dark (or light on a dark fill).
        if (fillEnd > 0) {
            cr.save();
            cr.rectangle(0, 0, fillEnd, HEIGHT);
            cr.clip();
            paint(textOn(fillRgb), false);
            cr.restore();
        }
        // Over the faint rest: the bar's text colour, edged in dark when that
        // colour is light (a dark edge does nothing for dark digits).
        if (fillEnd < BODY_WIDTH) {
            cr.save();
            cr.rectangle(fillEnd, 0, BODY_WIDTH - fillEnd, HEIGHT);
            cr.clip();
            paint([...rgb, fgAlpha], textOn(rgb) === DARK_TEXT);
            cr.restore();
        }
    }
});

const UPOWER = 'org.freedesktop.UPower';
const DISPLAY_DEVICE = '/org/freedesktop/UPower/devices/DisplayDevice';
const DEVICE_IFACE = 'org.freedesktop.UPower.Device';
const TYPE_BATTERY = 2;
// UPower's Device.State.
const STATE_CHARGING = 1;

// The last reading any monitor got, {present, percentage, charging}, or null
// before the first one. A new monitor (each bar rebuild makes one) starts from
// it, so the item shows the glyph at once instead of the mirrored icon for one
// D-Bus round trip; the monitor's own reading replaces it when it arrives.
let lastKnown = null;

// Charge and charging state from UPower's display device, through a proxy of
// our own (nothing of GNOME's private fields). start() creates it, stop()
// cancels a creation still running, drops the signal and the proxy.
export class BatteryMonitor {
    /** @param {() => void} onChanged called when what it reports may have changed */
    constructor(onChanged) {
        this._onChanged = onChanged;
        this._cancellable = null;
        this._proxy = null;
        this.present = lastKnown?.present ?? false;
        this.percentage = lastKnown?.percentage ?? 0;
        this.charging = lastKnown?.charging ?? false;
    }

    start() {
        if (this._cancellable)
            return;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            UPOWER, DISPLAY_DEVICE, DEVICE_IFACE, cancellable, (_source, result) => {
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    console.warn(`Dynland: no UPower display device: ${e.message}`);
                    if (this._cancellable !== cancellable)
                        return;
                    // Free the way for a later start() to try again; until
                    // then nothing is known, so the item shows its mirrors
                    // (not a cached glyph).
                    this._cancellable = null;
                    lastKnown = null;
                    this.present = false;
                    this._onChanged();
                    return;
                }
                if (this._cancellable !== cancellable || cancellable.is_cancelled())
                    return;
                this._proxy = proxy;
                proxy.connectObject('g-properties-changed', () => this._read(), this);
                this._read();
            });
    }

    stop() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._proxy?.disconnectObject(this);
        this._proxy = null;
        this.present = false;
    }

    // "Charging" (green fill and bolt) is UPower's CHARGING state only.
    // FULLY_CHARGED and PENDING_CHARGE (on AC but held by a charge threshold)
    // are not charging and draw the plain look. Every reading, "not present"
    // included, replaces the cached one.
    _read() {
        const proxy = this._proxy;
        if (!proxy)
            return;
        const get = name => proxy.get_cached_property(name)?.deepUnpack();
        const state = get('State');
        this.present = get('IsPresent') === true && get('Type') === TYPE_BATTERY;
        this.percentage = Math.round(get('Percentage') ?? 0);
        this.charging = state === STATE_CHARGING;
        lastKnown = {present: this.present, percentage: this.percentage, charging: this.charging};
        this._onChanged();
    }
}
