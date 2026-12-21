const API = "https://fill.papermc.io/v3/projects/paper/versions";
const PROFILES = "https://api.minecraftservices.com/minecraft/profile/lookup/name";
const HEADERS = { "User-Agent": "mc-cli" };

export type PaperBuild = { id: number; java: number; jar: string; url: string; sha256: string; size: number };
export type Player = { uuid: string; name: string };

type BuildResponse = {
  id: number;
  channel: string;
  downloads: Record<string, { name: string; url: string; size: number; checksums: { sha256: string } }>;
};

async function getJson<T>(url: string, what: string): Promise<T> {
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`${what} not found (HTTP ${response.status})`);
  return (await response.json()) as T;
}

export async function latestStable(version: string): Promise<PaperBuild> {
  if (!/^\d[\w.-]*$/.test(version)) throw new Error(`invalid Minecraft version ${JSON.stringify(version)}`);
  const [info, builds] = await Promise.all([
    getJson<{ version: { java: { version: { minimum: number } } } }>(`${API}/${version}`, `Paper ${version}`),
    getJson<BuildResponse[]>(`${API}/${version}/builds`, `builds for Paper ${version}`),
  ]);
  const build = builds.filter((entry) => entry.channel === "STABLE").sort((a, b) => b.id - a.id)[0];
  const download = build?.downloads["server:default"];
  if (!build || !download) throw new Error(`Paper ${version} has no stable build yet`);
  return {
    id: build.id,
    java: info.version.java.version.minimum,
    jar: `paper-${version}-${build.id}.jar`,
    url: download.url,
    sha256: download.checksums.sha256,
    size: download.size,
  };
}

export async function downloadJar(build: PaperBuild, path: string): Promise<void> {
  const url = new URL(build.url);
  if (url.protocol !== "https:" || !url.hostname.endsWith(".papermc.io")) {
    throw new Error(`refusing to download Paper from ${url.origin}`);
  }
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`Paper download failed (HTTP ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (sha256 !== build.sha256 || bytes.length !== build.size) {
    throw new Error(`checksum mismatch for ${build.jar}: expected ${build.sha256}, got ${sha256}`);
  }
  await Bun.write(path, bytes);
}

export async function lookupPlayer(name: string): Promise<Player> {
  if (!/^\w{1,16}$/.test(name)) throw new Error(`invalid player name ${JSON.stringify(name)}`);
  const profile = await getJson<{ id: string; name: string }>(`${PROFILES}/${name}`, `Minecraft player ${name}`);
  return {
    uuid: profile.id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"),
    name: profile.name,
  };
}
