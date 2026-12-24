import { useEffect, useState } from 'react';
import BrowserPane, { type BrowserPaneProps } from './BrowserPane';
import { useKeepRendering } from '../../utils/browser-keep-rendering';
import { hibernationDelayMs } from '../../utils/browser-hibernation';

/** Hidden unleased pages may sleep; moving a mounted pane only releases its slot. */
export default function HibernatingBrowserPane({
  hibernateAfterMinutes,
  ...props
}: BrowserPaneProps & { hibernateAfterMinutes: number }) {
  // Main's auth-popup pins share this gate with automation leases: an opener
  // must not disappear while its popup is returning a sign-in result.
  const keepRendering = useKeepRendering(props.surfaceId);
  const delay = hibernationDelayMs({
    minutes: hibernateAfterMinutes,
    visible: props.visible ?? true,
    keepRendering,
  });
  const [asleep, setAsleep] = useState(false);

  useEffect(() => {
    if (delay === null) {
      setAsleep(false);
      return;
    }
    const timer = setTimeout(() => setAsleep(true), delay);
    return () => clearTimeout(timer);
  }, [delay]);

  useEffect(() => {
    // Child cleanup releases the slot before this passive effect asks main to sleep.
    if (asleep && delay !== null) void window.wmux.browser.hibernateView(props.surfaceId).catch(() => {});
  }, [asleep, delay, props.surfaceId]);

  // `delay !== null` as well as `asleep`: a surface shown again wakes in the
  // same render, not one effect later, so it never paints the placeholder.
  if (asleep && delay !== null) {
    return <div className="browser-pane browser-pane--hibernated" data-hibernated="true" />;
  }
  return <BrowserPane {...props} />;
}
