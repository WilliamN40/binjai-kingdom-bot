/**
 * A group's own skills: reusable know-how the secretary writes in its workspace as
 * skills/<name>/SKILL.md, loaded into each run as Claude Code skills.
 *
 * Only the SKILL.md text crosses over. Filesystem settings stay off for the secretary
 * (settingSources: []), because a settings file or a plugin's hooks run commands in the bot's
 * own container, outside the sandbox, and the workspace is writable by anyone in the group.
 * So the bot reads just the SKILL.md files out of the sandbox, checks them, and writes them into
 * a plugin folder of its own (DATA_DIR/skills/<group>/<content hash>/) that holds nothing else:
 * no hooks, no settings, no MCP servers. A planted hooks/ folder or settings file next to a skill
 * is simply never copied.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../config.js';
import { runInSandbox, type SandboxSchedule } from './sandbox.js';

/** The plugin's name; skills are addressed as "group-skills:<name>". */
export const SKILLS_PLUGIN = 'group-skills';

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 32_000;
const MAX_SKILLS = 30;
/** Together they must stay well inside the sandbox's 200 KB of text output. */
const MAX_TOTAL_BYTES = 150_000;
/** How long a group's skills are reused before the workspace is read again. */
const FRESH_MS = 60_000;
/** Older copies are kept this long, for runs that started with them (a job runs up to an hour). */
const KEEP_OLD_MS = 2 * 3600_000;

export interface GroupSkills {
  /** The plugin folder to hand to Claude. */
  pluginDir: string;
  /** Skill names, as in their SKILL.md. */
  names: string[];
  /** Files that were left out, and why (for the log). */
  skipped: string[];
}

export interface SkillFile {
  dir: string;
  text: string;
}

/**
 * The name, description and instructions of a SKILL.md, or why it cannot be used.
 *
 * Only these three things are taken from the file. Its front matter is never copied: Claude
 * Code runs `hooks:` declared in a skill's front matter as commands in the bot's own container
 * (checked 2026-12-01: PreToolUse, PostToolUse and Stop hooks all ran, with settings off), and
 * `allowed-tools:` there could widen what a run may do.
 */
export function parseSkill(dir: string, text: string): { name: string; description: string; body: string } | { error: string } {
  if (!NAME_PATTERN.test(dir)) return { error: `folder name "${dir}" (use lowercase letters, digits and "-")` };
  if (Buffer.byteLength(text, 'utf8') > MAX_SKILL_BYTES) return { error: `${dir}: larger than ${MAX_SKILL_BYTES / 1000} KB` };
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!match) return { error: `${dir}: no front matter (--- name: ... description: ... ---)` };
  const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(match[1])?.[1].trim().replace(/^["']|["']$/g, '');
  const name = field('name');
  const description = field('description')?.replace(/\s+/g, ' ').slice(0, 1000);
  if (!name || !description) return { error: `${dir}: front matter needs both name and description` };
  if (name !== dir) return { error: `${dir}: name "${name}" must match its folder` };
  return { name, description, body: text.slice(match[0].length) };
}

/** The SKILL.md the bot writes: a front matter of its own with just the name and description. */
export function cleanSkillFile(skill: { name: string; description: string; body: string }): string {
  // JSON string syntax is valid YAML, so the description cannot break out of its line.
  return `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n${skill.body}`;
}

/**
 * Write the usable skills into an immutable plugin folder named by their content, so runs that
 * start at the same time share it and a run never sees its skills change under it.
 */
export function buildSkillsPlugin(group: string, files: SkillFile[], root = path.join(config.DATA_DIR, 'skills')): GroupSkills | undefined {
  const skipped: string[] = [];
  const usable: Array<SkillFile & { name: string }> = [];
  let total = 0;
  for (const file of [...files].sort((a, b) => a.dir.localeCompare(b.dir))) {
    const parsed = parseSkill(file.dir, file.text);
    if ('error' in parsed) {
      skipped.push(parsed.error);
      continue;
    }
    const size = Buffer.byteLength(file.text, 'utf8');
    if (usable.length >= MAX_SKILLS || total + size > MAX_TOTAL_BYTES) {
      skipped.push(`${file.dir}: over the limit of ${MAX_SKILLS} skills / ${MAX_TOTAL_BYTES / 1000} KB`);
      continue;
    }
    total += size;
    // From here on only the rebuilt text is used; the workspace's own front matter is gone.
    usable.push({ dir: file.dir, name: parsed.name, text: cleanSkillFile(parsed) });
  }
  if (!usable.length) return undefined;

  const hash = createHash('sha256');
  for (const skill of usable) hash.update(`${skill.name}\u0000${skill.text}\u0000`);
  const groupRoot = path.join(root, group);
  const pluginDir = path.join(groupRoot, hash.digest('hex').slice(0, 16));
  if (!fs.existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'))) {
    const staging = `${pluginDir}.${process.pid}.tmp`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(path.join(staging, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(staging, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: SKILLS_PLUGIN, version: '1.0.0', description: "This group's own skills" }));
    for (const skill of usable) {
      fs.mkdirSync(path.join(staging, 'skills', skill.name), { recursive: true });
      fs.writeFileSync(path.join(staging, 'skills', skill.name, 'SKILL.md'), skill.text);
    }
    moveIntoPlace(staging, pluginDir);
  }
  // Mark the folder as in use now: pruning goes by this time, so a folder that was built long
  // ago but handed to a run a moment ago is not removed under that run.
  const now = new Date();
  fs.utimesSync(pluginDir, now, now);
  pruneOld(groupRoot, pluginDir);
  return { pluginDir, names: usable.map((s) => s.name), skipped };
}

/**
 * Rename the finished folder to its final name. If the name is taken, another run built the
 * same content first and its folder is used. Any other failure is retried briefly (Windows can
 * hold a new folder for a moment) and then reported, never mistaken for "already there".
 */
function moveIntoPlace(staging: string, pluginDir: string): void {
  const built = () => fs.existsSync(path.join(pluginDir, '.claude-plugin', 'plugin.json'));
  let lastError: unknown;
  for (let attempt = 0; attempt < 6 && !built(); attempt++) {
    try {
      fs.renameSync(staging, pluginDir);
    } catch (error) {
      lastError = error;
      if (!built()) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
  fs.rmSync(staging, { recursive: true, force: true });
  if (!built()) throw new Error(`could not put the skills folder in place: ${(lastError as Error)?.message ?? 'unknown error'}`);
}

function pruneOld(groupRoot: string, keep: string): void {
  try {
    for (const entry of fs.readdirSync(groupRoot)) {
      const dir = path.join(groupRoot, entry);
      if (dir === keep) continue;
      if (Date.now() - fs.statSync(dir).mtimeMs > KEEP_OLD_MS) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // nothing to prune
  }
}

/** Reads every skills/<name>/SKILL.md in the workspace and prints them as JSON, stopping before the output limit. */
const READ_SKILLS = String.raw`
import json, os, sys
out = []
total = 0
base = 'skills'
if os.path.isdir(base):
    for d in sorted(os.listdir(base)):
        f = os.path.join(base, d, 'SKILL.md')
        if os.path.isfile(f) and not os.path.islink(f) and os.path.getsize(f) <= 64000:
            with open(f, encoding='utf-8', errors='replace') as h:
                text = h.read()
            total += len(text.encode('utf-8'))
            if total > 170000:
                break
            out.append({'dir': d, 'text': text})
sys.stdout.write(json.dumps(out))
`;

const cache = new Map<number, { at: number; value: GroupSkills | undefined }>();
const pending = new Map<number, Promise<GroupSkills | undefined>>();

/**
 * The group's skills for a run: read from the workspace at most once a minute (runs starting
 * together share one read), or nothing when the group has none or the workspace cannot be read.
 */
export function loadGroupSkills(chatId: number, uid: number, group: string, schedule?: SandboxSchedule): Promise<GroupSkills | undefined> {
  const hit = cache.get(chatId);
  if (hit && Date.now() - hit.at < FRESH_MS) return Promise.resolve(hit.value);
  const inFlight = pending.get(chatId);
  if (inFlight) return inFlight;
  const read = (async () => {
    try {
      const result = await runInSandbox(chatId, uid, 'python3 -I -c "$READ_SKILLS"', 30, { READ_SKILLS }, schedule);
      if (result.code !== 0) throw new Error(result.stderr.trim().slice(0, 200) || `exit ${result.code}`);
      const files = JSON.parse(result.stdout || '[]') as SkillFile[];
      const value = buildSkillsPlugin(group, Array.isArray(files) ? files : []);
      if (value?.skipped.length) console.warn(`[Skills] ${chatId}: left out ${value.skipped.join('; ')}`);
      cache.set(chatId, { at: Date.now(), value });
      return value;
    } catch (error) {
      console.warn(`[Skills] ${chatId}: could not load the group's skills: ${(error as Error).message}`);
      // Keep using the last good ones, and do not ask the sandbox again on every run while it fails.
      cache.set(chatId, { at: Date.now(), value: hit?.value });
      return hit?.value;
    } finally {
      pending.delete(chatId);
    }
  })();
  pending.set(chatId, read);
  return read;
}

/** For tests. */
export function forgetLoadedSkills(): void {
  cache.clear();
}
