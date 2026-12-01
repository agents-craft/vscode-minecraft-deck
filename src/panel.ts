import * as vscode from 'vscode';
import { Rect } from './protocol';

/** What the webview reports about itself, in CSS pixels and device-pixel ratio. */
export interface Geometry {
  screenX: number;
  screenY: number;
  left: number;
  top: number;
  width: number;
  height: number;
  dpr: number;
}

/** The window's non-client frame, in physical pixels: client origin minus window origin. */
export interface Inset {
  x: number;
  y: number;
}

/**
 * Converts the webview's own measurement into physical screen pixels.
 *
 * `window.screenX`/`screenY` are the *window's* outer edge (they stay the window's position even
 * inside an iframe), while the element's rectangle is relative to the webview's viewport, which
 * starts at the client area. So the frame — the difference between the window and its client
 * area — has to be added back, or the game sits a border-width up and to the left.
 */
export function toPhysical(geometry: Geometry, inset: Inset = { x: 0, y: 0 }): Rect {
  const scale = geometry.dpr > 0 ? geometry.dpr : 1;
  return {
    x: Math.round((geometry.screenX + geometry.left) * scale) + inset.x,
    y: Math.round((geometry.screenY + geometry.top) * scale) + inset.y,
    w: Math.max(1, Math.round(geometry.width * scale)),
    h: Math.max(1, Math.round(geometry.height * scale)),
  };
}

/** The frame a window's client area sits inside, from the two rectangles the sidecar reports. */
export function frameInset(
  window: Rect | null | undefined,
  client: Rect | null | undefined
): Inset {
  if (!window || !client) {
    return { x: 0, y: 0 };
  }
  return { x: client.x - window.x, y: client.y - window.y };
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
        screenX: window.screenX,
        screenY: window.screenY,
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        dpr: window.devicePixelRatio || 1,
        zoom: (window.outerWidth || 0) / (window.innerWidth || 1)
      }
    });
  }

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
