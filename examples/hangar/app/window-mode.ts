// The main window's close button from its page: Hangar's windows are opened and shown by the window
// manager in the app's process (lib/tray-driver.ts, through the `hangar` extension's `open`); a page
// only hides its own window. Hangar stays an accessory app (`desktop.app.dock:
// "while-window-open"`): the packaged app's Dock helper shows a Dock icon while a full window does
// and goes away with it, so hiding a window changes no activation policy.

import { hideWindow } from "denext/desktop/window";
import { hangar } from "./hangar-client.ts";

/** Hide this window (the main window's close button): the app stays in the tray. */
export async function hide(): Promise<void> {
  await hideWindow().catch(() => {});
}

/** Open (or bring back) the full window for `path`: `"/"` is the library, the main window. */
export async function openFull(path: string): Promise<void> {
  await hangar.open({ path });
}
