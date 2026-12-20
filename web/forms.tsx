import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DrawerBody,
  DrawerHeader,
  DrawerHeaderTitle,
  Field,
  type FieldProps,
  makeStyles,
  mergeClasses,
  OverlayDrawer,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { DismissRegular } from "@fluentui/react-icons";
import type { FormEventHandler, ReactNode } from "react";
import { ErrorState, useUiStyles } from "./surfaces";

const useStyles = makeStyles({
  drawer: { width: "min(42rem, 100vw)", maxWidth: "100vw" },
  body: { paddingBottom: tokens.spacingVerticalXL },
});

type FormProps = {
  onSubmit: FormEventHandler<HTMLFormElement>;
  children: ReactNode;
  submitLabel?: string;
  busy?: boolean;
  error?: unknown;
  onCancel?: () => void;
  className?: string;
};

export function Form({
  onSubmit,
  children,
  submitLabel = "Save",
  busy,
  error,
  onCancel,
  className,
}: FormProps) {
  const ui = useUiStyles();
  return (
    <form
      className={mergeClasses(ui.stack, className)}
      aria-busy={busy}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onSubmit(event);
      }}
    >
      {children}
      {error != null && <ErrorState error={error} />}
      <div className={ui.actions}>
        {onCancel && (
          <Button type="button" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button
          type="submit"
          appearance="primary"
          disabled={busy}
          icon={busy ? <Spinner size="tiny" /> : undefined}
        >
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export function FormField({
  error,
  ...props
}: Pick<FieldProps, "children" | "required" | "hint"> & { label: string; error?: string }) {
  return <Field {...props} validationMessage={error} />;
}

type EditorProps = {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  busy?: boolean;
};

function CloseButton({ onClose, busy }: Pick<EditorProps, "onClose" | "busy">) {
  return (
    <Button
      type="button"
      appearance="subtle"
      disabled={busy}
      aria-label="Close"
      icon={<DismissRegular />}
      onClick={onClose}
    />
  );
}

export function EditorDrawer({ open, title, onClose, busy, children }: EditorProps) {
  const styles = useStyles();
  return (
    <OverlayDrawer
      open={open}
      position="end"
      className={styles.drawer}
      onOpenChange={(_, data) => {
        if (!busy && !data.open) onClose();
      }}
    >
      <DrawerHeader>
        <DrawerHeaderTitle action={<CloseButton onClose={onClose} busy={busy} />}>{title}</DrawerHeaderTitle>
      </DrawerHeader>
      <DrawerBody className={styles.body}>{children}</DrawerBody>
    </OverlayDrawer>
  );
}

export function FormDialog({ title, onClose, busy, children, open }: EditorProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!busy && !data.open) onClose();
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle action={<CloseButton onClose={onClose} busy={busy} />}>{title}</DialogTitle>
          <DialogContent>{children}</DialogContent>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

type ConfirmProps = Pick<EditorProps, "open" | "title" | "busy"> & {
  message: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  confirmLabel?: string;
  error?: unknown;
};

export function ConfirmDialog({
  title,
  message,
  open,
  onCancel,
  onConfirm,
  confirmLabel = "Confirm",
  busy,
  error,
}: ConfirmProps) {
  return (
    <Dialog
      modalType="alert"
      open={open}
      onOpenChange={(_, data) => {
        if (!busy && !data.open) onCancel();
      }}
    >
      <DialogSurface>
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent>
            {message}
            {error != null && <ErrorState error={error} />}
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
            <Button appearance="primary" disabled={busy} onClick={onConfirm}>
              {confirmLabel}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
