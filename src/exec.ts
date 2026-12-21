export async function exec(command: string[], signal?: AbortSignal): Promise<string> {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  signal?.throwIfAborted();
  if (code !== 0) {
    const detail = stderr.trim().split("\n").slice(-40).join("\n");
    throw new Error(`${command[0]} exited with ${code}${detail && `:\n${detail}`}`);
  }
  return stdout;
}
