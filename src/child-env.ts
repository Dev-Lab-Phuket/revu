export function sanitizedChildEnv(env: NodeJS.ProcessEnv = Bun.env): NodeJS.ProcessEnv {
  const { CONTEXT7_API_KEY: _, ...sanitized } = env;
  return sanitized;
}

export function sanitizedGitEnv(env: NodeJS.ProcessEnv = Bun.env): NodeJS.ProcessEnv {
  const sanitized = sanitizedChildEnv(env);
  for (const key of Object.keys(sanitized)) if (key.startsWith("GIT_")) delete sanitized[key];
  return sanitized;
}
