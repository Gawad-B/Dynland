// The notch bubble of the bar layout: the Bubble that sits over the notch,
// extended so that several long-lived activities (screen recording, media,
// the prayer countdown) share it as a "stack".
//
// State (all logical, no actors):
//   _members  the stack in the order the extension gave (join order, the
//             recording first): [{id, content}]. A transient shown in the notch
//             is simply a stack of one.
//   _front    id of the member the CLOSED notch shows. `bubble.activity` (what
//             the base class, the extension and AutoHide read) is the front.
//   _page     id of the member whose card is open, null while closed.
//   _pinned   id forced to be the front while it lives (the recording).
//
// Closed (exactly NOTCH_WIDTH x BAR_HEIGHT, whatever the stack): the compact
// rows of all members side by side if their natural widths and the gaps fit
// the notch's inner width, else only the front's row plus, if it still fits,
// a small hint (one tiny dot per member). Open (hover or click): the front's
// card; with several members, page dots and scrolling or a click on a dot
// change the page, and the page showing when the card closes becomes the
// front. Every member keeps its own actors (_shown): an update to one
// member's content rebuilds only that member's compact row and, if it is the
// page on screen, its card; it never rebuilds another member's actors. The
// view changing does rebuild them: a page switch destroys the card left
// behind and builds the new page's, opening destroys the compact rows and
// closing builds them again.
//
// Measuring the natural widths (_fitRow) happens only when content is applied
// (never during a layout pass), on a scale change and from a BEFORE_REDRAW
// later queued when a compact row's own width changes (a clock gaining a
// digit). It reads natural sizes, never allocations, so it cannot feed back
// into itself.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {NOTCH_WIDTH} from './bar.js';
import {Bubble} from './bubble.js';
import {scaleFactor} from './morphBox.js';

const STACK_GAP = 8; // logical px between side-by-side compact rows (and the hint)
const SCROLL_COOLDOWN_MS = 350; // after a step, wheel clicks wait this long
const GESTURE_IDLE_MS = 250; // a touchpad swipe has ended after this long without events
const SCROLL_STEP_DELTA = 1; // smooth scroll units (one wheel click) per step

/**
 * Turns scroll events into page steps: one wheel click or one touchpad swipe
 * is one step (same rules as the island's pages).
 */
class PageScroller {
    constructor() {
        this._cooldownId = 0;
        this._idleId = 0;
        this._spent = false;
        this._accumulated = 0;
    }

    /** @returns {number} -1, +1, or 0 for an event that should not move anything */
    step(event) {
        const step = this._step(event);
        if (step)
            this._startCooldown();
        return step;
    }

    // A touchpad swipe sends a stream of smooth events plus wheel-click copies
    // of them (flagged as emulated); only the first real step of a swipe
    // counts, so the fingers lifting cannot step back.
    _step(event) {
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return 0;

        const direction = event.get_scroll_direction();
        if (direction !== Clutter.ScrollDirection.SMOOTH) {
            if (this._cooldownId)
                return 0;
            switch (direction) {
            case Clutter.ScrollDirection.LEFT:
            case Clutter.ScrollDirection.UP:
                return -1;
            case Clutter.ScrollDirection.RIGHT:
            case Clutter.ScrollDirection.DOWN:
                return 1;
            default:
                return 0;
            }
        }

        // Smooth: a swipe ends with a finish event, or when events stop coming.
        this._restartIdle();
        if (event.get_scroll_finish_flags() !== Clutter.ScrollFinishFlags.NONE) {
            this._endGesture();
            return 0;
        }
        if (this._spent || this._cooldownId)
            return 0;
        const [dx, dy] = event.get_scroll_delta();
        this._accumulated += Math.abs(dx) > Math.abs(dy) ? dx : dy;
        if (Math.abs(this._accumulated) < SCROLL_STEP_DELTA)
            return 0;
        const step = Math.sign(this._accumulated);
        this._accumulated = 0;
        this._spent = true;
        return step;
    }

    _startCooldown() {
        if (this._cooldownId)
            GLib.source_remove(this._cooldownId);
        this._cooldownId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SCROLL_COOLDOWN_MS, () => {
            this._cooldownId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _restartIdle() {
        if (this._idleId)
            GLib.source_remove(this._idleId);
        this._idleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, GESTURE_IDLE_MS, () => {
            this._idleId = 0;
            this._endGesture();
            return GLib.SOURCE_REMOVE;
        });
    }

    _endGesture() {
        this._spent = false;
        this._accumulated = 0;
    }

    destroy() {
        for (const id of [this._cooldownId, this._idleId]) {
            if (id)
                GLib.source_remove(id);
        }
        this._cooldownId = this._idleId = 0;
    }
}

export const NotchBubble = GObject.registerClass(
class NotchBubble extends Bubble {
    /**
     * @param {Gio.Settings} settings Dynland settings
     * @param {Island} island
     * @param {object} deps the Bubble's deps (onActivityError); placement is 'notch'
     */
    constructor(settings, island, deps) {
        super(settings, island, null, {...deps, placement: 'notch'});

        this._members = [];
        this._front = null;
        this._page = null;
        this._pinned = null;
        // id -> {compact, compactContent, card, cardContent}: the actors on
        // screen for a member and the content object they were built from.
        this._shown = new Map();
        this._hintKey = '';
        this._dotsKey = '';
        this._refitLaterId = 0;
        this._scroller = new PageScroller();
        // A click closed the card while the pointer is on it: it stays closed
        // (a member's update does not reopen it) until the pointer leaves.
        this._clickClosed = false;
        // Physical px: the tallest the open card has been since it opened
        // (_withIslandHeight), 0 while closed or with a single page.
        this._openHeight = 0;

        // The compact bin holds one row: every member's compact actor, then the hint.
        this._stackRow = new St.BoxLayout({
            y_align: Clutter.ActorAlign.CENTER,
            style: `spacing: ${STACK_GAP}px;`,
        });
        this._hint = new St.BoxLayout({
            style_class: 'dynland-stack-hint',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._stackRow.add_child(this._hint);
        this._compactBin.set_child(this._stackRow);

        // Under the card, like the island's page dots.
        this._pageDots = new St.BoxLayout({
            style_class: 'dynland-page-dots',
            x_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this.add_child(this._pageDots);
        this._initContainers();
        // Room the open card is given beyond its page's height
        // (_withIslandHeight) goes to the card, so the dots stay at the bottom.
        this._expandedBin.y_expand = true;

        // A click on the page dots (or below them) only turns the page; it
        // must never also toggle the card, whichever gesture sees it first.
        this._clickGesture.connect('may-recognize', () => !this._onDots());
        // Connected after Bubble's handler, which has just toggled the card.
        this._clickGesture.connect('recognize', () => {
            this._clickClosed = this.hover && !this._activityExpanded && this._pages().length > 0;
        });

        this.connect('captured-event', (_actor, event) => this._onCapturedEvent(event));
        this.connect('destroy', () => {
            this._scroller.destroy();
            if (this._refitLaterId)
                global.compositor.get_laters().remove(this._refitLaterId);
            this._refitLaterId = 0;
        });
    }

    // ---- Public

    /**
     * What the stack shows. A single activity (setActivity) is a stack of one.
     *
     * @param {{id: string, content: object}[]} list in stack order (stable:
     *   the order the members joined, a pinned one first)
     * @param {?string} [pinned] id of a member that is the front for as long
     *   as it is in the list (the recording)
     */
    setActivities(list, pinned = null) {
        const pin = pinned && list.some(a => a.id === pinned) ? pinned : null;
        if (pin === this._pinned && list.length === this._members.length &&
            list.every((a, i) => a.id === this._members[i].id && a.content === this._members[i].content))
            return;

        const oldIds = this._members.map(m => m.id);
        const wasShown = oldIds.length > 0;
        const wasOpen = this._activityExpanded;
        this._members = list.map(({id, content}) => ({id, content}));
        this._pinned = pin;

        if (!list.length) {
            this._autoOpen = false;
            this._clickClosed = false;
            this._front = this._page = null;
            this._activity = null;
            this._activityExpanded = false;
            this._syncHold();
            this._popOut();
            return;
        }

        const ids = list.map(a => a.id);
        if (pin)
            this._front = pin;
        else if (!ids.includes(this._front))
            this._front = this._successor(oldIds, ids, this._front);

        // The card stays open on its page when others join or leave; if its
        // member ended, it moves to the (new) front's page without closing.
        // One the user closed with a click stays closed under the pointer.
        const pages = this._pages();
        if (pages.length && !this._clickClosed && (wasOpen || this._autoOpen || this.hover)) {
            if (!pages.some(m => m.id === this._page))
                this._page = pages.some(m => m.id === this._front) ? this._front : pages[0].id;
            this._activityExpanded = true;
        } else {
            this._page = null;
            this._activityExpanded = false;
        }
        this._syncFrontActivity();

        this._render();
        if (!wasShown || !this._wanted || this._poppingOut)
            this._popIn();
        this._syncHold();
    }

    /** @param {?{id: string, content: object}} current */
    setActivity(current) {
        this.setActivities(current ? [current] : []);
    }

    // ---- State

    // The member that follows `front` in the old order and is still there,
    // else the first one.
    _successor(oldIds, ids, front) {
        for (let i = oldIds.indexOf(front) + 1; i < oldIds.length; i++) {
            if (ids.includes(oldIds[i]))
                return oldIds[i];
        }
        return ids[0];
    }

    _syncFrontActivity() {
        const member = this._members.find(m => m.id === this._front);
        // The base class reads `_activity` as what the notch shows (its id, its content).
        this._activity = member ? {id: member.id, content: member.content} : null;
    }

    // Members that have a card.
    _pages() {
        return this._members.filter(m => m.content.expanded);
    }

    _isOpen() {
        return this._activityExpanded && this._page !== null;
    }

    _setActivityExpanded(expanded) {
        const pages = this._pages();
        if (!pages.length)
            expanded = false;
        if (this._activityExpanded === expanded)
            return;
        if (expanded) {
            this._page = pages.some(m => m.id === this._front) ? this._front : pages[0].id;
        } else {
            // The page that was showing becomes the front (a pinned one stays).
            if (!this._pinned && this._page !== null && this._members.some(m => m.id === this._page))
                this._front = this._page;
            this._page = null;
            this._syncFrontActivity();
        }
        this._activityExpanded = expanded;
        this._syncHold();
        this._render();
    }

    _setPage(id) {
        if (!this._isOpen() || id === this._page || !this._pages().some(m => m.id === id))
            return;
        this._page = id;
        this._syncHold();
        this._render();
    }

    _stepPage(step) {
        const pages = this._pages();
        if (pages.length < 2)
            return;
        const at = pages.findIndex(m => m.id === this._page);
        this._setPage(pages[(at + step + pages.length) % pages.length].id);
    }

    _onHover() {
        if (!this.hover)
            this._clickClosed = false;
        if (this._opensItself())
            this._syncHold();
        else
            this._setActivityExpanded(this.hover);
    }

    // The id whose timeout is paused: the card on screen while the pointer is
    // on it (or, for a card that opened itself, while the pointer is on it),
    // nothing otherwise. Idempotent; call after any change of these inputs.
    _syncHold() {
        let want = null;
        if (this._members.length) {
            const on = this._opensItself() ? this.hover : this._activityExpanded;
            if (on)
                want = this._isOpen() ? this._page : this._front;
        }
        if (want === this._heldId)
            return;
        const old = this._heldId;
        this._heldId = want;
        if (old)
            this.emit('activity-hover', old, false);
        if (want)
            this.emit('activity-hover', want, true);
    }

    // Whether the click being recognised is on the page dots row, or below
    // it (the strip under the card that holds the dots).
    _onDots() {
        if (!this._pageDots.visible || !this._isOpen())
            return false;
        const event = this._clickGesture.get_point_event(0);
        if (!event)
            return false;
        const target = global.stage.get_event_actor(event);
        if (target && this._pageDots.contains(target))
            return true;
        const [x, y] = event.get_coords();
        const [ok, , rowY] = this._pageDots.transform_stage_point(x, y);
        return ok && rowY >= 0;
    }

    _onCapturedEvent(event) {
        if (event.type() !== Clutter.EventType.SCROLL || !this._isOpen() || this._pages().length < 2)
            return Clutter.EVENT_PROPAGATE;
        const step = this._scroller.step(event);
        if (step)
            this._stepPage(step);
        return Clutter.EVENT_STOP;
    }

    // ---- MorphBox

    _containers() {
        // Called by the base class's constructor before the dots exist.
        return [this._compactBin, this._expandedBin, this._pageDots].filter(Boolean);
    }

    // Open on several pages, the card never gets shorter than the tallest
    // page it has shown since it opened: a shorter page would pull the
    // bottom edge, and the dot just clicked, out from under the pointer, and
    // the pointer leaving closes the card. Recorded in _applyContent, never
    // in a size request.
    _withIslandHeight([min, nat]) {
        [min, nat] = super._withIslandHeight([min, nat]);
        if (!this._openHeight || !this._isOpen())
            return [min, nat];
        return [Math.max(min, this._openHeight), Math.max(nat, this._openHeight)];
    }

    // The closed notch keeps its size whatever the stack: the compact rows
    // are made to fit (or only the front is shown), never the notch to them.
    _withBareWidth([min, nat]) {
        if (this._members.length > 1 && !this._activityExpanded) {
            const width = NOTCH_WIDTH * scaleFactor();
            return [width, width];
        }
        return super._withBareWidth([min, nat]);
    }

    // A change of members while closed or of page while open fades the
    // content (MorphBox); an update to a member's content under the same
    // key swaps in place.
    _stateKey() {
        if (!this._members.length)
            return 'none';
        if (this._isOpen())
            return `open|${this._page}`;
        return `closed|${this._members.map(m => m.id).join(',')}|${this._front}`;
    }

    // The page dots stay put while the card changes page, and the compact
    // bin while the closed stack changes: only the rows that arrive or leave
    // fade (_parts), the ones that stay do not blink.
    _visibleIn(key) {
        if (key.startsWith('closed|'))
            return [this._compactBin];
        return key.startsWith('open|') && this._pages().length > 1 ? [this._pageDots] : [];
    }

    _parts() {
        // Called by the base class before the rows and the hint exist.
        const rows = [...this._shown?.values() ?? []].map(rec => rec.compact).filter(Boolean);
        return this._hint ? [...rows, this._hint] : rows;
    }

    // Called with the members already those of the state being entered: the
    // rows of members that leave are the ones not in it.
    _partsVisibleIn(_key) {
        const ids = new Set(this._members.map(m => m.id));
        const rows = [...this._shown].filter(([id, rec]) => rec.compact && ids.has(id))
            .map(([, rec]) => rec.compact);
        return [...rows, this._hint];
    }

    _applyContent() {
        const open = this._isOpen();
        const ids = new Set(this._members.map(m => m.id));
        for (const [id, rec] of this._shown) {
            if (!ids.has(id)) {
                rec.compact?.destroy();
                rec.card?.destroy();
                this._shown.delete(id);
            }
        }

        let index = 0;
        for (const member of this._members) {
            let rec = this._shown.get(member.id);
            if (!rec) {
                rec = {compact: null, compactContent: null, card: null, cardContent: null};
                this._shown.set(member.id, rec);
            }

            // The compact row exists while closed, the card only for the open page;
            // one is rebuilt only when its member's content object changed.
            if (open) {
                rec.compact?.destroy();
                rec.compact = null;
            } else if (!rec.compact || rec.compactContent !== member.content) {
                rec.compact?.destroy();
                rec.compact = this._build(member, false);
                rec.compactContent = member.content;
            }
            if (rec.compact) {
                if (rec.compact.get_parent() !== this._stackRow)
                    this._stackRow.insert_child_at_index(rec.compact, index);
                else if (this._stackRow.get_child_at_index(index) !== rec.compact)
                    this._stackRow.set_child_at_index(rec.compact, index);
                index++;
            }

            if (open && member.id === this._page) {
                if (!rec.card || rec.cardContent !== member.content) {
                    rec.card?.destroy();
                    rec.card = this._build(member, true);
                    rec.cardContent = member.content;
                    if (rec.card)
                        this._expandedBin.set_child(rec.card);
                }
            } else if (rec.card) {
                rec.card.destroy();
                rec.card = null;
            }
        }

        this._compactBin.visible = !open;
        this._expandedBin.visible = open;
        this._setStyleClass('dynland-activity-expanded', open);
        this._syncDots(open);
        if (!open) {
            this._syncHint();
            this._fitRow();
        }
        this._syncBare();
        // See _withIslandHeight.
        this._openHeight = open && this._pages().length > 1
            ? Math.max(this._openHeight, this._naturalSize()[1]) : 0;
    }

    // A member's factory may throw, or return something that is not an
    // actor: report it (the extension turns that activity off) and show
    // nothing for it, so the other members are still placed.
    _build(member, card) {
        let actor = null;
        try {
            actor = card ? member.content.expanded() : member.content.compact();
            if (!(actor instanceof Clutter.Actor))
                throw new Error(`${card ? 'expanded' : 'compact'}() returned ${actor}, not an actor`);
        } catch (e) {
            this._reportActivityError(member.id, e);
            return null;
        }
        if (!card) {
            actor.y_align = Clutter.ActorAlign.CENTER;
            // A row that changes width by itself (a clock gaining a digit).
            actor.connect('notify::width', () => this._queueRefit());
        }
        return actor;
    }

    // One dot per page under the card (several pages only). The dots are
    // rebuilt only when the pages change; a page change only moves the
    // highlight, so a dot is never destroyed under the click that turned it.
    _syncDots(open) {
        const pages = this._pages();
        const show = open && pages.length > 1;
        const key = show ? pages.map(m => m.id).join('|') : '';
        if (key !== this._dotsKey) {
            for (const dot of this._pageDots.get_children())
                dot.destroy();
            for (const {id} of show ? pages : []) {
                const dot = new St.Button({style_class: 'dynland-page-dot', can_focus: true});
                dot.connect('clicked', () => this._setPage(id));
                this._pageDots.add_child(dot);
            }
            this._dotsKey = key;
        }
        if (show)
            this._pageDots.get_children().forEach((dot, i) => (dot.checked = pages[i].id === this._page));
        this._pageDots.visible = show;
    }

    // Tiny dots, one per member, the front's lit; shown only when the rows
    // do not all fit and there is room (_fitRow).
    _syncHint() {
        const key = this._members.length > 1 ? `${this._members.map(m => m.id).join(',')}|${this._front}` : '';
        if (key === this._hintKey)
            return;
        this._hintKey = key;
        for (const dot of this._hint.get_children())
            dot.destroy();
        if (!key)
            return;
        for (const member of this._members) {
            this._hint.add_child(new St.Widget({
                style_class: member.id === this._front
                    ? 'dynland-stack-hint-dot dynland-stack-hint-front' : 'dynland-stack-hint-dot',
            }));
        }
    }

    // The room a row has inside the closed notch, in physical px.
    _rowWidth() {
        return NOTCH_WIDTH * scaleFactor() -
            this.get_theme_node().get_horizontal_padding() -
            this._compactBin.get_theme_node().get_horizontal_padding();
    }

    // Closed: all compact rows side by side if their natural widths (plus
    // the gaps) fit the notch, else only the front's, plus the hint when it
    // fits next to it. Only visibility changes; the notch's size never does.
    _fitRow() {
        if (!this._live() || this._isOpen())
            return;
        const rows = this._members
            .map(m => ({id: m.id, actor: this._shown.get(m.id)?.compact}))
            .filter(r => r.actor);
        if (!rows.length) {
            this._setVisible(this._hint, false);
            return;
        }
        const gap = STACK_GAP * scaleFactor();
        const room = this._rowWidth() + 0.5;
        const widthOf = actor => actor.get_preferred_width(-1)[1];
        const all = rows.length < 2 ||
            rows.reduce((sum, r) => sum + widthOf(r.actor), 0) + gap * (rows.length - 1) <= room;
        const front = rows.find(r => r.id === this._front) ?? rows[0];
        const hint = !all && this._hint.get_n_children() > 0 &&
            widthOf(front.actor) + gap + widthOf(this._hint) <= room;
        for (const r of rows)
            this._setVisible(r.actor, all || r === front);
        this._setVisible(this._hint, hint);
    }

    _setVisible(actor, visible) {
        if (actor.visible !== visible)
            actor.visible = visible;
    }

    _queueRefit() {
        if (this._refitLaterId || !this._live())
            return;
        this._refitLaterId = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._refitLaterId = 0;
            // A pending fade-out fits when its content swaps in.
            if (this._live() && !this._pending)
                this._fitRow();
            return GLib.SOURCE_REMOVE;
        });
    }

    // The scale changed: the rows' widths and the notch's inner width did too.
    _onScale() {
        super._onScale();
        // In the old scale's pixels; the next page change measures afresh.
        this._openHeight = 0;
        this._fitRow();
    }
});
