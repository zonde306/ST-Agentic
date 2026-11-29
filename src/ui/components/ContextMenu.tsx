import {
    type ComponentChildren,
    Fragment,
    createContext,
    render,
    type TargetedMouseEvent,
    type TargetedPointerEvent,
} from 'preact';
import {
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'preact/hooks';
import { IconCheck } from './Icons';

export interface ContextMenuItem {
    id: string;
    label: string;
    description?: string;
    icon?: ComponentChildren;
    badge?: string;
    checked?: boolean;
    danger?: boolean;
    disabled?: boolean;
    title?: string;
    /** Render a hairline divider above this item. */
    separatorBefore?: boolean;
    /** Optional section header rendered above this item (implies visual separation). */
    sectionLabel?: string;
    onSelect: () => void;
}

export interface ContextMenuRequest {
    x: number;
    y: number;
    ariaLabel: string;
    headerLabel?: string;
    items: readonly ContextMenuItem[];
    anchorEl?: HTMLElement | null;
    onClose?: () => void;
}

export interface ContextMenuDescriptor {
    ariaLabel: string;
    headerLabel?: string;
    items: readonly ContextMenuItem[];
    onClose?: () => void;
}

export interface ContextMenuTriggerOptions {
    disabled?: boolean;
    /** Allow opening context menu on `<select>` elements (e.g. header quick selectors). */
    allowOnSelect?: boolean;
    /** Allow opening even when right-clicking a nested `<button>` / link inside the trigger container. */
    allowNestedControls?: boolean;
    /** Long-press hold duration in ms for touch/pen pointers (default 460). */
    longPressMs?: number;
}

export interface ContextMenuTriggerProps {
    'data-ag-ctx-trigger': 'true';
    onContextMenu: (event: TargetedMouseEvent<HTMLElement>) => void;
    onPointerDown: (event: TargetedPointerEvent<HTMLElement>) => void;
    onPointerMove: (event: TargetedPointerEvent<HTMLElement>) => void;
    onPointerUp: (event: TargetedPointerEvent<HTMLElement>) => void;
    onPointerCancel: (event: TargetedPointerEvent<HTMLElement>) => void;
}

interface ContextMenuActionsValue {
    openMenu: (request: ContextMenuRequest) => void;
    closeMenu: () => void;
}

const ContextMenuActionsContext = createContext<ContextMenuActionsValue | null>(null);
const ContextMenuStateContext = createContext<ContextMenuRequest | null>(null);

const LONG_PRESS_DEFAULT_MS = 460;
const LONG_PRESS_MOVE_TOLERANCE_PX = 8;
const POST_LONG_PRESS_SUPPRESS_MS = 650;

let activeFallbackCloser: (() => void) | null = null;

function isEditableOrNativeMenuTarget(
    target: EventTarget | null,
    options?: ContextMenuTriggerOptions,
): boolean {
    if (!(target instanceof Element)) {
        return false;
    }
    if (target.closest('.ag-ctx-menu')) {
        return true;
    }
    const tag = target.tagName.toUpperCase();
    if (tag === 'TEXTAREA') {
        return true;
    }
    if (tag === 'INPUT') {
        const inputType = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
        if (
            inputType !== 'checkbox'
            && inputType !== 'radio'
            && inputType !== 'button'
            && inputType !== 'submit'
            && inputType !== 'reset'
        ) {
            return true;
        }
    }
    if (tag === 'SELECT' && !options?.allowOnSelect) {
        return true;
    }
    if ((target as HTMLElement).isContentEditable || target.closest('[contenteditable="true"]')) {
        return true;
    }
    if (target.closest('.ag-code-surface')) {
        return true;
    }
    return false;
}

function hasNonEmptySelection(rootNode?: Node | null): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    try {
        if (
            rootNode
            && typeof ShadowRoot !== 'undefined'
            && rootNode instanceof ShadowRoot
            && typeof (rootNode as ShadowRoot & { getSelection?: () => Selection | null }).getSelection === 'function'
        ) {
            const shadowSel = (rootNode as ShadowRoot & { getSelection: () => Selection | null }).getSelection();
            if (shadowSel && shadowSel.toString().trim().length > 0) {
                return true;
            }
        }
        const winSel = window.getSelection?.();
        return Boolean(winSel && winSel.toString().trim().length > 0);
    } catch {
        return false;
    }
}

function isNestedContextTrigger(eventTarget: EventTarget | null, currentTarget: EventTarget | null): boolean {
    if (!(eventTarget instanceof Element) || !(currentTarget instanceof Element)) {
        return false;
    }
    const closestTrigger = eventTarget.closest('[data-ag-ctx-trigger="true"]');
    return Boolean(closestTrigger && closestTrigger !== currentTarget);
}

function isInsideNestedInteractiveControl(
    eventTarget: EventTarget | null,
    currentTarget: EventTarget | null,
    options?: ContextMenuTriggerOptions,
): boolean {
    if (options?.allowNestedControls) {
        return false;
    }
    if (!(eventTarget instanceof Element) || !(currentTarget instanceof Element)) {
        return false;
    }
    const interactive = eventTarget.closest('button, a, input, textarea, select, [role="button"]');
    if (!interactive) {
        return false;
    }
    return interactive !== currentTarget;
}

function isEventInsideMenu(event: Event, menuEl: HTMLElement | null): boolean {
    if (!menuEl) {
        return false;
    }
    if (typeof event.composedPath === 'function') {
        const path = event.composedPath();
        if (path.length > 0) {
            return path.includes(menuEl);
        }
    }
    return event.target instanceof Node ? menuEl.contains(event.target) : false;
}

function resolveAnchorFallbackCoords(anchorEl: HTMLElement | null | undefined): { x: number; y: number } {
    if (!anchorEl) {
        return { x: 16, y: 16 };
    }
    const rect = anchorEl.getBoundingClientRect();
    return {
        x: rect.left + Math.min(24, Math.max(8, rect.width / 2)),
        y: rect.bottom + 4,
    };
}

export interface ContextMenuFloatingProps {
    request: ContextMenuRequest;
    onClose: () => void;
}

/**
 * In-place floating context menu rendered inside the active ShadowRoot.
 * Uses fixed-position containing-block origin probing so coordinates stay clamped
 * inside `visualViewport` even under `<dialog>` Top Layer or `backdrop-filter`.
 */
export function ContextMenuFloating({ request, onClose }: ContextMenuFloatingProps) {
    const menuRef = useRef<HTMLDivElement | null>(null);
    const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

    const updatePosition = useCallback(() => {
        if (typeof window === 'undefined') {
            return;
        }
        const menu = menuRef.current;
        if (!menu) {
            return;
        }

        const prevPosition = menu.style.position;
        const prevTop = menu.style.top;
        const prevLeft = menu.style.left;
        const prevRight = menu.style.right;
        menu.style.position = 'fixed';
        menu.style.top = '0px';
        menu.style.left = '0px';
        menu.style.right = 'auto';

        const probeRect = menu.getBoundingClientRect();
        const cbLeft = probeRect.left;
        const cbTop = probeRect.top;
        const menuWidth = probeRect.width;
        const menuHeight = probeRect.height;

        const viewportWidth = Math.min(
            window.innerWidth,
            window.visualViewport?.width ?? window.innerWidth,
        );
        const viewportHeight = Math.min(
            window.innerHeight,
            window.visualViewport?.height ?? window.innerHeight,
        );
        const margin = 8;

        const effectiveWidth = Math.min(menuWidth, Math.max(0, viewportWidth - margin * 2));
        const effectiveHeight = Math.min(menuHeight, Math.max(0, viewportHeight - margin * 2));

        let preferredX = request.x;
        if (preferredX + effectiveWidth > viewportWidth - margin) {
            const flippedX = request.x - effectiveWidth;
            preferredX = flippedX >= margin ? flippedX : viewportWidth - effectiveWidth - margin;
        }
        const maxX = Math.max(margin, viewportWidth - effectiveWidth - margin);
        const clampedX = Math.min(Math.max(preferredX, margin), maxX);

        let preferredY = request.y;
        if (preferredY + effectiveHeight > viewportHeight - margin) {
            const flippedY = request.y - effectiveHeight;
            preferredY = flippedY >= margin ? flippedY : viewportHeight - effectiveHeight - margin;
        }
        const maxY = Math.max(margin, viewportHeight - effectiveHeight - margin);
        const clampedY = Math.min(Math.max(preferredY, margin), maxY);

        menu.style.position = prevPosition;
        menu.style.top = prevTop;
        menu.style.left = prevLeft;
        menu.style.right = prevRight;

        const nextTop = Math.round(clampedY - cbTop);
        const nextLeft = Math.round(clampedX - cbLeft);
        setPos((prev) =>
            prev && prev.top === nextTop && prev.left === nextLeft
                ? prev
                : { top: nextTop, left: nextLeft },
        );
    }, [request.x, request.y]);

    useLayoutEffect(() => {
        updatePosition();
        const menu = menuRef.current;
        const rootNode = menu?.getRootNode?.();
        const shadowRoot =
            typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode : null;

        const onViewportChange = () => updatePosition();
        window.addEventListener('resize', onViewportChange);
        window.visualViewport?.addEventListener('resize', onViewportChange);

        return () => {
            window.removeEventListener('resize', onViewportChange);
            window.visualViewport?.removeEventListener('resize', onViewportChange);
            void shadowRoot;
        };
    }, [request, updatePosition]);

    useEffect(() => {
        const anchor = request.anchorEl;
        if (anchor) {
            anchor.setAttribute('data-context-open', 'true');
        }
        return () => {
            if (anchor) {
                anchor.removeAttribute('data-context-open');
            }
        };
    }, [request.anchorEl]);

    useEffect(() => {
        const menu = menuRef.current;
        if (!menu) {
            return;
        }
        const rootNode = menu.getRootNode?.();
        const shadowRoot =
            typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot ? rootNode : null;

        // Focus first enabled item for keyboard accessibility (without scrolling view).
        const firstEnabled = menu.querySelector<HTMLButtonElement>(
            'button.ag-ctx-menu-item:not(:disabled)',
        );
        try {
            firstEnabled?.focus({ preventScroll: true });
        } catch {
            // Ignore focus failures in synthetic DOM environments.
        }

        const closeIfOutside = (event: Event) => {
            if (!isEventInsideMenu(event, menuRef.current)) {
                onClose();
            }
        };

        const closeOnExternalScroll = (event: Event) => {
            if (!isEventInsideMenu(event, menuRef.current)) {
                onClose();
            }
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                try {
                    request.anchorEl?.focus({ preventScroll: true });
                } catch {
                    // Ignore focus failures.
                }
                return;
            }

            if (
                event.key === 'ArrowDown'
                || event.key === 'ArrowUp'
                || event.key === 'Home'
                || event.key === 'End'
            ) {
                const items = Array.from(
                    menu.querySelectorAll<HTMLButtonElement>('button.ag-ctx-menu-item:not(:disabled)'),
                );
                if (items.length === 0) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                const activeEl = shadowRoot?.activeElement ?? document.activeElement;
                const currentIdx = items.findIndex((el) => el === activeEl);
                let nextIdx = 0;
                if (event.key === 'Home') {
                    nextIdx = 0;
                } else if (event.key === 'End') {
                    nextIdx = items.length - 1;
                } else if (event.key === 'ArrowDown') {
                    nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
                } else {
                    nextIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
                }
                items[nextIdx]?.focus();
            }
        };

        const onResize = () => onClose();

        window.addEventListener('pointerdown', closeIfOutside, true);
        window.addEventListener('mousedown', closeIfOutside, true);
        window.addEventListener('click', closeIfOutside, true);
        window.addEventListener('contextmenu', closeIfOutside, true);
        window.addEventListener('scroll', closeOnExternalScroll, true);
        window.addEventListener('resize', onResize);
        window.addEventListener('keydown', onKeyDown, true);

        if (shadowRoot) {
            shadowRoot.addEventListener('pointerdown', closeIfOutside, true);
            shadowRoot.addEventListener('mousedown', closeIfOutside, true);
            shadowRoot.addEventListener('click', closeIfOutside, true);
            shadowRoot.addEventListener('contextmenu', closeIfOutside, true);
            shadowRoot.addEventListener('scroll', closeOnExternalScroll, true);
            shadowRoot.addEventListener('keydown', onKeyDown as EventListener, true);
        }

        return () => {
            window.removeEventListener('pointerdown', closeIfOutside, true);
            window.removeEventListener('mousedown', closeIfOutside, true);
            window.removeEventListener('click', closeIfOutside, true);
            window.removeEventListener('contextmenu', closeIfOutside, true);
            window.removeEventListener('scroll', closeOnExternalScroll, true);
            window.removeEventListener('resize', onResize);
            window.removeEventListener('keydown', onKeyDown, true);
            if (shadowRoot) {
                shadowRoot.removeEventListener('pointerdown', closeIfOutside, true);
                shadowRoot.removeEventListener('mousedown', closeIfOutside, true);
                shadowRoot.removeEventListener('click', closeIfOutside, true);
                shadowRoot.removeEventListener('contextmenu', closeIfOutside, true);
                shadowRoot.removeEventListener('scroll', closeOnExternalScroll, true);
                shadowRoot.removeEventListener('keydown', onKeyDown as EventListener, true);
            }
        };
    }, [onClose, request]);

    const handleSelectItem = (item: ContextMenuItem) => {
        if (item.disabled) {
            return;
        }
        onClose();
        item.onSelect();
    };

    return (
        <div
            ref={menuRef}
            class="ag-ctx-menu ag-thin-scroll"
            role="menu"
            aria-label={request.ariaLabel}
            data-context-menu="true"
            style={
                pos
                    ? { top: `${pos.top}px`, left: `${pos.left}px` }
                    : { top: `${Math.round(request.y)}px`, left: `${Math.round(request.x)}px` }
            }
            onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
            }}
        >
            {request.headerLabel ? (
                <div class="ag-ctx-menu-header" title={request.headerLabel}>
                    {request.headerLabel}
                </div>
            ) : null}

            {request.items.map((item, idx) => {
                const showDivider = Boolean(item.separatorBefore || (item.sectionLabel && idx > 0));
                const classes = [
                    'ag-ctx-menu-item',
                    item.danger ? 'ag-ctx-menu-item-danger' : '',
                    item.description ? 'ag-ctx-menu-item-with-desc' : '',
                    item.checked ? 'ag-ctx-menu-item-checked' : '',
                ]
                    .filter(Boolean)
                    .join(' ');
                return (
                    <Fragment key={item.id}>
                        {showDivider ? <div class="ag-ctx-menu-separator" role="separator" /> : null}
                        {item.sectionLabel ? (
                            <div class="ag-ctx-menu-section">{item.sectionLabel}</div>
                        ) : null}
                        <button
                            type="button"
                            role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
                            aria-checked={item.checked !== undefined ? item.checked : undefined}
                            class={classes}
                            data-ctx-item-id={item.id}
                            data-tone={item.danger ? 'danger' : 'default'}
                            disabled={item.disabled}
                            title={item.title}
                            onClick={() => handleSelectItem(item)}
                        >
                            {item.icon ? (
                                <span class="ag-ctx-menu-item-icon" aria-hidden="true">
                                    {item.icon}
                                </span>
                            ) : item.checked !== undefined ? (
                                <span class="ag-ctx-menu-item-check" aria-hidden="true">
                                    {item.checked ? <IconCheck size={14} /> : null}
                                </span>
                            ) : null}

                            <span class="ag-ctx-menu-item-text">
                                <span class="ag-ctx-menu-item-label">{item.label}</span>
                                {item.description ? (
                                    <span class="ag-ctx-menu-item-desc">{item.description}</span>
                                ) : null}
                            </span>

                            {item.badge ? (
                                <span class="ag-ctx-menu-item-badge">{item.badge}</span>
                            ) : null}
                            {item.icon && item.checked !== undefined ? (
                                <span class="ag-ctx-menu-item-check" aria-hidden="true">
                                    {item.checked ? <IconCheck size={14} /> : null}
                                </span>
                            ) : null}
                        </button>
                    </Fragment>
                );
            })}
        </div>
    );
}

export interface ContextMenuProviderProps {
    children?: ComponentChildren;
}

/**
 * Provides single-instance context menu state across the Shadow DOM console.
 */
export function ContextMenuProvider({ children }: ContextMenuProviderProps) {
    const [activeRequest, setActiveRequest] = useState<ContextMenuRequest | null>(null);
    const activeRequestRef = useRef<ContextMenuRequest | null>(null);
    activeRequestRef.current = activeRequest;

    const closeMenu = useCallback(() => {
        const prev = activeRequestRef.current;
        if (!prev) {
            return;
        }
        activeRequestRef.current = null;
        setActiveRequest(null);
        prev.onClose?.();
    }, []);

    const openMenu = useCallback((request: ContextMenuRequest) => {
        if (activeFallbackCloser) {
            activeFallbackCloser();
        }
        const prev = activeRequestRef.current;
        if (prev && prev !== request) {
            prev.onClose?.();
        }
        activeRequestRef.current = request;
        setActiveRequest(request);
    }, []);

    const actions = useMemo<ContextMenuActionsValue>(
        () => ({ openMenu, closeMenu }),
        [closeMenu, openMenu],
    );

    return (
        <ContextMenuActionsContext.Provider value={actions}>
            <ContextMenuStateContext.Provider value={activeRequest}>
                {children}
            </ContextMenuStateContext.Provider>
        </ContextMenuActionsContext.Provider>
    );
}

/** Renders the active ContextMenu inside `<ContextMenuProvider>` (typically inside `.ag-console`). */
export function ContextMenuLayer() {
    const actions = useContext(ContextMenuActionsContext);
    const activeRequest = useContext(ContextMenuStateContext);
    if (!actions || !activeRequest) {
        return null;
    }
    return <ContextMenuFloating request={activeRequest} onClose={actions.closeMenu} />;
}

/** Access the surrounding ContextMenu actions when mounted inside `<ContextMenuProvider>`. */
export function useContextMenuController(): ContextMenuActionsValue | null {
    return useContext(ContextMenuActionsContext);
}

function resolveFallbackPortalContainer(anchorEl: HTMLElement | null): HTMLElement | null {
    if (typeof document === 'undefined') {
        return null;
    }
    const rootNode = anchorEl?.getRootNode?.();
    if (typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot) {
        return (
            rootNode.querySelector<HTMLElement>('.ag-console')
            ?? rootNode.querySelector<HTMLElement>('[data-agentic-mount]')
            ?? (rootNode.firstElementChild as HTMLElement | null)
        );
    }
    return document.body;
}

/**
 * Bind desktop right-click (`contextmenu`) and touch/pen long-press (`460ms`)
 * to any trigger element with automatic movement cancellation, post-hold click suppression,
 * nested trigger deference, and native menu passthrough for inputs & text selections.
 */
export function useContextMenuTrigger(
    getDescriptor: () => ContextMenuDescriptor | null,
    options?: ContextMenuTriggerOptions,
): ContextMenuTriggerProps {
    const ctx = useContext(ContextMenuActionsContext);
    const getDescriptorRef = useRef(getDescriptor);
    getDescriptorRef.current = getDescriptor;
    const optionsRef = useRef(options);
    optionsRef.current = options;

    const fallbackPortalRef = useRef<HTMLDivElement | null>(null);
    const fallbackCloseRef = useRef<(() => void) | null>(null);

    const touchStateRef = useRef<{
        pointerId: number;
        startX: number;
        startY: number;
        timer: ReturnType<typeof setTimeout> | null;
        triggered: boolean;
        cleanupGestureListeners: (() => void) | null;
    } | null>(null);

    const suppressRef = useRef<{
        active: boolean;
        timer: ReturnType<typeof setTimeout> | null;
        cleanup: (() => void) | null;
    }>({
        active: false,
        timer: null,
        cleanup: null,
    });

    const closeFallbackMenu = useCallback(() => {
        const portal = fallbackPortalRef.current;
        if (portal) {
            render(null, portal);
            portal.remove();
            fallbackPortalRef.current = null;
        }
        if (activeFallbackCloser === fallbackCloseRef.current) {
            activeFallbackCloser = null;
        }
        fallbackCloseRef.current = null;
    }, []);

    const clearSuppressBurst = useCallback(() => {
        const sup = suppressRef.current;
        if (sup.timer) {
            clearTimeout(sup.timer);
            sup.timer = null;
        }
        sup.cleanup?.();
        sup.cleanup = null;
        sup.active = false;
    }, []);

    const armSuppressBurst = useCallback(
        (rootNode: Node | null, durationMs: number) => {
            clearSuppressBurst();
            const sup = suppressRef.current;
            sup.active = true;

            const blockPostHoldEvent = (event: Event) => {
                if (!sup.active) {
                    return;
                }
                const target = event.target;
                if (target instanceof Element && target.closest('.ag-ctx-menu')) {
                    return;
                }
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation?.();
            };

            const shadowRoot =
                typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot
                    ? rootNode
                    : null;

            window.addEventListener('click', blockPostHoldEvent, true);
            window.addEventListener('contextmenu', blockPostHoldEvent, true);
            shadowRoot?.addEventListener('click', blockPostHoldEvent, true);
            shadowRoot?.addEventListener('contextmenu', blockPostHoldEvent, true);

            sup.cleanup = () => {
                window.removeEventListener('click', blockPostHoldEvent, true);
                window.removeEventListener('contextmenu', blockPostHoldEvent, true);
                shadowRoot?.removeEventListener('click', blockPostHoldEvent, true);
                shadowRoot?.removeEventListener('contextmenu', blockPostHoldEvent, true);
            };

            sup.timer = setTimeout(() => {
                clearSuppressBurst();
            }, durationMs);
        },
        [clearSuppressBurst],
    );

    const cancelPendingLongPress = useCallback(() => {
        const state = touchStateRef.current;
        if (!state) {
            return;
        }
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = null;
        }
        state.cleanupGestureListeners?.();
        state.cleanupGestureListeners = null;
        if (!state.triggered) {
            touchStateRef.current = null;
        }
    }, []);

    useEffect(() => {
        return () => {
            cancelPendingLongPress();
            clearSuppressBurst();
            closeFallbackMenu();
        };
    }, [cancelPendingLongPress, clearSuppressBurst, closeFallbackMenu]);

    const openDescriptorAt = useCallback(
        (x: number, y: number, anchorEl: HTMLElement | null): boolean => {
            const desc = getDescriptorRef.current();
            if (!desc || desc.items.length === 0) {
                return false;
            }
            const request: ContextMenuRequest = {
                x,
                y,
                ariaLabel: desc.ariaLabel,
                headerLabel: desc.headerLabel,
                items: desc.items,
                anchorEl,
                onClose: desc.onClose,
            };

            if (ctx) {
                ctx.openMenu(request);
                return true;
            }

            // Fallback portal for isolated component renders without <ContextMenuProvider>.
            if (activeFallbackCloser && activeFallbackCloser !== fallbackCloseRef.current) {
                activeFallbackCloser();
            }
            closeFallbackMenu();

            const container = resolveFallbackPortalContainer(anchorEl);
            if (!container) {
                return false;
            }
            const portal = document.createElement('div');
            portal.setAttribute('data-ag-ctx-fallback-portal', 'true');
            container.appendChild(portal);
            fallbackPortalRef.current = portal;

            const closeThis = () => {
                closeFallbackMenu();
                desc.onClose?.();
            };
            fallbackCloseRef.current = closeThis;
            activeFallbackCloser = closeThis;

            render(<ContextMenuFloating request={request} onClose={closeThis} />, portal);
            return true;
        },
        [closeFallbackMenu, ctx],
    );

    const onContextMenu = useCallback(
        (event: TargetedMouseEvent<HTMLElement>) => {
            const opts = optionsRef.current;
            if (opts?.disabled) {
                return;
            }
            if (suppressRef.current.active) {
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            if (event.shiftKey) {
                return;
            }
            const currentTarget = event.currentTarget;
            if (isNestedContextTrigger(event.target, currentTarget)) {
                return;
            }
            if (isInsideNestedInteractiveControl(event.target, currentTarget, opts)) {
                return;
            }
            if (isEditableOrNativeMenuTarget(event.target, opts)) {
                return;
            }
            const rootNode = currentTarget.getRootNode?.();
            if (hasNonEmptySelection(rootNode)) {
                return;
            }

            const isKeyboardCoords = event.clientX === 0 && event.clientY === 0;
            const coords = isKeyboardCoords
                ? resolveAnchorFallbackCoords(currentTarget)
                : { x: event.clientX, y: event.clientY };

            const opened = openDescriptorAt(coords.x, coords.y, currentTarget);
            if (opened) {
                event.preventDefault();
                event.stopPropagation();
            }
        },
        [openDescriptorAt],
    );

    const onPointerDown = useCallback(
        (event: TargetedPointerEvent<HTMLElement>) => {
            const opts = optionsRef.current;
            if (opts?.disabled) {
                return;
            }
            if (event.pointerType !== 'touch' && event.pointerType !== 'pen') {
                return;
            }
            if (event.isPrimary === false) {
                return;
            }
            const currentTarget = event.currentTarget;
            if (isNestedContextTrigger(event.target, currentTarget)) {
                return;
            }
            if (isInsideNestedInteractiveControl(event.target, currentTarget, opts)) {
                return;
            }
            if (isEditableOrNativeMenuTarget(event.target, opts)) {
                return;
            }

            cancelPendingLongPress();
            clearSuppressBurst();

            const startX = event.clientX;
            const startY = event.clientY;
            const pointerId = event.pointerId;
            const rootNode = currentTarget.getRootNode?.();
            const shadowRoot =
                typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot
                    ? rootNode
                    : null;

            const cancelOnMoveOrScroll = () => {
                cancelPendingLongPress();
            };

            window.addEventListener('scroll', cancelOnMoveOrScroll, true);
            window.addEventListener('dragstart', cancelOnMoveOrScroll, true);
            shadowRoot?.addEventListener('scroll', cancelOnMoveOrScroll, true);

            const cleanupGestureListeners = () => {
                window.removeEventListener('scroll', cancelOnMoveOrScroll, true);
                window.removeEventListener('dragstart', cancelOnMoveOrScroll, true);
                shadowRoot?.removeEventListener('scroll', cancelOnMoveOrScroll, true);
            };

            const holdMs = opts?.longPressMs ?? LONG_PRESS_DEFAULT_MS;
            const timer = setTimeout(() => {
                const cur = touchStateRef.current;
                if (!cur || cur.pointerId !== pointerId) {
                    return;
                }
                cur.cleanupGestureListeners?.();
                cur.cleanupGestureListeners = null;
                cur.timer = null;

                if (hasNonEmptySelection(rootNode)) {
                    touchStateRef.current = null;
                    return;
                }

                const opened = openDescriptorAt(startX, startY, currentTarget);
                if (opened) {
                    cur.triggered = true;
                    // Arm suppression while finger is held (and re-arm briefly on pointerup).
                    armSuppressBurst(rootNode, 5000);
                } else {
                    touchStateRef.current = null;
                }
            }, holdMs);

            touchStateRef.current = {
                pointerId,
                startX,
                startY,
                timer,
                triggered: false,
                cleanupGestureListeners,
            };
        },
        [armSuppressBurst, cancelPendingLongPress, clearSuppressBurst, openDescriptorAt],
    );

    const onPointerMove = useCallback(
        (event: TargetedPointerEvent<HTMLElement>) => {
            const cur = touchStateRef.current;
            if (!cur || cur.pointerId !== event.pointerId || cur.triggered) {
                return;
            }
            const dist = Math.hypot(event.clientX - cur.startX, event.clientY - cur.startY);
            if (dist > LONG_PRESS_MOVE_TOLERANCE_PX) {
                cancelPendingLongPress();
            }
        },
        [cancelPendingLongPress],
    );

    const handlePointerFinish = useCallback(
        (event: TargetedPointerEvent<HTMLElement>) => {
            const cur = touchStateRef.current;
            if (!cur || cur.pointerId !== event.pointerId) {
                return;
            }
            if (cur.timer) {
                clearTimeout(cur.timer);
                cur.timer = null;
            }
            cur.cleanupGestureListeners?.();
            cur.cleanupGestureListeners = null;

            const wasTriggered = cur.triggered;
            touchStateRef.current = null;

            if (wasTriggered) {
                const rootNode = event.currentTarget.getRootNode?.();
                armSuppressBurst(rootNode, POST_LONG_PRESS_SUPPRESS_MS);
            }
        },
        [armSuppressBurst],
    );

    return useMemo(
        () => ({
            'data-ag-ctx-trigger': 'true',
            onContextMenu,
            onPointerDown,
            onPointerMove,
            onPointerUp: handlePointerFinish,
            onPointerCancel: handlePointerFinish,
        }),
        [handlePointerFinish, onContextMenu, onPointerDown, onPointerMove],
    );
}
