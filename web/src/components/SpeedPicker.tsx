import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

import { nextRate, ratesIncluding } from "../lib/player";

export function SpeedPicker({ rate, onChange }: { rate: number; onChange: (rate: number) => void }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const options = ratesIncluding(rate);

  function focusOption(index: number, center = false) {
    const list = menu.current;
    const option = list?.querySelectorAll("button")[index];
    if (!list || !option) return;
    option.focus({ preventScroll: true });
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (center && option.offsetHeight > 0) {
      // Start on a whole row so the current speed has complete neighbors on either side.
      const rowsAbove = Math.floor(list.clientHeight / option.offsetHeight / 2);
      const firstRow = list.querySelector("button")?.offsetTop ?? 0;
      list.scrollTop = top - firstRow - rowsAbove * option.offsetHeight;
    } else if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  useLayoutEffect(() => {
    if (open) focusOption(Math.max(0, ratesIncluding(rate).indexOf(rate)), true);
  }, [open, rate]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);

  function close() {
    trigger.current?.focus();
    setOpen(false);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    const buttons = Array.from(menu.current?.querySelectorAll("button") ?? []);
    const index = buttons.findIndex((button) => button === event.target);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      if (event.key === "ArrowDown") focusOption(options.indexOf(nextRate(options[index], options)));
      else if (event.key === "ArrowUp") focusOption((index + options.length - 1) % options.length);
      else focusOption(event.key === "Home" ? 0 : options.length - 1);
    }
  }

  return (
    <div className="rate-picker" ref={root} onBlur={(event) => {
      // Safari can clear focus before dispatching an option click. Outside clicks are handled on pointerdown.
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
      <button
        ref={trigger} type="button" className="btn btn-sm rate-btn"
        aria-label={`Playback speed: ${rate}×`} aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {rate}× <span aria-hidden="true" className="rate-caret" />
      </button>
      {open && (
        <div className="rate-options" id={id} ref={menu} role="menu" aria-label="Playback speed" onKeyDown={handleKey}>
          {options.map((value) => (
            <button
              key={value} type="button" role="menuitemradio" aria-checked={value === rate} tabIndex={-1}
              onClick={() => { onChange(value); close(); }}
            >
              {value}× {value === rate && <span aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
