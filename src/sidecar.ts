import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Command, EmbedMode, Reply, Rect } from './protocol';
import { clientExeName, resolveAgainst } from './paths';

/**
 * Resolves a configured path against the first workspace folder.
 *
 * The setting is written by hand in `settings.json`, where a relative path is far easier to
 * read than an absolute one, and the workspace is what "relative" can sensibly mean here.
 */
export function resolveConfiguredPath(configured: string): string {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return resolveAgainst(root, configured);
}

/**
 * The executable name the sidecar matches game windows against.
 *
 * A full path is what the user actually knows (the game may sit anywhere), but the sidecar
 * compares process names, so only the last segment is passed on.
 */
export function clientName(): string {
  const config = vscode.workspace.getConfiguration('minesect');
  return clientExeName(
    config.get<string>('clientPath', ''),
    config.get<string>('clientExe', 'horizon-client.exe')
  );
}

/** One request answered by the sidecar, or the error that stopped it. */
export interface SidecarReply {
  ok: boolean;
  body?: Reply;
  error?: string;
}

/**
 * The sidecar: a Windows process that owns the game window's styles and position.
 *
 * Only one runs at a time; it exits when the extension does.
 */
export class Sidecar extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams;
  private pending: Array<(reply: SidecarReply) => void> = [];
  private buffer = '';
  private started?: Promise<string>;

  constructor(private readonly context: vscode.ExtensionContext) {
    super();
  }

  /** Starts the process once and waits until it is ready. Resolves to the executable path. */
  start(): Promise<string> {
    this.started ??= this.spawn();
    return this.started;
  }

  private async spawn(): Promise<string> {
    const exe = this.exePath();
    if (!exe) {
      throw new Error(
        '找不到 minesect-window.exe。请先构建：cargo build --release --manifest-path sidecar/Cargo.toml，或设置 minesect.sidecarPath。'
      );
    }
    const args: string[] = [];
    const clientExe = clientName();
    if (clientExe) {
      args.push('--client-exe', clientExe);
    }
    if (process.platform === 'win32') {
      args.push('--host-exe', path.win32.basename(process.execPath));
    }

    const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => this.emit('log', chunk));
    child.on('error', (error) => this.emit('log', String(error)));
    child.on('exit', (code) => {
      this.child = undefined;
      this.started = undefined;
      this.failPending(`minesect-window 已退出（${code ?? 'signal'}）`);
      this.emit('exit', code);
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('minesect-window 没有在 10 秒内就绪')),
        10_000
      );
      this.once('ready', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return exe;
  }

  private exePath(): string | undefined {
    const configured = vscode.workspace.getConfiguration('minesect').get<string>('sidecarPath', '');
    if (configured) {
      return existsSync(configured) ? configured : undefined;
    }
    const candidates = [
      path.join(
        this.context.extensionPath,
        'sidecar',
        'bin',
        `${process.platform}-${process.arch}`,
        'minesect-window.exe'
      ),
      path.join(
        this.context.extensionPath,
        'sidecar',
        'target',
        'release',
        'minesect-window.exe'
      ),
    ];
    return candidates.find((candidate) => existsSync(candidate));
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) {
        continue;
      }
      let reply: Reply;
      try {
        reply = JSON.parse(line) as Reply;
      } catch {
        this.emit('log', line);
        continue;
      }
      this.dispatch(reply);
    }
  }

  private dispatch(reply: Reply): void {
    switch (reply.event) {
      case 'ready':
        this.emit('ready', reply.version);
        return;
      case 'window_lost':
        this.emit('windowLost', reply.reason);
        return;      default: {
        const next = this.pending.shift();
        if (!next) {
          return;
        }
        next(
          reply.event === 'error' ? { ok: false, error: reply.message } : { ok: true, body: reply }
        );
      }
    }
  }

  private failPending(message: string): void {
    const pending = this.pending;
    this.pending = [];
    for (const resolve of pending) {
      resolve({ ok: false, error: message });
    }
  }

  /** Sends one command and waits for its reply. */
  async send(command: Command, timeoutMs = 15_000): Promise<SidecarReply> {
    if (!this.child || !this.child.stdin.writable) {
      await this.start();
    }
    const child = this.child;
    if (!child) {
      return { ok: false, error: 'minesect-window 未运行' };
    }
    return new Promise<SidecarReply>((resolve) => {
      const timer = setTimeout(
        () => resolve({ ok: false, error: 'minesect-window 没有应答' }),
        timeoutMs
      );
      this.pending.push((reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      child.stdin.write(`${JSON.stringify(command)}\n`);
    });
  }

  attach(rect: Rect, mode: EmbedMode): Promise<SidecarReply> {
    return this.send({ cmd: 'attach', rect, mode });
  }

  move(rect: Rect): Promise<SidecarReply> {
    return this.send({ cmd: 'move', rect });
  }

  detach(): Promise<SidecarReply> {
    return this.send({ cmd: 'detach' });
  }

  pick(): Promise<SidecarReply> {
    return this.send({ cmd: 'pick' });
  }

  focus(): Promise<SidecarReply> {
    return this.send({ cmd: 'focus' });
  }

  status(rect?: Rect): Promise<SidecarReply> {
    return this.send(rect ? { cmd: 'status', rect } : { cmd: 'status' });
  }

  probe(rect: Rect): Promise<SidecarReply> {
    return this.send({ cmd: 'probe', rect });
  }

  dispose(): void {
    const child = this.child;
    this.child = undefined;
    this.started = undefined;
    if (!child) {
      return;
    }
    try {
      child.stdin.write(`${JSON.stringify({ cmd: 'detach' })}\n`);
      child.stdin.write(`${JSON.stringify({ cmd: 'quit' })}\n`);
    } catch {
      // The pipe is gone already: killing is enough.
    }
    setTimeout(() => child.kill(), 500);
  }

  /**
   * Stops the process so the next request starts a new one.
   *
   * The client executable is a launch argument, fixed for the lifetime of the process, so a
   * changed setting can only take effect in a fresh process.
   */
  restart(): void {
    this.dispose();
  }
}
