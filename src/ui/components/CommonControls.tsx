import {
    type ComponentChildren,
    Fragment,
    type RefObject,
    type TargetedCompositionEvent,
    type TargetedEvent,
    type TargetedFocusEvent,
    type TargetedMouseEvent,
} from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { useI18n } from '../i18n';
import type { ToastItem, ToastTone } from '../store/app-store';
import {
    IconAlertTriangle,
    IconCheck,
    IconChevronDown,
    IconClose,
    IconInfo,
    IconMore,
    IconSearch,
} from './Icons';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps {
    variant?: ButtonVariant;
    size?: ButtonSize;
    icon?: ComponentChildren;
    disabled?: boolean;
    loading?: boolean;
    active?: boolean;
    type?: 'button' | 'submit' | 'reset';
    title?: string;
    ariaLabel?: string;
    className?: string;
    onClick?: (event: TargetedMouseEvent<HTMLButtonElement>) => void;
    children?: ComponentChildren;
}

export function Button({
    variant = 'secondary',
    size = 'md',
    icon,
    disabled = false,
    loading = false,
    active = false,
    type = 'button',
    title,
    ariaLabel,
    className,
    onClick,
    children,
}: ButtonProps) {
    const classes = [
        'ag-btn',
        `ag-btn-${variant}`,
        size === 'sm' ? 'ag-btn-sm' : 'ag-btn-md',
        active ? 'ag-btn-active' : '',
        className ?? '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <button
            type={type}
            class={classes}
            disabled={disabled || loading}
            title={title}
            aria-label={ariaLabel}
            aria-busy={loading || undefined}
            onClick={onClick}
        >
            {icon ? <span class="ag-btn-icon">{icon}</span> : null}
            {children !== undefined && children !== null ? (
                <span class="ag-btn-label">{children}</span>
            ) : null}
        </button>
    );
}

export interface ToggleSwitchProps {
    checked: boolean;
    onChange: (checked: boolean) => void;
    label?: string;
    description?: string;
    disabled?: boolean;
    className?: string;
}

export function ToggleSwitch({
    checked,
    onChange,
    label,
    description,
    disabled = false,
    className,
}: ToggleSwitchProps) {
    const { t } = useI18n();
    const handleToggle = () => {
        if (!disabled) {
            onChange(!checked);
        }
    };

    return (
        <div class={className ? `ag-switch-row ${className}` : 'ag-switch-row'}>
            {(label || description) ? (
                <div class="ag-switch-text" onClick={handleToggle}>
                    {label ? <span class="ag-switch-label">{label}</span> : null}
                    {description ? <span class="ag-switch-desc">{description}</span> : null}
                </div>
            ) : null}
            <button
                type="button"
                role="switch"
                aria-checked={checked}
                aria-label={label ?? t('开关')}
                disabled={disabled}
                class={checked ? 'ag-switch ag-switch-on' : 'ag-switch'}
                onClick={handleToggle}
            >
                <span class="ag-switch-track">
                    <span class="ag-switch-thumb" />
                </span>
            </button>
        </div>
    );
}

export type BadgeTone = 'neutral' | 'primary' | 'success' | 'warning' | 'error';

export interface BadgeProps {
    tone?: BadgeTone;
    className?: string;
    title?: string;
    children?: ComponentChildren;
}

function isPlainBadgeText(children: ComponentChildren): boolean {
    if (typeof children === 'string' || typeof children === 'number') {
        return true;
    }
    if (Array.isArray(children)) {
        return children.every(
            (child) =>
                typeof child === 'string'
                || typeof child === 'number'
                || child == null
                || typeof child === 'boolean',
        );
    }
    return false;
}

export function Badge({ tone = 'neutral', className, title, children }: BadgeProps) {
    const classes = ['ag-badge', `ag-badge-${tone}`, className ?? ''].filter(Boolean).join(' ');
    return (
        <span class={classes} title={title}>
            {isPlainBadgeText(children) ? <span class="ag-badge-text">{children}</span> : children}
        </span>
    );
}

export interface FormFieldProps {
    label: string;
    hint?: string;
    error?: string;
    htmlFor?: string;
    required?: boolean;
    className?: string;
    children?: ComponentChildren;
}

export function FormField({
    label,
    hint,
    error,
    htmlFor,
    required = false,
    className,
    children,
}: FormFieldProps) {
    return (
        <div class={className ? `ag-field ${className}` : 'ag-field'}>
            <label class="ag-field-label" for={htmlFor}>
                <span>{label}</span>
                {required ? <span class="ag-field-required">*</span> : null}
            </label>
            <div class="ag-field-control">{children}</div>
            {error ? (
                <div class="ag-field-error">{error}</div>
            ) : hint ? (
                <div class="ag-field-hint">{hint}</div>
            ) : null}
        </div>
    );
}

/**
 * IME-safe input/textarea binding that avoids overwriting `dom.value` during
 * active composition (`compositionstart` .. `compositionend`) and prevents
 * redundant `onInput` commits for intermediate phonetic characters.
 */
function useImeSafeInput<El extends HTMLInputElement | HTMLTextAreaElement>(
    value: string,
    onInput?: (value: string) => void,
    onChange?: (value: string) => void,
    syncKey?: unknown,
    externalRef?: RefObject<El | null>,
) {
    const internalRef = useRef<El | null>(null);
    const elRef = externalRef ?? internalRef;
    const isComposingRef = useRef(false);
    const lastCompositionEndValueRef = useRef<string | null>(null);

    useLayoutEffect(() => {
        const el = elRef.current;
        if (!el || isComposingRef.current) {
            return;
        }
        if (el.value !== value) {
            el.value = value;
        }
    }, [elRef, value, syncKey]);

    const handleCompositionStart = () => {
        isComposingRef.current = true;
        lastCompositionEndValueRef.current = null;
    };

    const handleCompositionEnd = (event: TargetedCompositionEvent<El>) => {
        isComposingRef.current = false;
        const next = event.currentTarget.value;
        lastCompositionEndValueRef.current = next;
        queueMicrotask(() => {
            if (lastCompositionEndValueRef.current === next) {
                lastCompositionEndValueRef.current = null;
            }
        });
        onInput?.(next);
    };

    const handleInput = (event: TargetedEvent<El, Event>) => {
        const nativeEvt = event as unknown as { isComposing?: boolean };
        if (isComposingRef.current || nativeEvt.isComposing) {
            return;
        }
        const next = event.currentTarget.value;
        if (
            lastCompositionEndValueRef.current !== null
            && next === lastCompositionEndValueRef.current
        ) {
            lastCompositionEndValueRef.current = null;
            return;
        }
        lastCompositionEndValueRef.current = null;
        onInput?.(next);
    };

    const handleBlur = (event: TargetedFocusEvent<El>) => {
        if (isComposingRef.current) {
            isComposingRef.current = false;
            const next = event.currentTarget.value;
            if (next !== value) {
                lastCompositionEndValueRef.current = next;
                queueMicrotask(() => {
                    if (lastCompositionEndValueRef.current === next) {
                        lastCompositionEndValueRef.current = null;
                    }
                });
                onInput?.(next);
            }
        }
    };

    const handleChange = (event: TargetedEvent<El, Event>) => {
        onChange?.(event.currentTarget.value);
    };

    return {
        elRef,
        onCompositionStart: handleCompositionStart,
        onCompositionEnd: handleCompositionEnd,
        onInput: handleInput,
        onBlur: handleBlur,
        onChange: handleChange,
    };
}

export interface TextInputProps {
    id?: string;
    type?: 'text' | 'password' | 'number' | 'search' | 'url';
    value: string | number;
    placeholder?: string;
    disabled?: boolean;
    readOnly?: boolean;
    min?: number;
    max?: number;
    step?: number;
    ariaLabel?: string;
    className?: string;
    onInput?: (value: string) => void;
    onChange?: (value: string) => void;
}

export function TextInput({
    id,
    type = 'text',
    value,
    placeholder,
    disabled = false,
    readOnly = false,
    min,
    max,
    step,
    ariaLabel,
    className,
    onInput,
    onChange,
}: TextInputProps) {
    const stringValue = value === undefined || value === null ? '' : String(value);
    const ime = useImeSafeInput<HTMLInputElement>(stringValue, onInput, onChange, type);

    return (
        <input
            ref={ime.elRef}
            id={id}
            type={type as 'text'}
            placeholder={placeholder}
            disabled={disabled}
            readOnly={readOnly}
            min={min}
            max={max}
            step={step}
            aria-label={ariaLabel}
            class={className ? `ag-input ${className}` : 'ag-input'}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onInput={ime.onInput}
            onBlur={ime.onBlur}
            onChange={ime.onChange}
        />
    );
}

export interface SelectOption<T extends string = string> {
    value: T;
    label: string;
    disabled?: boolean;
}

export interface SelectInputProps<T extends string = string> {
    id?: string;
    value: T;
    options: readonly SelectOption<T>[];
    disabled?: boolean;
    ariaLabel?: string;
    className?: string;
    onChange: (value: T) => void;
}

export function SelectInput<T extends string = string>({
    id,
    value,
    options,
    disabled = false,
    ariaLabel,
    className,
    onChange,
}: SelectInputProps<T>) {
    return (
        <select
            id={id}
            value={value}
            disabled={disabled}
            aria-label={ariaLabel}
            class={className ? `ag-select ${className}` : 'ag-select'}
            onChange={(e) => onChange(e.currentTarget.value as T)}
        >
            {options.map((opt) => (
                <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                    {opt.label}
                </option>
            ))}
        </select>
    );
}

export interface TextAreaInputProps {
    id?: string;
    value: string;
    rows?: number;
    placeholder?: string;
    disabled?: boolean;
    readOnly?: boolean;
    ariaLabel?: string;
    className?: string;
    onInput?: (value: string) => void;
    onChange?: (value: string) => void;
}

export function TextAreaInput({
    id,
    value,
    rows = 4,
    placeholder,
    disabled = false,
    readOnly = false,
    ariaLabel,
    className,
    onInput,
    onChange,
}: TextAreaInputProps) {
    const stringValue = value ?? '';
    const ime = useImeSafeInput<HTMLTextAreaElement>(stringValue, onInput, onChange);

    return (
        <textarea
            ref={ime.elRef}
            id={id}
            rows={rows}
            placeholder={placeholder}
            disabled={disabled}
            readOnly={readOnly}
            aria-label={ariaLabel}
            class={className ? `ag-textarea ${className}` : 'ag-textarea'}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onInput={ime.onInput}
            onBlur={ime.onBlur}
            onChange={ime.onChange}
        />
    );
}

export interface SegmentedOption<T extends string = string> {
    value: T;
    label: string;
    title?: string;
    disabled?: boolean;
}

export interface SegmentedControlProps<T extends string = string> {
    value: T;
    options: readonly SegmentedOption<T>[];
    onChange: (value: T) => void;
    ariaLabel?: string;
    className?: string;
}

export function SegmentedControl<T extends string = string>({
    value,
    options,
    onChange,
    ariaLabel,
    className,
}: SegmentedControlProps<T>) {
    return (
        <div
            class={className ? `ag-segmented ${className}` : 'ag-segmented'}
            role="radiogroup"
            aria-label={ariaLabel}
        >
            {options.map((opt) => {
                const selected = opt.value === value;
                return (
                    <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-value={opt.value}
                        disabled={opt.disabled}
                        title={opt.title}
                        class={
                            selected
                                ? 'ag-segmented-item ag-segmented-item-active'
                                : 'ag-segmented-item'
                        }
                        onClick={() => onChange(opt.value)}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}

export interface CardProps {
    title?: ComponentChildren;
    subtitle?: ComponentChildren;
    actions?: ComponentChildren;
    className?: string;
    children?: ComponentChildren;
}

export function Card({ title, subtitle, actions, className, children }: CardProps) {
    return (
        <section class={className ? `ag-card ${className}` : 'ag-card'}>
            {(title || subtitle || actions) ? (
                <header class="ag-card-header">
                    <div class="ag-card-headings">
                        {title ? <h3 class="ag-card-title">{title}</h3> : null}
                        {subtitle ? <p class="ag-card-subtitle">{subtitle}</p> : null}
                    </div>
                    {actions ? <div class="ag-card-actions">{actions}</div> : null}
                </header>
            ) : null}
            <div class="ag-card-body">{children}</div>
        </section>
    );
}

export interface EmptyStateProps {
    icon?: ComponentChildren;
    title: string;
    description?: string;
    action?: ComponentChildren;
    className?: string;
}

export function EmptyState({ icon, title, description, action, className }: EmptyStateProps) {
    return (
        <div class={className ? `ag-empty ${className}` : 'ag-empty'}>
            {icon ? <div class="ag-empty-icon">{icon}</div> : null}
            <div class="ag-empty-title">{title}</div>
            {description ? <div class="ag-empty-desc">{description}</div> : null}
            {action ? <div class="ag-empty-action">{action}</div> : null}
        </div>
    );
}

export interface ShadowModalProps {
    open: boolean;
    title: string;
    onClose: () => void;
    footer?: ComponentChildren;
    maxWidth?: string;
    closeLabel?: string;
    children?: ComponentChildren;
}

/**
 * Accessible modal overlay rendered strictly INSIDE the Shadow DOM root
 * (never creating nested native `<dialog>` elements or leaking into host DOM).
 */
export function ShadowModal({
    open,
    title,
    onClose,
    footer,
    maxWidth = '560px',
    closeLabel,
    children,
}: ShadowModalProps) {
    const { t } = useI18n();
    const resolvedCloseLabel = closeLabel ?? t('关闭弹窗');
    useEffect(() => {
        if (!open) {
            return;
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => {
            window.removeEventListener('keydown', onKeyDown, true);
        };
    }, [open, onClose]);

    if (!open) {
        return null;
    }

    return (
        <div
            class="ag-modal-backdrop"
            role="presentation"
            onClick={(e) => {
                if (e.target === e.currentTarget) {
                    onClose();
                }
            }}
        >
            <div
                class="ag-modal"
                role="dialog"
                aria-modal="true"
                aria-label={title}
                style={{ maxWidth }}
            >
                <div class="ag-modal-header">
                    <h2 class="ag-modal-title">{title}</h2>
                    <Button
                        variant="ghost"
                        size="sm"
                        ariaLabel={resolvedCloseLabel}
                        title={resolvedCloseLabel}
                        icon={<IconClose size={16} />}
                        onClick={onClose}
                    />
                </div>
                <div class="ag-modal-body ag-thin-scroll">{children}</div>
                {footer ? <div class="ag-modal-footer">{footer}</div> : null}
            </div>
        </div>
    );
}

export interface DropdownMenuItem {
    id: string;
    label: string;
    icon?: ComponentChildren;
    danger?: boolean;
    disabled?: boolean;
    /** Render a separator line above this item. */
    separatorBefore?: boolean;
    onSelect: () => void;
}

export interface DropdownMenuProps {
    items: readonly DropdownMenuItem[];
    ariaLabel: string;
    title?: string;
    /** Optional trigger text; defaults to an icon-only `⋯` trigger. */
    label?: ComponentChildren;
    icon?: ComponentChildren;
    variant?: ButtonVariant;
    size?: ButtonSize;
    align?: 'left' | 'right';
    className?: string;
}

/**
 * Lightweight overflow menu rendered inside the Shadow DOM (design spec §3.9).
 * Closes on outside pointer, `Escape`, or item selection.
 */
export function DropdownMenu({
    items,
    ariaLabel,
    title,
    label,
    icon,
    variant = 'ghost',
    size = 'sm',
    align = 'right',
    className,
}: DropdownMenuProps) {
    const [open, setOpen] = useState(false);
    const wrapRef = useRef<HTMLDivElement | null>(null);

    useEffect(() => {
        if (!open) {
            return;
        }
        const onPointerDown = (event: Event) => {
            const wrap = wrapRef.current;
            if (wrap && !event.composedPath().includes(wrap)) {
                setOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
            }
        };
        window.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('keydown', onKeyDown, true);
        return () => {
            window.removeEventListener('pointerdown', onPointerDown, true);
            window.removeEventListener('keydown', onKeyDown, true);
        };
    }, [open]);

    return (
        <div ref={wrapRef} class={className ? `ag-menu ${className}` : 'ag-menu'}>
            <Button
                variant={variant}
                size={size}
                ariaLabel={ariaLabel}
                title={title ?? ariaLabel}
                active={open}
                icon={icon ?? <IconMore size={16} />}
                onClick={() => setOpen((prev) => !prev)}
            >
                {label}
            </Button>
            {open ? (
                <div class="ag-menu-panel" role="menu" aria-label={ariaLabel} data-align={align}>
                    {items.map((item) => (
                        <Fragment key={item.id}>
                            {item.separatorBefore ? (
                                <div class="ag-menu-separator" role="separator" />
                            ) : null}
                            <button
                                type="button"
                                role="menuitem"
                                class={item.danger ? 'ag-menu-item ag-menu-item-danger' : 'ag-menu-item'}
                                disabled={item.disabled}
                                onClick={() => {
                                    setOpen(false);
                                    item.onSelect();
                                }}
                            >
                                {item.icon ? <span class="ag-menu-item-icon">{item.icon}</span> : null}
                                <span>{item.label}</span>
                            </button>
                        </Fragment>
                    ))}
                </div>
            ) : null}
        </div>
    );
}

export interface SplitActionMenuItem {
    id: string;
    label: string;
    description?: string;
    icon?: ComponentChildren;
    tone?: 'default' | 'danger';
    disabled?: boolean;
    title?: string;
    onClick: () => void;
}

export interface SplitActionButtonProps {
    label: string;
    icon?: ComponentChildren;
    variant?: ButtonVariant;
    size?: ButtonSize;
    disabled?: boolean;
    loading?: boolean;
    title?: string;
    onClick: () => void;
    menuItems: ReadonlyArray<SplitActionMenuItem>;
    menuAlign?: 'left' | 'right';
    ariaLabel?: string;
    menuAriaLabel?: string;
    className?: string;
}

/**
 * Unified split action button: primary action button seamlessly joined with a
 * `▾` dropdown trigger and Shadow-DOM-safe popover menu.
 */
export function SplitActionButton({
    label,
    icon,
    variant = 'secondary',
    size = 'md',
    disabled = false,
    loading = false,
    title,
    onClick,
    menuItems,
    menuAlign = 'right',
    ariaLabel,
    menuAriaLabel,
    className,
}: SplitActionButtonProps) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [floatingPos, setFloatingPos] = useState<{ top: number; left: number } | null>(null);
    const wrapRef = useRef<HTMLDivElement | null>(null);
    const caretRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);

    const isDisabled = disabled || loading;
    const hasMenu = menuItems.length > 0;
    const resolvedMenuLabel = menuAriaLabel ?? t('{label}更多操作', { label });

    useEffect(() => {
        if ((isDisabled || !hasMenu) && open) {
            setOpen(false);
        }
    }, [isDisabled, hasMenu, open]);

    const updateMenuPosition = useCallback(() => {
        if (typeof window === 'undefined') {
            return;
        }
        const wrap = wrapRef.current;
        const menu = menuRef.current;
        if (!wrap || !menu) {
            return;
        }

        const wrapRect = wrap.getBoundingClientRect();
        if (wrapRect.width === 0 && wrapRect.height === 0) {
            setFloatingPos(null);
            return;
        }

        // Probe the containing block origin for `position: fixed` so clamping works
        // identically inside regular viewports, Shadow Roots, and filtered modals.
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
        const gap = 6;

        const effectiveWidth = Math.min(menuWidth, Math.max(0, viewportWidth - margin * 2));
        const preferredX =
            menuAlign === 'left' ? wrapRect.left : wrapRect.right - effectiveWidth;
        const maxX = Math.max(margin, viewportWidth - effectiveWidth - margin);
        const clampedX = Math.min(Math.max(preferredX, margin), maxX);

        const belowY = wrapRect.bottom + gap;
        const aboveY = wrapRect.top - gap - menuHeight;
        const preferredY =
            belowY + menuHeight <= viewportHeight - margin || aboveY < margin
                ? belowY
                : aboveY;
        const maxY = Math.max(margin, viewportHeight - menuHeight - margin);
        const clampedY = Math.min(Math.max(preferredY, margin), maxY);

        const nextTop = Math.round(clampedY - cbTop);
        const nextLeft = Math.round(clampedX - cbLeft);

        menu.style.position = prevPosition;
        menu.style.top = prevTop;
        menu.style.left = prevLeft;
        menu.style.right = prevRight;

        setFloatingPos((prev) =>
            prev && prev.top === nextTop && prev.left === nextLeft
                ? prev
                : { top: nextTop, left: nextLeft },
        );
    }, [menuAlign]);

    useLayoutEffect(() => {
        if (!open) {
            setFloatingPos(null);
            return;
        }
        updateMenuPosition();

        const rootNode = wrapRef.current?.getRootNode?.();
        const shadowRoot =
            typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot
                ? rootNode
                : null;
        const onRelayout = () => {
            updateMenuPosition();
        };

        window.addEventListener('resize', onRelayout);
        window.addEventListener('scroll', onRelayout, true);
        window.visualViewport?.addEventListener('resize', onRelayout);
        if (shadowRoot) {
            shadowRoot.addEventListener('scroll', onRelayout, true);
        }

        return () => {
            window.removeEventListener('resize', onRelayout);
            window.removeEventListener('scroll', onRelayout, true);
            window.visualViewport?.removeEventListener('resize', onRelayout);
            if (shadowRoot) {
                shadowRoot.removeEventListener('scroll', onRelayout, true);
            }
        };
    }, [open, menuItems.length, updateMenuPosition]);

    useEffect(() => {
        if (!open) {
            return;
        }
        const rootNode = wrapRef.current?.getRootNode?.();
        const shadowRoot =
            typeof ShadowRoot !== 'undefined' && rootNode instanceof ShadowRoot
                ? rootNode
                : null;

        const isInsideSplitButton = (event: Event): boolean => {
            const currentWrap = wrapRef.current;
            if (!currentWrap) {
                return false;
            }
            if (typeof event.composedPath === 'function') {
                const path = event.composedPath();
                if (path.length > 0) {
                    if (path.includes(currentWrap)) {
                        return true;
                    }
                    if (
                        shadowRoot
                        && shadowRoot.mode === 'closed'
                        && event.currentTarget !== shadowRoot
                        && path.includes(shadowRoot.host)
                    ) {
                        return true;
                    }
                    return false;
                }
            }
            const target = event.target;
            return target instanceof Node ? currentWrap.contains(target) : false;
        };

        const onOutsideInteract = (event: Event) => {
            if (!isInsideSplitButton(event)) {
                setOpen(false);
            }
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setOpen(false);
                const currentWrap = wrapRef.current;
                const activeEl = shadowRoot?.activeElement ?? document.activeElement;
                if (currentWrap && activeEl instanceof Node && currentWrap.contains(activeEl)) {
                    caretRef.current?.focus();
                }
            }
        };

        window.addEventListener('pointerdown', onOutsideInteract, true);
        window.addEventListener('mousedown', onOutsideInteract, true);
        window.addEventListener('click', onOutsideInteract, true);
        window.addEventListener('keydown', onKeyDown, true);

        if (shadowRoot) {
            shadowRoot.addEventListener('pointerdown', onOutsideInteract, true);
            shadowRoot.addEventListener('mousedown', onOutsideInteract, true);
            shadowRoot.addEventListener('click', onOutsideInteract, true);
            shadowRoot.addEventListener('keydown', onKeyDown as EventListener, true);
        }

        return () => {
            window.removeEventListener('pointerdown', onOutsideInteract, true);
            window.removeEventListener('mousedown', onOutsideInteract, true);
            window.removeEventListener('click', onOutsideInteract, true);
            window.removeEventListener('keydown', onKeyDown, true);
            if (shadowRoot) {
                shadowRoot.removeEventListener('pointerdown', onOutsideInteract, true);
                shadowRoot.removeEventListener('mousedown', onOutsideInteract, true);
                shadowRoot.removeEventListener('click', onOutsideInteract, true);
                shadowRoot.removeEventListener('keydown', onKeyDown as EventListener, true);
            }
        };
    }, [open]);

    const wrapClasses = [
        'ag-split-btn',
        `ag-split-btn-${variant}`,
        size === 'sm' ? 'ag-split-btn-sm' : 'ag-split-btn-md',
        className ?? '',
    ]
        .filter(Boolean)
        .join(' ');

    const sharedBtnClasses = [
        'ag-btn',
        `ag-btn-${variant}`,
        size === 'sm' ? 'ag-btn-sm' : 'ag-btn-md',
    ].join(' ');

    const handleMainClick = () => {
        if (isDisabled) {
            return;
        }
        if (open) {
            setOpen(false);
        }
        onClick();
    };

    const handleCaretClick = () => {
        if (isDisabled || !hasMenu) {
            return;
        }
        setOpen((prev) => !prev);
    };

    const handleItemClick = (item: SplitActionMenuItem) => {
        if (item.disabled) {
            return;
        }
        setOpen(false);
        item.onClick();
    };

    return (
        <div
            ref={wrapRef}
            class={wrapClasses}
            role="group"
            aria-label={ariaLabel ?? label}
            data-variant={variant}
            data-size={size}
            data-open={open ? 'true' : 'false'}
        >
            <button
                type="button"
                class={`${sharedBtnClasses} ag-split-btn-main`}
                disabled={isDisabled}
                title={title}
                aria-label={ariaLabel}
                aria-busy={loading || undefined}
                onClick={handleMainClick}
            >
                {icon ? <span class="ag-btn-icon">{icon}</span> : null}
                <span class="ag-btn-label">{label}</span>
            </button>
            {hasMenu ? (
                <button
                    ref={caretRef}
                    type="button"
                    class={`${sharedBtnClasses} ag-split-btn-caret`}
                    disabled={isDisabled}
                    title={resolvedMenuLabel}
                    aria-label={resolvedMenuLabel}
                    aria-haspopup="menu"
                    aria-expanded={open}
                    onClick={handleCaretClick}
                >
                    <span class="ag-split-btn-caret-icon" aria-hidden="true">
                        <IconChevronDown size={14} />
                    </span>
                </button>
            ) : null}
            {open && hasMenu ? (
                <div
                    ref={menuRef}
                    class="ag-split-menu"
                    role="menu"
                    aria-label={resolvedMenuLabel}
                    data-align={menuAlign}
                    data-floating={floatingPos ? 'fixed' : 'absolute'}
                    style={
                        floatingPos
                            ? {
                                  top: `${floatingPos.top}px`,
                                  left: `${floatingPos.left}px`,
                              }
                            : undefined
                    }
                >
                    {menuItems.map((item) => {
                        const isDanger = item.tone === 'danger';
                        const hasDesc = Boolean(item.description);
                        const itemClasses = [
                            'ag-split-menu-item',
                            isDanger ? 'ag-split-menu-item-danger' : '',
                            hasDesc ? 'ag-split-menu-item-with-desc' : '',
                        ]
                            .filter(Boolean)
                            .join(' ');
                        return (
                            <button
                                key={item.id}
                                type="button"
                                role="menuitem"
                                class={itemClasses}
                                data-menu-item-id={item.id}
                                data-tone={item.tone ?? 'default'}
                                disabled={item.disabled}
                                title={item.title}
                                onClick={() => handleItemClick(item)}
                            >
                                {item.icon ? (
                                    <span class="ag-split-menu-item-icon" aria-hidden="true">
                                        {item.icon}
                                    </span>
                                ) : null}
                                <span class="ag-split-menu-item-text">
                                    <span class="ag-split-menu-item-label">{item.label}</span>
                                    {item.description ? (
                                        <span class="ag-split-menu-item-desc">
                                            {item.description}
                                        </span>
                                    ) : null}
                                </span>
                            </button>
                        );
                    })}
                </div>
            ) : null}
        </div>
    );
}

function ToastToneIcon({ tone }: { tone: ToastTone }) {
    if (tone === 'success') {
        return <IconCheck size={15} />;
    }
    if (tone === 'warning' || tone === 'error') {
        return <IconAlertTriangle size={15} />;
    }
    return <IconInfo size={15} />;
}

export interface ToastContainerProps {
    toasts: readonly ToastItem[];
    onDismiss: (id: string) => void;
}

export function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
    const { t } = useI18n();
    if (toasts.length === 0) {
        return null;
    }

    return (
        <div class="ag-toast-container" role="status" aria-live="polite">
            {toasts.map((toast) => (
                <div key={toast.id} class={`ag-toast ag-toast-${toast.tone}`}>
                    <span class="ag-toast-icon">
                        <ToastToneIcon tone={toast.tone} />
                    </span>
                    <span class="ag-toast-msg">{toast.message}</span>
                    {toast.action ? (
                        <button
                            type="button"
                            class="ag-toast-action"
                            onClick={() => {
                                toast.action?.onClick();
                                onDismiss(toast.id);
                            }}
                        >
                            {toast.action.label}
                        </button>
                    ) : null}
                    <button
                        type="button"
                        class="ag-toast-close"
                        aria-label={t('关闭通知')}
                        onClick={() => onDismiss(toast.id)}
                    >
                        <IconClose size={14} />
                    </button>
                </div>
            ))}
        </div>
    );
}

export interface SearchToggleButtonProps {
    expanded: boolean;
    hasQuery?: boolean;
    onToggle: () => void;
    ariaLabel?: string;
    title?: string;
    className?: string;
    buttonRef?: (el: HTMLButtonElement | null) => void;
}

/**
 * Compact 40×40 search icon trigger button paired with `CollapsibleSearchBar`.
 */
export function SearchToggleButton({
    expanded,
    hasQuery = false,
    onToggle,
    ariaLabel,
    title,
    className,
    buttonRef,
}: SearchToggleButtonProps) {
    const { t } = useI18n();
    const resolvedAriaLabel = ariaLabel ?? t('搜索');
    const classes = [
        'ag-btn',
        'ag-btn-ghost',
        'ag-btn-sm',
        'ag-search-toggle-btn',
        expanded || hasQuery ? 'ag-btn-active' : '',
        className ?? '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <button
            ref={buttonRef}
            type="button"
            class={classes}
            aria-label={resolvedAriaLabel}
            title={title ?? resolvedAriaLabel}
            aria-expanded={expanded}
            data-search-toggle="true"
            onClick={onToggle}
        >
            <span class="ag-btn-icon">
                <IconSearch size={16} />
            </span>
        </button>
    );
}

export interface CollapsibleSearchBarProps {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
    ariaLabel?: string;
    toggleAriaLabel?: string;
    clearAriaLabel?: string;
    expanded?: boolean;
    onExpandedChange?: (expanded: boolean) => void;
    /** When paired with an external `SearchToggleButton`, omit the inline toggle button and render null while collapsed. */
    hideToggle?: boolean;
    className?: string;
}

/**
 * Hidden-button search bar: renders ONLY a 40×40 `SearchToggleButton` by default,
 * revealing a `>= 16px` search input + `×` clear button only when toggled open or `value.length > 0`.
 */
export function CollapsibleSearchBar({
    value,
    onChange,
    placeholder,
    ariaLabel,
    toggleAriaLabel,
    clearAriaLabel,
    expanded,
    onExpandedChange,
    hideToggle = false,
    className,
}: CollapsibleSearchBarProps) {
    const { t } = useI18n();
    const resolvedPlaceholder = placeholder ?? t('输入关键词搜索...');
    const resolvedAriaLabel = ariaLabel ?? t('搜索');
    const resolvedClearAriaLabel = clearAriaLabel ?? t('清空并收起搜索');
    const [internalOpen, setInternalOpen] = useState(false);
    const isControlled = expanded !== undefined;
    const rawOpen = isControlled ? expanded : internalOpen;
    const isOpen = rawOpen || value.length > 0;

    const inputRef = useRef<HTMLInputElement | null>(null);
    const toggleBtnRef = useRef<HTMLButtonElement | null>(null);
    const prevOpenRef = useRef(isOpen);
    const ime = useImeSafeInput<HTMLInputElement>(value, onChange, undefined, isOpen, inputRef);

    const setOpen = useCallback(
        (next: boolean) => {
            if (isControlled) {
                onExpandedChange?.(next);
            } else {
                setInternalOpen(next);
            }
        },
        [isControlled, onExpandedChange],
    );

    useEffect(() => {
        const wasOpen = prevOpenRef.current;
        prevOpenRef.current = isOpen;
        if (!wasOpen && isOpen) {
            const rafId = requestAnimationFrame(() => {
                inputRef.current?.focus();
            });
            return () => cancelAnimationFrame(rafId);
        }
        return undefined;
    }, [isOpen]);

    const handleToggle = () => {
        if (isOpen) {
            if (value.length > 0) {
                onChange('');
            }
            setOpen(false);
        } else {
            setOpen(true);
        }
    };

    const handleClearAndCollapse = () => {
        if (value.length > 0) {
            onChange('');
        }
        setOpen(false);
        requestAnimationFrame(() => {
            toggleBtnRef.current?.focus();
        });
    };

    const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (value.length > 0) {
                onChange('');
            } else {
                setOpen(false);
                requestAnimationFrame(() => {
                    toggleBtnRef.current?.focus();
                });
            }
        }
    };

    if (!isOpen) {
        if (hideToggle) {
            return null;
        }
        return (
            <SearchToggleButton
                expanded={false}
                hasQuery={false}
                ariaLabel={toggleAriaLabel ?? resolvedAriaLabel}
                onToggle={handleToggle}
                buttonRef={(el) => {
                    toggleBtnRef.current = el;
                }}
            />
        );
    }

    return (
        <div
            class={className ? `ag-search-bar ${className}` : 'ag-search-bar'}
            data-collapsible-search="open"
        >
            {!hideToggle ? (
                <SearchToggleButton
                    expanded
                    hasQuery={value.length > 0}
                    ariaLabel={toggleAriaLabel ?? resolvedAriaLabel}
                    onToggle={handleToggle}
                    buttonRef={(el) => {
                        toggleBtnRef.current = el;
                    }}
                />
            ) : null}
            <div class="ag-search-bar-field">
                <input
                    ref={inputRef}
                    type="search"
                    class="ag-input ag-search-bar-input"
                    placeholder={resolvedPlaceholder}
                    aria-label={resolvedAriaLabel}
                    onCompositionStart={ime.onCompositionStart}
                    onCompositionEnd={ime.onCompositionEnd}
                    onInput={ime.onInput}
                    onBlur={ime.onBlur}
                    onKeyDown={handleKeyDown}
                />
                <button
                    type="button"
                    class="ag-btn ag-btn-ghost ag-btn-sm ag-search-bar-clear"
                    aria-label={resolvedClearAriaLabel}
                    title={resolvedClearAriaLabel}
                    data-search-clear="true"
                    onClick={handleClearAndCollapse}
                >
                    <IconClose size={15} />
                </button>
            </div>
        </div>
    );
}
