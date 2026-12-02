import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { GamePanel, Geometry, toPhysical } from './panel';
import { EmbedMode, Rect } from './protocol';
import { Sidecar, clientName, resolveConfiguredPath } from './sidecar';

/** What `measure` reports: the editor area, the window it must land inside, and the verdict. */
export interface MeasureResult {
  computed: Rect;
  raw?: Geometry;
  dpr?: number;
  hostWindow: Rect | null;
  hostClient: Rect | null;
  insideClient: boolean | null;
  error: string | null;
}

/** The game panel, the sidecar, and keeping the game on the panel. */
class Controller implements vscode.Disposable {
  private readonly sidecar: Sidecar;
  private panel?: GamePanel;
  private attached = false;
  private moveTimer?: NodeJS.Timeout;
  private lastRect?: Rect;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.sidecar = new Sidecar(context);
    this.sidecar.on('log', (line: string) => console.log('[minesect]', line));
    this.sidecar.on('windowLost', (reason: string) => {
      this.attached = false;
      this.panel?.setStatus(`游戏窗口已关闭：${reason}`, 'error');
    });
    this.sidecar.on('exit', () => {
      this.attached = false;
    });
  }

  /**
   * The window's frame, in physical pixels: the webview reports positions against the window's
   * outer edge, while the editor area lives in the client area, so `x`/`y` need this offset.
   */
  private async frame(): Promise<{ window: Rect | null; client: Rect | null }> {
    const reply = await this.sidecar.pick();
    const body = reply.body?.event === 'ok' ? reply.body : undefined;
    return { window: body?.host?.rect ?? null, client: body?.host_client ?? null };
  }

  /** The webview's area, reusing the last report only when a pointer already calibrated it. */
  private area(panel: GamePanel): Geometry | null {
    const geometry = panel.geometry;
    return geometry?.measured ? geometry : null;
  }

  /**
   * The rectangle the game should cover, now that the webview has measured itself.
   *
   * The webview reports an absolute screen origin, so no window frame offset is applied: that
   * offset only maps window-relative rectangles into the client area.
   */
  private async rectFor(geometry: Geometry): Promise<Rect> {
    return toPhysical(geometry);
  }

  /**
   * Measures the editor area and the VS Code window together: what the webview reported, what it
   * becomes in physical pixels, and the window rectangles it must land inside.
   */
  async measure(): Promise<MeasureResult> {
    const panel = await this.openPanel();
    const geometry = this.area(panel) ?? (await this.waitForGeometry(panel));
    const frame = await this.frame();
    const computed = toPhysical(geometry);
    const client = frame.client;
    return {
      computed,
      raw: geometry,
      dpr: geometry.dpr,
      hostWindow: frame.window,
      hostClient: client,
      insideClient: client
        ? computed.x >= client.x - 2 &&
          computed.y >= client.y - 2 &&
          computed.x + computed.w <= client.x + client.w + 2 &&
          computed.y + computed.h <= client.y + client.h + 2
        : null,
      error: null,
    };
  }

  private mode(): EmbedMode {
    return vscode.workspace.getConfiguration('minesect').get<EmbedMode>('embedMode', 'auto');
  }

  /** The configured `horizon-client.exe` path, resolved for display, or empty when unset. */
  private clientPathSetting(): string {
    const configured = vscode.workspace.getConfiguration('minesect').get<string>('clientPath', '');
    if (!configured) {
      return '（未设置，使用进程名）';
    }
    const resolved = resolveConfiguredPath(configured);
    return `${resolved}${existsSync(resolved) ? '' : '（文件不存在）'}`;
  }

  /** The sidecar reads the client executable once at startup, so a change needs a new one. */
  restartSidecar(): void {
    this.attached = false;
    this.sidecar.restart();
    this.panel?.setStatus('游戏可执行文件设置已更新，下次接管会重新查找窗口。');
  }

  /**
   * Asks for the game executable and stores it in the user's settings.
   *
   * Writing the path by hand is error-prone on Windows, and the setting is the only thing the
   * extension needs to find the window, so a file dialog is the natural way in.
   */
  async pickClientPath(): Promise<void> {
    const config = vscode.workspace.getConfiguration('minesect');
    const current = config.get<string>('clientPath', '');
    const picked = await vscode.window.showOpenDialog({
      title: '选择 horizon-client.exe',
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      filters: { '可执行文件': ['exe'] },
      defaultUri: current
        ? vscode.Uri.file(resolveConfiguredPath(current))
        : vscode.workspace.workspaceFolders?.[0]?.uri,
    });
    const target = picked?.[0];
    if (!target) {
      return;
    }
    await config.update('clientPath', target.fsPath, vscode.ConfigurationTarget.Global);
    void vscode.window.showInformationMessage(
      `MineSect 已使用 ${path.basename(target.fsPath)}：${target.fsPath}`
    );
  }

  /** Opens the editor-area panel that the game covers. */
  async openPanel(): Promise<GamePanel> {
    if (this.panel) {
      this.panel.reveal();
      return this.panel;
    }
    const panel = new GamePanel(this.context.extensionUri, {
      onGeometry: (geometry) => this.onGeometry(geometry),
      onMessage: (text) => console.log('[minesect]', text),
      onDispose: () => {
        this.panel = undefined;
        const autoDetach = vscode.workspace
          .getConfiguration('minesect')
          .get<boolean>('autoDetachOnPanelClose', true);
        if (autoDetach && this.attached) {
          void this.sidecar.detach();
          this.attached = false;
        }
      },
    });
    this.panel = panel;
    return panel;
  }

  private onGeometry(geometry: Geometry): void {
    if (!this.attached) {
      this.panel?.setStatus(
        geometry.measured
          ? '区域已测量。运行“MineSect: 在编辑器区打开游戏窗口”把游戏放上来。'
          : '正在等待鼠标校准区域…请在面板内移动一下鼠标。'
      );
      return;
    }
    if (!geometry.measured) {
      return;
    }
    void this.rectFor(geometry).then((rect) => {
      this.lastRect = rect;
      this.scheduleMove(rect);
    });
  }

  private scheduleMove(rect: Rect): void {
    if (this.moveTimer) {
      return;
    }
    this.moveTimer = setTimeout(async () => {
      this.moveTimer = undefined;
      if (!this.attached) {
        return;
      }
      const reply = await this.sidecar.move(rect);
      if (!reply.ok) {
        this.attached = false;
        this.panel?.setStatus(`窗口已脱离游戏：${reply.error}`, 'error');
      }
    }, 60);
  }

  /** Embeds the running game, waiting a little for it to open its window. */
  async attach(timeoutMs = 30_000): Promise<void> {
    const panel = await this.openPanel();
    const geometry = this.area(panel) ?? (await this.waitForGeometry(panel));
    const rect = await this.rectFor(geometry);
    this.lastRect = rect;
    const deadline = Date.now() + timeoutMs;
    let lastError = '';
    this.panel?.setStatus('正在寻找游戏窗口…');
    while (Date.now() < deadline) {
      const reply = await this.sidecar.attach(rect, this.mode());
      if (reply.ok) {
        this.attached = true;
        const mode = reply.body?.event === 'ok' ? reply.body.mode : undefined;
        const title = reply.body?.event === 'ok' ? reply.body.game?.title : undefined;
        this.panel?.setStatus(
          `已接管游戏窗口${title ? `「${title}」` : ''}（${
            mode === 'follow' ? '贴合跟随' : '子窗口嵌入'
          }）。`
        );
        await this.sidecar.focus();
        return;
      }
      lastError = reply.error ?? '未知错误';
      if (!/no visible|找不到|没有|could not find/.test(lastError)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(lastError || '连接游戏窗口超时');
  }

  /**
   * Waits until a pointer has calibrated the webview at least once.
   *
   * A webview cannot work out where it sits on screen by itself: inside an iframe its element
   * rectangle starts at the viewport origin and `window.screenX` is the whole window's position,
   * so only a pointer event carries both coordinates. The sidecar therefore moves the pointer
   * into the panel once and puts it back, which keeps the calibration automatic.
   */
  private async waitForGeometry(panel: GamePanel, timeoutMs = 30_000): Promise<Geometry> {
    const points = await this.probePoints();
    const deadline = Date.now() + timeoutMs;
    let index = 0;
    while (Date.now() < deadline) {
      panel.measure();
      const geometry = panel.geometry;
      if (geometry?.measured) {
        return geometry;
      }
      if (index < points.length) {
        await this.sidecar.probe(points[index]);
        index += 1;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('编辑器区还没有测量完成，请把鼠标移到游戏面板里再试一次。');
  }

  /**
   * Points for the sidecar to drop the pointer on, in the order that finds the panel fastest.
   *
   * The panel sits in the editor area, which is the part of the client area right of the side
   * bar and above the panel area, but how large each of those is depends on the layout the user
   * chose. Trying a few well-spread points inside the client area covers the common layouts
   * without knowing any of them.
   */
  private async probePoints(): Promise<Rect[]> {
    const { client } = await this.frame();
    if (!client) {
      return [];
    }
    const at = (fx: number, fy: number): Rect => ({
      x: Math.round(client.x + client.w * fx),
      y: Math.round(client.y + client.h * fy),
      w: 1,
      h: 1,
    });
    return [at(0.35, 0.3), at(0.25, 0.25), at(0.45, 0.35), at(0.3, 0.4), at(0.5, 0.3)];
  }

  async detach(): Promise<void> {
    this.attached = false;
    const reply = await this.sidecar.detach();
    if (!reply.ok) {
      throw new Error(reply.error ?? '未知错误');
    }
    this.panel?.setStatus('游戏窗口已放回原处。');
  }

  async focusGame(): Promise<void> {
    const reply = await this.sidecar.focus();
    if (!reply.ok) {
      throw new Error(reply.error ?? '未知错误');
    }
  }

  /** Starts `horizon-launcher play` and attaches as soon as its window appears. */
  async launch(): Promise<void> {
    const config = vscode.workspace.getConfiguration('minesect');
    const configured = config.get<string>('launcherPath', '');
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const candidates = [
      configured,
      workspaceRoot && path.join(workspaceRoot, 'MineSect', 'launcher', 'target', 'release', 'horizon-launcher.exe'),
      workspaceRoot && path.join(workspaceRoot, 'MineSect', 'launcher', 'target', 'debug', 'horizon-launcher.exe'),
    ].filter((candidate): candidate is string => !!candidate);
    const launcher = candidates.find((candidate) => existsSync(candidate));
    if (!launcher) {
      throw new Error(
        '找不到 horizon-launcher.exe。请设置 minesect.launcherPath，或先在 MineSect 子模块里 cargo build --release。'
      );
    }
    const args = config.get<string[]>('launcherArgs', ['play']);
    await this.openPanel();
    this.panel?.setStatus(`正在启动：${path.basename(launcher)} ${args.join(' ')}`);
    const child = spawn(launcher, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    await this.attach(180_000);
  }

  async diagnose(): Promise<string> {
    const reply = await this.sidecar.pick();
    if (!reply.ok) {
      return `sidecar 出错：${reply.error}`;
    }
    const body = reply.body?.event === 'ok' ? reply.body : undefined;
    const lines = [
      `平台：${process.platform}-${process.arch}`,
      `VS Code：${vscode.version}`,
      `编辑器区：${this.lastRect ? JSON.stringify(this.lastRect) : '尚未测量'}`,
      `模式设置：${this.mode()}`,
      `游戏进程名：${clientName()}`,
      `游戏路径设置：${this.clientPathSetting()}`,
      `VS Code 窗口：${body?.host ? `${body.host.exe} (pid ${body.host.pid}) ${JSON.stringify(body.host.rect)}` : '未找到'}`,
      `游戏窗口：${body?.game ? `${body.game.exe} (pid ${body.game.pid})「${body.game.title}」${JSON.stringify(body.game.rect)}` : '未找到'}`,
    ];
    return lines.join('\n');
  }

  dispose(): void {
    this.sidecar.dispose();
  }
}

function report(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  void vscode.window.showErrorMessage(`MineSect：${message}`);
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new Controller(context);
  context.subscriptions.push(controller);
  // The one handle worth having from outside a command: the integration test measures the
  // editor area and the window, and returns the verdict.
  (globalThis as Record<string, unknown>).__minesect = controller;

  const guard = (run: () => Promise<unknown>) => async () => {
    try {
      await run();
    } catch (error) {
      report(error);
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('minesect.clientPath') ||
        event.affectsConfiguration('minesect.clientExe')
      ) {
        controller.restartSidecar();
      }
    }),
    vscode.commands.registerCommand(
      'minesect.openInEditor',
      guard(async () => {
        await controller.openPanel();
        await controller.attach();
      })
    ),
    vscode.commands.registerCommand(
      'minesect.attach',
      guard(() => controller.attach())
    ),
    vscode.commands.registerCommand(
      'minesect.launch',
      guard(() => controller.launch())
    ),
    vscode.commands.registerCommand(
      'minesect.detach',
      guard(() => controller.detach())
    ),
    vscode.commands.registerCommand(
      'minesect.focusGame',
      guard(() => controller.focusGame())
    ),
    vscode.commands.registerCommand(
      'minesect.diagnose',
      guard(async () => {
        const details = await controller.diagnose();
        await vscode.window.showInformationMessage(details, { modal: true, detail: details }, '复制');
      })
    ),
    vscode.commands.registerCommand(
      'minesect.pickClientPath',
      guard(() => controller.pickClientPath())
    )
  );
}

export function deactivate(): void {
  // The controller's `dispose` detaches the game and stops the sidecar.
}
