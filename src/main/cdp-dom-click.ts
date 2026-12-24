/** DOM-only clicks deliberately do not request Chromium or OS user activation. */
export const BROWSER_CLICK_WORLD = 1001;

/** Serialized into the guest's isolated world; it must not close over main-process values. */
export function dispatchBrowserDomClick(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) {
    throw new Error('Browser click point is outside the viewport');
  }
  let target = document.elementFromPoint(x, y);
  if (!target) throw new Error('Browser click has no DOM target');
  while (target.shadowRoot) {
    const inner = target.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === target) break;
    target = inner;
  }
  const ancestors: Element[] = [];
  for (let node: Element | null = target; node;) {
    ancestors.push(node);
    node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host ?? null);
  }
  for (const element of ancestors) {
    if (element.matches('iframe, frame, object, embed')) throw new Error('Browser DOM clicks do not support embedded frames');
    if (element.matches(':disabled, [inert], [aria-disabled="true"]')) throw new Error('Browser click target is disabled');
    const control = element instanceof HTMLLabelElement ? element.control : element;
    if (control?.matches(':disabled')) throw new Error('Browser click control is disabled');
    if (control instanceof HTMLInputElement && ['file', 'color'].includes(control.type)) {
      throw new Error('Browser DOM clicks cannot open a trusted picker');
    }
    if (control instanceof HTMLSelectElement) throw new Error('Browser DOM clicks cannot open a native select picker');
  }
  const init: MouseEventInit = {
    bubbles: true, composed: true, cancelable: true,
    clientX: x, clientY: y, button: 0, buttons: 1, detail: 1,
  };
  const pointer = (type: string, buttons: number): boolean => target!.dispatchEvent(new PointerEvent(type, {
    ...init, buttons, pointerId: 1, pointerType: 'mouse', isPrimary: true,
    pressure: buttons ? 0.5 : 0, width: 1, height: 1,
  }));
  const mouse = (type: string, buttons: number): boolean => target!.dispatchEvent(new MouseEvent(type, { ...init, buttons }));
  const pointerAllowed = pointer('pointerdown', 1);
  const mouseAllowed = mouse('mousedown', 1);
  if (pointerAllowed && mouseAllowed && target.isConnected) {
    const focusable = ancestors.find(element => element.matches('input, textarea, button, a[href], [tabindex], [contenteditable]:not([contenteditable="false"])'));
    if (focusable instanceof HTMLElement) focusable.focus({ preventScroll: true });
  }
  // Event handlers may remove the target. Never hit-test again or redirect the click.
  pointer('pointerup', 0);
  mouse('mouseup', 0);
  mouse('click', 0);
}
