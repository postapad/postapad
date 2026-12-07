// Lets a command or button open the repository history (mounted once in the shell).
export type RepoHistoryRequest =
  | { kind: "note"; id: string; opener: HTMLElement | null }
  | { kind: "recover"; opener: HTMLElement | null };

let listener: ((r: RepoHistoryRequest) => void) | null = null;
export const onRepoHistoryRequest = (fn: ((r: RepoHistoryRequest) => void) | null): void => {
  listener = fn;
};
export const requestRepoHistory = (r: RepoHistoryRequest): void => listener?.(r);
