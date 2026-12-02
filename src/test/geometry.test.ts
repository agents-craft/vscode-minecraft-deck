import * as assert from 'node:assert';
import * as vscode from 'vscode';
import type { MeasureResult } from '../extension';

interface Controller {
  measure(): Promise<MeasureResult>;
}

/**
 * The design rests on one premise: the rectangle the webview reports, scaled by the device
 * pixel ratio, is a physical-pixel rectangle inside the VS Code window. This proves it on the
 * machine the test runs on and prints the numbers, so a person can compare them to the screen.
 */
suite('editor-area geometry', () => {
  test('the reported area is a physical rectangle inside the VS Code window', async function () {
    this.timeout(90_000);
    const extension = vscode.extensions.getExtension('agents-craft.vscode-minecraft-deck');
    if (!extension) {
      console.warn('[minesect] the extension under test was not found by its id');
    }
    await vscode.commands.executeCommand('minesect.openInEditor').then(
      () => undefined,
      () => undefined
    );
    const controller = (globalThis as unknown as { __minesect: Controller }).__minesect;
    assert.ok(controller, 'the extension did not publish its controller');

    const measured = await controller.measure();
    console.log('[minesect] measurement', JSON.stringify(measured, null, 2));
    const dump = process.env.MINESECT_DUMP;
    if (dump) {
      require('node:fs').writeFileSync(dump, JSON.stringify(measured, null, 2), 'utf8');
    }

    assert.ok(
      measured.computed.w > 200 && measured.computed.h > 200,
      `area too small: ${JSON.stringify(measured.computed)}`
    );
    assert.ok(measured.raw, 'the webview never reported its own measurement');
    assert.ok(
      measured.raw!.measured,
      'the webview was never calibrated by a pointer, so its origin is only the window client origin'
    );
    assert.ok(
      Math.abs(measured.computed.w - measured.raw!.width * measured.raw!.dpr) <= 2,
      `width ${measured.computed.w} is not the CSS width ${measured.raw!.width} times ${measured.raw!.dpr}`
    );
    assert.ok(measured.hostClient, `the sidecar could not report the window: ${measured.error}`);
    assert.strictEqual(
      measured.insideClient,
      true,
      `the area ${JSON.stringify(measured.computed)} is outside the window's client area ${JSON.stringify(
        measured.hostClient
      )}`
    );
    // The regression this guards: an origin equal to the client origin means the editor area's
    // offset from the window (activity bar, side bar, tab bar) was lost, and the game would
    // cover the whole workbench instead of just the editor.
    assert.ok(
      measured.computed.x > measured.hostClient!.x || measured.computed.y > measured.hostClient!.y,
      `the area ${JSON.stringify(measured.computed)} starts at the window client origin ${JSON.stringify(
        measured.hostClient
      )}: the editor area's offset was lost`
    );
  });
});
