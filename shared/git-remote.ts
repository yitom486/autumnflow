/** The gateway only returns display-safe destinations. Credentials stay in Git / gh. */
export interface GitRemoteState {
  remotes: string[];
  remote: string;
  fetchUrl: string;
  pushUrl: string;
  github: string | null;
  version: string;
  branch: string | null;
  head: string | null;
  subject: string;
  upstream: string | null;
  target: string;
  branches: string[];
  defaultBranch: string | null;
  ahead: number | null;
  behind: number | null;
  outgoing: string[];
  pushBlocked: string | null;
}

export interface GitPullRequest {
  number: number;
  title: string;
  draft: boolean;
  base: string;
  url: string;
}

export interface GitRemoteResult {
  message: string;
  pr?: GitPullRequest;
  pulls?: GitPullRequest[];
}

export type GitRemoteOperation =
  | { action: "fetch" | "pull" | "push" | "listPr" }
  | { action: "checkout"; branch: string }
  | { action: "createPr"; base: string; title: string; body: string; draft: boolean }
  | { action: "add"; name: string; url: string };
