#!/usr/bin/env node
// The hook runtime. `hooks install` copies the compiled form of this one file
// to .claude/hooks/holy-garbage-collection.mjs, so it imports nothing but
// Node built-ins and runs without the package installed.
//
// It never deletes anything but an empty scratch directory it created itself.
// Deleting is the engine's job (`holy-garbage-collection clean --apply`), with
// every keep rule. Any error here ends in exit 0: a hook must not break a session.
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
export const HOOK_VERSION = "0.1.0";
const MARKER = ".hgc-session.json";
// ---------------------------------------------------------------- guard
/** Split a shell command line into simple commands, each a list of words. Quotes are respected, not expanded. */
export function shellSplit(command) {
    const commands = [];
    let words = [];
    let word = "";
    let has = false;
    let quote = null;
    const endWord = () => {
        if (has)
            words.push(word);
        word = "";
        has = false;
    };
    const endCommand = () => {
        endWord();
        if (words.length > 0)
            commands.push(words);
        words = [];
    };
    for (let i = 0; i < command.length; i++) {
        const c = command[i];
        if (quote) {
            if (c === quote)
                quote = null;
            else if (c === "\\" && quote === '"' && i + 1 < command.length)
                word += command[++i];
            else
                word += c;
            continue;
        }
        if (c === "'" || c === '"') {
            quote = c;
            has = true;
        }
        else if (c === "\\" && i + 1 < command.length) {
            word += command[++i];
            has = true;
        }
        else if (c === " " || c === "\t") {
            endWord();
        }
        else if (c === ";" || c === "\n" || c === "|" || c === "&" || c === "(" || c === ")" || c === "{" || c === "}") {
            // `${VAR}` is part of a word, not a group.
            if ((c === "{" && word.endsWith("$")) || (c === "}" && /\$\{[^}]*$/.test(word))) {
                word += c;
                continue;
            }
            endCommand();
        }
        else {
            word += c;
            has = true;
        }
    }
    endCommand();
    return commands;
}
const WRAPPERS = new Set(["sudo", "command", "exec", "time", "nice", "ionice", "nohup", "env", "doas", "builtin", "then", "do", "else", "!"]);
function stripWrappers(words) {
    let w = words;
    for (;;) {
        const first = w[0];
        if (first === undefined)
            return w;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first) || WRAPPERS.has(first)) {
            w = w.slice(1);
            if (first === "sudo" || first === "nice" || first === "ionice" || first === "env")
                while (w[0]?.startsWith("-"))
                    w = w.slice(first === "sudo" && /^-[ugCDhpRrTt]$/.test(w[0]) ? 2 : 1);
            continue;
        }
        return w;
    }
}
const HOME_NEVER = ["Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", "Library", ".ssh", ".gnupg", ".aws", ".kube", ".config", ".docker", ".local", ".rustup", ".nvm", ".cargo"];
const SYSTEM_TOP = new Set(["bin", "sbin", "usr", "etc", "boot", "lib", "lib64", "proc", "sys", "dev", "run", "var", "home", "root", "opt", "srv", "mnt", "media", "Users", "System", "Library", "Applications", "Volumes", "private", "tmp", "snap", "nix"]);
/** Why this `rm -r` target is refused, or null. */
function badRmTarget(raw) {
    let t = raw;
    // The last path component being a glob does not make the parent safer.
    const globbed = /\/\*+$/.test(t);
    t = t.replace(/\/\*+$/, "").replace(/\/+$/, "");
    if (raw === "/" || t === "" || /^\/+$/.test(raw))
        return "the filesystem root";
    if (t === "~" || t === "$HOME" || t === "${HOME}")
        return "the home directory";
    if (t === ".." || t.endsWith("/..") || /^(\.\.\/)+\.\.$/.test(t))
        return "a parent directory";
    if (t === ".git" || t.endsWith("/.git"))
        return "a repository's history (.git)";
    const home = /^(~|\$HOME|\$\{HOME\})\/([^/]+)$/.exec(t);
    if (home && HOME_NEVER.includes(home[2]))
        return `~/${home[2]}`;
    const top = /^\/([^/]+)$/.exec(t);
    if (top && SYSTEM_TOP.has(top[1]))
        return `the top-level directory /${top[1]}`;
    if (/^\/(usr|etc|boot|var\/lib|System|Library)(\/|$)/.test(t))
        return "a system location";
    // "$DIR/" or "$DIR/*" with a variable that may be empty: then it is "/".
    const bare = /^\$(\{)?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(t);
    if (bare && (globbed || raw.endsWith("/")) && !["HGC_SCRATCH", "TMPDIR", "PWD"].includes(bare[2]))
        return `a bare variable ($${bare[2]}) that expands to "/" when it is empty; write \${${bare[2]}:?}`;
    return null;
}
/** The reason a command is refused, or null. Only cleanup commands that destroy work are refused. */
export function guard(command) {
    for (const words of shellSplit(command)) {
        const w = stripWrappers(words);
        const prog = (w[0] ?? "").split("/").pop();
        const args = w.slice(1);
        const short = (letter) => args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter));
        if (prog === "rm") {
            const recursive = short("r") || short("R") || args.includes("--recursive");
            if (!recursive)
                continue;
            const dashdash = args.indexOf("--");
            const targets = args.filter((a, i) => (dashdash >= 0 && i > dashdash) || !a.startsWith("-"));
            for (const t of targets) {
                const why = badRmTarget(t);
                if (why)
                    return `rm -r on ${why} (${t}).`;
            }
        }
        else if (prog === "git" && args.includes("clean")) {
            const flags = args.slice(args.indexOf("clean") + 1).filter((a) => a.startsWith("-") && !a.startsWith("--"));
            const has = (l) => flags.some((f) => f.includes(l));
            const dry = has("n") || args.includes("--dry-run");
            if (!dry && has("f") && (has("x") || has("X")))
                return "git clean with -x/-X deletes ignored files: .env files, local configuration, databases, every cache. Use `git clean -fd` for untracked files, and `npx holy-garbage-collection scan` for build output.";
        }
        else if (prog === "docker" || prog === "podman") {
            if (args[0] === "system" && args[1] === "prune" && args.some((a) => a === "--volumes" || /^-[a-z]*v/.test(a)))
                return "docker system prune --volumes deletes volumes: that is data (databases, uploads), not garbage.";
            if (args[0] === "volume" && (args[1] === "prune" || args[1] === "rm" || args[1] === "remove"))
                return `docker volume ${args[1]} deletes data volumes. Not a cleanup step.`;
        }
        else if (prog === "find") {
            const start = args.find((a) => !a.startsWith("-"));
            const deletes = args.includes("-delete") || (args.includes("-exec") && args[args.indexOf("-exec") + 1] === "rm");
            if (deletes && start !== undefined && ["/", "~", "$HOME", "${HOME}", "~/", "$HOME/"].includes(start))
                return `find ${start} ... with -delete walks the whole ${start === "/" ? "filesystem" : "home directory"}.`;
        }
    }
    return null;
}
// ---------------------------------------------------------------- session
function projectDir(input, env) {
    return resolve(env["CLAUDE_PROJECT_DIR"] || input.cwd || process.cwd());
}
function settings(dir) {
    const out = { guard: true, scratch: true };
    try {
        const raw = JSON.parse(readFileSync(join(dir, ".hgc.json"), "utf8"));
        if (raw.hooks?.guard === false)
            out.guard = false;
        if (raw.hooks?.scratch === false)
            out.scratch = false;
    }
    catch {
        // no file, or not ours to judge here: `doctor` reports a broken config
    }
    return out;
}
function sessionName(id) {
    const clean = (id ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 64);
    return clean.length > 0 && !/^\.+$/.test(clean) ? clean : `session-${Date.now().toString(36)}`;
}
function gb(n) {
    return `${(n / 1024 ** 3).toFixed(1)} GB`;
}
function freeLine(dir) {
    try {
        const s = fs.statfsSync(dir); // through the namespace: missing before Node 18.15
        const free = Number(s.bavail) * Number(s.bsize);
        const total = Number(s.blocks) * Number(s.bsize);
        const pct = total > 0 ? (free / total) * 100 : 100;
        const low = pct < 10;
        return `- Free space here: ${gb(free)} (${pct.toFixed(0)}%).${low ? " **This disk is nearly full.** Clean up before starting anything large: `npx holy-garbage-collection scan`." : ""}`;
    }
    catch {
        return "";
    }
}
function sessionStart(input, env) {
    const dir = projectDir(input, env);
    const cfg = settings(dir);
    const lines = ["## Disk hygiene (holy-garbage-collection)", ""];
    if (cfg.scratch) {
        const root = join(dir, ".hgc", "scratch");
        const mine = join(root, sessionName(input.session_id));
        mkdirSync(mine, { recursive: true });
        const marker = join(mine, MARKER);
        // A resumed session is not ended any more.
        if (!existsSync(marker) || readFileSync(marker, "utf8").includes('"ended"'))
            writeFileSync(marker, JSON.stringify({ session: input.session_id ?? null, started: new Date().toISOString() }) + "\n");
        if (env["CLAUDE_ENV_FILE"]) {
            try {
                appendFileSync(env["CLAUDE_ENV_FILE"], `export HGC_SCRATCH='${mine.replace(/'/g, "'\\''")}'\n`);
            }
            catch {
                // the path is in the text below as well
            }
        }
        let waiting = 0;
        try {
            waiting = readdirSync(root).filter((n) => join(root, n) !== mine && !n.startsWith(".")).length;
        }
        catch {
            // first session
        }
        lines.push(`- Scratch for this session: \`${mine}\` (also \`$HGC_SCRATCH\`). Temporary files, clones, downloads and throwaway builds go there, not into the repository, the home directory or /tmp.`);
        if (waiting > 0)
            lines.push(`- ${waiting} scratch director${waiting === 1 ? "y" : "ies"} of earlier sessions wait${waiting === 1 ? "s" : ""} in \`.hgc/scratch\`; \`npx holy-garbage-collection scan\` shows what is safe to remove.`);
    }
    lines.push("- Before you finish: remove what you created outside the scratch directory, or name it in your result.", "- Never free space by guessing. `npx holy-garbage-collection scan` lists what is provably garbage and why everything else is kept; `clean --apply` deletes it and verifies every delete.", "- Not cleanup: `rm -rf` on a path you did not create, `git clean -fdx`, `docker system prune --volumes`, `docker volume rm`. These are refused by a hook.");
    const free = freeLine(dir);
    if (free)
        lines.push(free);
    const text = lines.join("\n");
    return { code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }), stderr: "" };
}
function sessionEnd(input, env) {
    const dir = projectDir(input, env);
    if (!settings(dir).scratch || !input.session_id)
        return { code: 0, stdout: "", stderr: "" };
    const mine = join(dir, ".hgc", "scratch", sessionName(input.session_id));
    const marker = join(mine, MARKER);
    if (!existsSync(marker))
        return { code: 0, stdout: "", stderr: "" };
    const rest = readdirSync(mine).filter((n) => n !== MARKER);
    if (rest.length === 0) {
        // Empty and ours: the only thing a hook ever removes.
        unlinkSync(marker);
        rmdirSync(mine);
        return { code: 0, stdout: "", stderr: "" };
    }
    let data = {};
    try {
        data = JSON.parse(readFileSync(marker, "utf8"));
    }
    catch {
        // rewrite it
    }
    writeFileSync(marker, JSON.stringify({ ...data, ended: new Date().toISOString() }) + "\n");
    return { code: 0, stdout: "", stderr: "" };
}
function preToolUse(input, env) {
    const command = input.tool_input?.command;
    if (input.tool_name !== "Bash" || typeof command !== "string")
        return { code: 0, stdout: "", stderr: "" };
    if (!settings(projectDir(input, env)).guard)
        return { code: 0, stdout: "", stderr: "" };
    const why = guard(command);
    if (!why)
        return { code: 0, stdout: "", stderr: "" };
    const msg = [
        `[holy-garbage-collection] Blocked: ${why}`,
        "This is not a safe way to free space. What is safe:",
        "  npx holy-garbage-collection scan            # what is provably garbage, and why the rest is kept",
        "  npx holy-garbage-collection explain <path>  # every keep rule against one path",
        "  npx holy-garbage-collection clean --apply   # delete it, verified",
        "If you created the path yourself in this session, delete exactly that path by its full name.",
    ].join("\n");
    // Exit code 2: the tool call is blocked and this text goes to the agent.
    return { code: 2, stdout: "", stderr: msg + "\n" };
}
export function runHook(event, input, env = process.env) {
    try {
        if (event === "session-start")
            return sessionStart(input, env);
        if (event === "session-end")
            return sessionEnd(input, env);
        if (event === "pre-tool-use")
            return preToolUse(input, env);
        return { code: 0, stdout: "", stderr: "" };
    }
    catch (e) {
        return { code: 0, stdout: "", stderr: `[holy-garbage-collection] hook error (ignored): ${e instanceof Error ? e.message : String(e)}\n` };
    }
}
function readStdin() {
    try {
        return readFileSync(0, "utf8");
    }
    catch {
        return "";
    }
}
export function hookMain(event) {
    let input = {};
    try {
        const text = readStdin();
        if (text.trim())
            input = JSON.parse(text);
    }
    catch {
        return 0;
    }
    const r = runHook(event, input);
    if (r.stdout)
        process.stdout.write(r.stdout + "\n");
    if (r.stderr)
        process.stderr.write(r.stderr);
    return r.code;
}
// Run directly (as .claude/hooks/holy-garbage-collection.mjs), not imported by the CLI.
if (/[\\/]holy-garbage-collection\.mjs$/.test(process.argv[1] ?? "")) {
    process.exitCode = hookMain(process.argv[2] ?? "");
}
