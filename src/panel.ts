import * as vscode from 'vscode';
import { Rect } from './protocol';

/** What the webview reports about itself, in CSS pixels and device-pixel ratio. */
export interface Geometry {
  /**
   * Screen position of the webview's top-left corner, in CSS pixels.
   *
   * This cannot come from `window.screenX`: inside an iframe that stays the *window's* outer
   * edge, while the element rectangle is relative to the webview's viewport, so the two cancel
   * out and the result is always the window's client origin — the editor area's offset from the
   * window (activity bar, side bar, tab bar) is lost and the game covers the whole workbench.
   * A pointer event carries the absolute screen position (`screenX`) next to the viewport
   * relative one (`clientX`), and their difference is the viewport's real screen origin.
   */
  originX: number;
  originY: number;
  width: number;
  height: number;
  dpr: number;
  /** True when the origin came from a pointer, false when only the window position was known. */
  measured: boolean;
}

/**
 * Converts the webview's own measurement into physical screen pixels.
 *
 * The origin is already absolute on screen, so it only needs the device-pixel ratio. No window
 * frame offset is applied: such an offset only maps a window-relative rectangle into the client
 * area, while this rectangle is screen-relative already.
 */
export function toPhysical(geometry: Geometry): Rect {
  const scale = geometry.dpr > 0 ? geometry.dpr : 1;
  return {
    x: Math.round(geometry.originX * scale),
    y: Math.round(geometry.originY * scale),
    w: Math.max(1, Math.round(geometry.width * scale)),
    h: Math.max(1, Math.round(geometry.height * scale)),
  };
}

interface PanelHooks {
  onGeometry(geometry: Geometry): void;
  onMessage(message: string): void;
  onDispose(): void;
}

/** The editor where the game shows: a black surface that reports the area it covers. */
export class GamePanel {
  private readonly panel: vscode.WebviewPanel;
  private last?: Geometry;

  constructor(
    extensionUri: vscode.Uri,
    private readonly hooks: PanelHooks
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'minesect.game',
      'MineSect',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri],
      }
    );
    this.panel.webview.html = this.html();
    this.panel.webview.onDidReceiveMessage((message: unknown) => this.onMessage(message));
    this.panel.onDidDispose(() => this.hooks.onDispose());
  }

  /** The webview's own measurement, in CSS pixels, as last reported. */
  get geometry(): Geometry | undefined {
    return this.last;
  }

  reveal(): void {
    this.panel.reveal(undefined, true);
  }

  dispose(): void {
    this.panel.dispose();
  }

  /** Asks the webview to measure itself again (the webview answers with `geometry`). */
  measure(): void {
    void this.panel.webview.postMessage({ type: 'measure' });
  }

  setStatus(text: string, tone: 'info' | 'error' = 'info'): void {
    void this.panel.webview.postMessage({ type: 'status', text, tone });
  }

  private onMessage(message: unknown): void {
    const data = message as { type?: string; geometry?: Geometry; text?: string };
    if (data?.type === 'geometry' && data.geometry) {
      this.last = data.geometry;
      this.hooks.onGeometry(data.geometry);
      return;
    }
    if (data?.type === 'log' && data.text) {
      this.hooks.onMessage(data.text);
    }
  }

  private html(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #1e1e1e; }
  body { font-family: var(--vscode-font-family); color: #c9c9c9; display: grid; place-items: center; }
  .card { max-width: 46rem; padding: 1.5rem 2rem; line-height: 1.7; text-align: left; }
  h1 { font-size: 1.1rem; font-weight: 600; margin: 0 0 .75rem; color: #e6e6e6; }
  code { background: #2a2a2a; padding: .1rem .35rem; border-radius: 3px; font-size: .9em; }
  #status { margin-top: 1rem; font-size: .85rem; color: #8f8f8f; white-space: pre-wrap; }
  #status[data-tone="error"] { color: #f48771; }
  #probe { position: absolute; inset: 0; pointer-events: none; border: 1px solid #3a3a3a; }
</style>
</head>
<body>
  <div id="probe"></div>
  <div class="card">
    <h1>MineSect 游戏区</h1>
    <div>游戏窗口会被放到这块区域上。先启动游戏（或运行 <code>MineSect: 启动游戏并嵌入</code>），再运行 <code>MineSect: 在编辑器区打开游戏窗口</code>。</div>
    <div id="status">正在测量区域…</div>
  </div>
<script>
  const vscode = acquireVsCodeApi();
  const probe = document.getElementById('probe');
  const status = document.getElementById('status');

  function measure() {
    const rect = probe.getBoundingClientRect();
    vscode.postMessage({
      type: 'geometry',
      geometry: {
        // The viewport's own screen origin, from the pointer calibration below. Until a
        // pointer has shown it, no geometry is reported at all, so the game is never placed
        // on a guessed rectangle.
        originX: origin ? origin.x : 0,
        originY: origin ? origin.y : 0,
        width: rect.width,
        height: rect.height,
        dpr: window.devicePixelRatio || 1,
        measured: !!origin
      }
    });
  }

  // A pointer event knows both where it is on screen (screenX) and where it is in this
  // viewport (clientX), so their difference is the viewport's absolute origin. The screen
  // position comes from the event itself, which is why it survives the iframe.
  let origin = null;

  function calibrate(event) {
    if (typeof event.screenX !== 'number' || typeof event.clientX !== 'number') {
      return;
    }
    origin = {
      x: event.screenX - event.clientX,
      y: event.screenY - event.clientY
    };
    schedule();
  }

  window.addEventListener('pointermove', calibrate, true);
  window.addEventListener('pointerdown', calibrate, true);
  window.addEventListener('mousemove', calibrate, true);

  let frame = 0;
  function schedule() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(measure);
  }

  window.addEventListener('resize', schedule);
  document.addEventListener('visibilitychange', schedule);
  new ResizeObserver(schedule).observe(probe);
  setInterval(measure, 1000);

  window.addEventListener('message', (event) => {
    const data = event.data || {};
    if (data.type === 'measure') { measure(); }
    if (data.type === 'status') {
      status.textContent = data.text || '';
      status.dataset.tone = data.tone || 'info';
    }
  });

  measure();
</script>
</body>
</html>`;
  }
}
