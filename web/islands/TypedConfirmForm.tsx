import type { ComponentChildren } from "preact";
import { useRef } from "preact/hooks";
import { useSignal } from "@preact/signals";
import ConfirmModal from "./ConfirmModal.tsx";

interface Props {
  title: string;
  warning: string;
  confirmPhrase: string;
  confirmField: string;
  primaryLabel: string;
  class?: string;
  children: ComponentChildren;
}

export default function TypedConfirmForm(
  {
    title,
    warning,
    confirmPhrase,
    confirmField,
    primaryLabel,
    class: cls = "inline-form",
    children,
  }: Props,
) {
  const open = useSignal(false);
  const form = useRef<HTMLFormElement>(null);
  const typed = useRef<HTMLInputElement>(null);

  const submitConfirmed = () => {
    if (!form.current || !typed.current) return;

    typed.current.value = confirmPhrase;
    open.value = false;
    form.current.submit();
  };

  return (
    <form
      method="POST"
      class={cls}
      ref={form}
      onSubmit={(e) => {
        e.preventDefault();
        open.value = true;
      }}
    >
      <input type="hidden" name={confirmField} ref={typed} />
      {children}
      <ConfirmModal
        open={open.value}
        title={title}
        body={warning}
        confirmPhrase={confirmPhrase}
        primaryLabel={primaryLabel}
        onCancel={() => {
          open.value = false;
        }}
        onConfirm={submitConfirmed}
      />
    </form>
  );
}
