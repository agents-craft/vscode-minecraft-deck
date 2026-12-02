/** A rectangle in physical screen pixels. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type EmbedMode = 'auto' | 'embed' | 'follow';

export interface WindowInfo {
  handle: number;
  pid: number;
  exe: string;
  title: string;
  rect: Rect;
  minimized: boolean;
  alive: boolean;
}

export type Command =
  | { cmd: 'pick' }
  | { cmd: 'attach'; rect: Rect; mode?: EmbedMode }
  | { cmd: 'move'; rect: Rect }
  | { cmd: 'detach' }
  | { cmd: 'status'; rect?: Rect }
  | { cmd: 'focus' }
  | { cmd: 'probe'; rect: Rect }
  | { cmd: 'quit' };

export interface Body {
  mode?: 'embed' | 'follow' | 'detached' | 'idle' | 'focused';
  game?: WindowInfo;
  host?: WindowInfo;
  host_client?: Rect;
  rect?: Rect;
}

export type Reply =
  | { event: 'ready'; version: string; platform: string }
  | ({ event: 'ok' } & Body)
  | { event: 'error'; message: string }
  | { event: 'window_lost'; reason: string };
