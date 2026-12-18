import { execFileSync } from "node:child_process";

export type GitHubAuth =
  | { readonly kind: "token"; readonly source: "env" | "gh-cli"; readonly token: string }
  | { readonly kind: "unauthenticated" };

const TOKEN_ENV_VARS = ["GITHUB_TOKEN", "GH_TOKEN"] as const;

function readGhCliToken(env: NodeJS.ProcessEnv): string {
  // stderr is ignored so a logged-out gh never prints its error into skive's output.
  return execFileSync("gh", ["auth", "token"], {
    encoding: "utf8",
    timeout: 3000,
    env,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** Resolves credentials in order: GITHUB_TOKEN, GH_TOKEN, `gh auth token`, then unauthenticated. */
export function resolveGitHubAuth(options: {
  readonly env?: NodeJS.ProcessEnv;
  readonly readGhToken?: () => string | undefined;
} = {}): GitHubAuth {
  const env = options.env ?? process.env;
  for (const name of TOKEN_ENV_VARS) {
    const token = env[name]?.trim();
    if (token) return { kind: "token", source: "env", token };
  }
  const readGhToken = options.readGhToken ?? (() => readGhCliToken(env));
  let token: string | undefined;
  try {
    // A missing binary, a non-zero exit, or a timeout all mean "no gh token".
    token = readGhToken()?.trim();
  } catch {
    token = undefined;
  }
  return token ? { kind: "token", source: "gh-cli", token } : { kind: "unauthenticated" };
}
