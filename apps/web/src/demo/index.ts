// Demo start, called from main.tsx once the shell is on screen: open the scene, then tell the page around it.
import { startBridge } from "./bridge";
import { demoParams } from "./flags";
import { openScene } from "./scenes";

export async function runDemo(sessionStarted: Promise<unknown>): Promise<void> {
  const bridge = startBridge();
  if (window.parent === window) void import("./DemoBar").then((m) => m.mountDemoBar());
  let failed = false;
  try {
    await sessionStarted;
    await openScene();
  } catch (err) {
    failed = true;
    console.warn("the demo scene could not be opened", err);
  } finally {
    // Whatever the scene could show, the page around is told, so its poster never waits for a state that cannot come.
    bridge.ready(demoParams().scene, failed);
  }
}
