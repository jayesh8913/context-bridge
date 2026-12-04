declare module "bun:test" {
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function expect(value: unknown): {
    toBe(expected: unknown): void;
    toContain(expected: string): void;
    toBeNull(): void;
    not: {
      toContain(expected: string): void;
      toBeNull(): void;
    };
  };
}

declare namespace Bun {
  function build(options: {
    entrypoints: string[];
    outdir: string;
    naming?: string;
    target?: string;
    format?: string;
    minify?: boolean;
    sourcemap?: string;
  }): Promise<{ success: boolean; logs: unknown[] }>;
}

declare module "node:zlib" {
  export function deflateSync(buf: Uint8Array): Uint8Array;
}

declare module "node:fs" {
  export function cpSync(src: string, dest: string): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function writeFileSync(path: string, data: Uint8Array | string): void;
  export function watch(
    filename: string,
    options: { recursive?: boolean },
    listener: () => void
  ): void;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
}

declare const process: {
  cwd(): string;
  argv: string[];
};
