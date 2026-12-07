import assert from "node:assert/strict";
import test from "node:test";
import {
  bindInstallerStatus,
  DEFAULT_INSTALLER_STATUS,
  installerStageIndex,
  isTerminalReadyPhase,
  shouldStartInstallerDrag,
} from "../src/installerState.ts";

test("bindInstallerStatus preserves live events and prevents late initial overwrite", async () => {
  const listeners = [];
  let latest = null;
  let releaseInitial;

  const stop = bindInstallerStatus({
    listenStatus: async (handler) => {
      listeners.push(handler);
      return () => {
        const idx = listeners.indexOf(handler);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    readInitial: () =>
      new Promise((resolve) => {
        releaseInitial = resolve;
      }),
    onStatus: (next) => {
      latest = next;
    },
  });

  await Promise.resolve();
  listeners[0]({
    ...DEFAULT_INSTALLER_STATUS,
    phase: "downloading",
    stepIndex: 1,
    progress: 48,
  });
  releaseInitial({
    ...DEFAULT_INSTALLER_STATUS,
    phase: "starting",
    stepIndex: 0,
  });
  await Promise.resolve();

  assert.equal(latest.phase, "downloading");
  assert.equal(latest.progress, 48);
  stop();
  assert.equal(listeners.length, 0);
});

test("shouldStartInstallerDrag excludes interactive elements and non-primary clicks", () => {
  assert.equal(shouldStartInstallerDrag({ button: 0, target: { tagName: "MAIN", parentElement: null } }), true);
  assert.equal(shouldStartInstallerDrag({ button: 2, target: { tagName: "MAIN", parentElement: null } }), false);
  assert.equal(
    shouldStartInstallerDrag({
      button: 0,
      target: { tagName: "SPAN", parentElement: { tagName: "BUTTON", parentElement: null } },
    }),
    false,
  );
  assert.equal(installerStageIndex({ ...DEFAULT_INSTALLER_STATUS, stepIndex: 9 }), 2);
  assert.equal(isTerminalReadyPhase("installed"), true);
  assert.equal(isTerminalReadyPhase("up_to_date"), true);
  assert.equal(isTerminalReadyPhase("downloading"), false);
});
