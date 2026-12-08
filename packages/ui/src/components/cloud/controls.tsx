/**
 * Accessible form controls for the cloud screens (React Aria), styled with
 * the shared `pp-*` classes.
 */

import { useState, type ReactNode } from "react";
import {
  Button,
  Input,
  Label,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  type Key,
} from "react-aria-components";

export function ActionButton({
  children,
  onPress,
  primary,
  danger,
  disabled,
  type = "button",
}: {
  children: ReactNode;
  onPress?: () => void;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  type?: "button" | "submit";
}) {
  const cls = ["pp-button", primary && "pp-button-primary", danger && "pp-button-danger"]
    .filter(Boolean)
    .join(" ");
  return (
    <Button className={cls} onPress={onPress} isDisabled={disabled} type={type}>
      {children}
    </Button>
  );
}

export function LinkButton({ children, onPress }: { children: ReactNode; onPress: () => void }) {
  return (
    <Button className="pp-link-button" onPress={onPress}>
      {children}
    </Button>
  );
}

export function TextInput({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  autoFocus,
  maxLength,
  wide,
  onSubmit,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: "text" | "password";
  autoFocus?: boolean;
  maxLength?: number;
  wide?: boolean;
  onSubmit?: () => void;
}) {
  return (
    <TextField
      className="pp-field"
      value={value}
      onChange={onChange}
      type={type}
      autoFocus={autoFocus}
      maxLength={maxLength}
      onKeyDown={(e) => {
        if (e.key === "Enter" && onSubmit) {
          e.preventDefault();
          onSubmit();
        }
      }}
    >
      <Label className="pp-field-label">{label}</Label>
      <Input className={wide ? "pp-input pp-input-wide" : "pp-input"} placeholder={placeholder} />
    </TextField>
  );
}

/** Up to a handful of mutually exclusive options as inline chips. */
export function Chips<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { id: T; label: ReactNode; disabled?: boolean }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <ToggleButtonGroup
      aria-label={label}
      className="pp-chips"
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={new Set<Key>([value])}
      onSelectionChange={(keys) => {
        const next = [...keys][0];
        if (next !== undefined) onChange(String(next) as T);
      }}
    >
      {options.map((o) => (
        <ToggleButton key={o.id} id={o.id} className="pp-chip" isDisabled={o.disabled}>
          {o.label}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}

/** A destructive action that asks inline before it happens. */
export function ConfirmButton({
  children,
  confirm,
  onConfirm,
}: {
  children: ReactNode;
  confirm: ReactNode;
  onConfirm: () => Promise<void> | void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!asking) return <LinkButton onPress={() => setAsking(true)}>{children}</LinkButton>;
  return (
    <span className="pp-row pp-confirm">
      <span className="pp-small">{confirm}</span>
      <ActionButton
        danger
        disabled={busy}
        onPress={async () => {
          setBusy(true);
          try {
            await onConfirm();
          } finally {
            setBusy(false);
            setAsking(false);
          }
        }}
      >
        Yes
      </ActionButton>
      <LinkButton onPress={() => setAsking(false)}>No</LinkButton>
    </span>
  );
}

/** Run an action, keeping its error visible next to the control that caused it. */
export function useAction() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run, clear: () => setError(null) };
}

export function ErrorLine({ error }: { error: string | null }) {
  return error ? (
    <div className="pp-status-err pp-small" role="alert">
      {error}
    </div>
  ) : null;
}

/** Copies text, and says whether it worked. */
export function CopyButton({ label, text }: { label: string; text: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <ActionButton
      onPress={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setState("copied");
        } catch {
          setState("failed");
        }
      }}
    >
      {state === "copied" ? "Copied" : state === "failed" ? "Could not copy" : label}
    </ActionButton>
  );
}
